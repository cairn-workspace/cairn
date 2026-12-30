import {
  chmodSync,
  type Dirent,
  existsSync,
  lstatSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  rmSync,
  statSync,
  unlinkSync,
} from 'node:fs';
import { dirname, join, relative, resolve, sep } from 'node:path';
import { parseSkillFrontmatter as parseSharedSkillFrontmatter } from '@cairn/shared/skill-frontmatter';
import {
  type ExtendedDiscoveredSkill,
  ensureRealDirectory,
  hashSkillFiles,
  isEmptyDir,
  isEnoent,
  isSymlinkPermissionError,
  isValidSkillSlug,
  MAX_SYNC_SKILL_FILE_BYTES,
  removeStaleFilesInDir,
  type SkillFileEntry,
  type SymlinkFn,
  safeRealpath,
  sameFsPath,
  sanitizeRelativeSkillPath,
  writeFileIfChanged,
} from './fs-and-hash.js';

export function materializeSkillDirectory(
  targetDir: string,
  files: readonly SkillFileEntry[],
  warnings: string[],
  warningPrefix: string,
): SkillFileEntry[] {
  ensureRealDirectory(targetDir);
  const rootResolved = resolve(targetDir);
  const sanitizedFiles: SkillFileEntry[] = [];
  const keepRelPaths = new Set<string>();

  for (const file of files) {
    const safeRel = sanitizeRelativeSkillPath(file.path);
    if (!safeRel) {
      warnings.push(`${warningPrefix}: ignored unsafe skill file path "${file.path}"`);
      continue;
    }
    const destPath = resolve(rootResolved, safeRel);
    if (!destPath.startsWith(`${rootResolved}${sep}`)) {
      warnings.push(`${warningPrefix}: ignored escaping skill file path "${file.path}"`);
      continue;
    }
    writeFileIfChanged(destPath, file.content);
    if (process.platform !== 'win32') {
      const wantExec = file.executable === true;
      try {
        const curExec = (statSync(destPath).mode & 0o111) !== 0;
        if (curExec !== wantExec) {
          chmodSync(destPath, wantExec ? 0o755 : 0o644);
        }
      } catch (error) {
        const detail = error instanceof Error ? error.message : String(error);
        warnings.push(`${warningPrefix}: failed to update permissions for "${safeRel}": ${detail}`);
      }
    }
    keepRelPaths.add(safeRel);
    sanitizedFiles.push(
      file.executable === true
        ? { path: safeRel, content: file.content, executable: true }
        : { path: safeRel, content: file.content },
    );
  }

  removeStaleFilesInDir(rootResolved, keepRelPaths);
  return sanitizedFiles;
}

export function holdsEveryFileOf(canonicalDir: string, userDir: string): boolean {
  const walk = (rel: string): boolean => {
    let entries: Dirent[];
    try {
      entries = readdirSync(join(userDir, rel), { withFileTypes: true });
    } catch {
      return false;
    }
    for (const entry of entries) {
      const entryRel = rel === '' ? entry.name : `${rel}/${entry.name}`;
      if (entry.isDirectory()) {
        if (!walk(entryRel)) return false;
        continue;
      }
      if (!entry.isFile()) return false;
      try {
        const mine = readFileSync(join(userDir, entryRel));
        const theirs = readFileSync(join(canonicalDir, entryRel));
        if (!mine.equals(theirs)) return false;
      } catch {
        return false;
      }
    }
    return true;
  };
  return walk('');
}

export function projectSkillToHarnessTarget(opts: {
  canonicalDir: string;
  targetPath: string;
  files: readonly SkillFileEntry[];
  wasManaged: boolean;
  symlinkFn: SymlinkFn;
  canSymlink: boolean;
  warnings: string[];
  warningPrefix: string;
}): void {
  const {
    canonicalDir,
    targetPath,
    files,
    wasManaged,
    symlinkFn,
    canSymlink,
    warnings,
    warningPrefix,
  } = opts;
  const canonicalReal = safeRealpath(canonicalDir) ?? resolve(canonicalDir);

  let st: ReturnType<typeof lstatSync> | null = null;
  try {
    st = lstatSync(targetPath);
  } catch (err) {
    if (!isEnoent(err)) throw err;
  }

  if (st !== null) {
    if (st.isSymbolicLink()) {
      const targetReal = safeRealpath(targetPath);
      if (canSymlink && targetReal !== null && sameFsPath(targetReal, canonicalReal)) {
        return;
      }
      unlinkSync(targetPath);
    } else if (st.isDirectory()) {
      const canMigrate =
        wasManaged || isEmptyDir(targetPath) || existsSync(join(targetPath, 'SKILL.md'));
      if (!canMigrate) {
        throw new Error(`skill path exists and is not a Cairn-managed directory: ${targetPath}`);
      }
      if (!canSymlink) {
        materializeSkillDirectory(targetPath, files, warnings, warningPrefix);
        return;
      }
      if (!isEmptyDir(targetPath) && !holdsEveryFileOf(canonicalDir, targetPath)) {
        warnings.push(`${warningPrefix}: 本机副本已并入 Cairn`);
      }
      rmSync(targetPath, { recursive: true, force: true });
    } else {
      throw new Error(`skill path exists and is not a directory: ${targetPath}`);
    }
  }

  if (!canSymlink) {
    materializeSkillDirectory(targetPath, files, warnings, warningPrefix);
    return;
  }

  mkdirSync(dirname(targetPath), { recursive: true });
  try {
    symlinkFn(canonicalDir, targetPath, process.platform === 'win32' ? 'junction' : 'dir');
  } catch (err) {
    if (isSymlinkPermissionError(err)) {
      materializeSkillDirectory(targetPath, files, warnings, warningPrefix);
      return;
    }
    throw err;
  }
}

export function removeSkillEntryInRoot(root: string, slug: string): void {
  const targetPath = resolve(root, slug);
  if (!isValidSkillSlug(slug) || !sameFsPath(dirname(targetPath), root)) {
    throw new Error(`refusing to remove skill path outside its skill root: ${targetPath}`);
  }
  let st: ReturnType<typeof lstatSync>;
  try {
    st = lstatSync(targetPath);
  } catch (err) {
    if (isEnoent(err)) return;
    throw err;
  }
  if (st.isSymbolicLink()) {
    unlinkSync(targetPath);
    return;
  }
  if (st.isDirectory()) {
    rmSync(targetPath, { recursive: true, force: true });
  }
}

export function collectSkillFiles(skillDir: string): {
  files: SkillFileEntry[];
  updatedAt: number;
  contentHash: string;
} {
  const rootReal = safeRealpath(skillDir) ?? resolve(skillDir);
  const files: SkillFileEntry[] = [];
  let maxMtimeMs = 0;

  try {
    maxMtimeMs = Math.max(maxMtimeMs, Math.floor(statSync(rootReal).mtimeMs));
  } catch (err) {
    if ((err as NodeJS.ErrnoException)?.code !== 'ENOENT') {
      console.warn('[skills-directory] failed to stat skill root', {
        rootReal,
        err: err instanceof Error ? err.message : String(err),
      });
    }
  }

  const walk = (currentDir: string): void => {
    let entries: Dirent[];
    try {
      entries = readdirSync(currentDir, { withFileTypes: true });
    } catch {
      return;
    }
    for (const entry of entries) {
      if (entry.name === '.git') continue;
      const fullPath = join(currentDir, entry.name);
      const real = safeRealpath(fullPath);
      if (real === null) continue;
      if (real !== rootReal && !real.startsWith(`${rootReal}${sep}`)) continue;
      let st: ReturnType<typeof statSync>;
      try {
        st = statSync(real);
      } catch {
        continue;
      }
      if (st.isDirectory()) {
        walk(real);
        continue;
      }
      if (!st.isFile()) continue;
      if (st.size > MAX_SYNC_SKILL_FILE_BYTES) continue;
      let buf: Buffer;
      try {
        buf = readFileSync(real);
      } catch {
        continue;
      }
      if (buf.length > MAX_SYNC_SKILL_FILE_BYTES || buf.includes(0)) continue;
      const relPath = relative(rootReal, real).split(sep).join('/');
      if (!relPath) continue;
      const executable = process.platform !== 'win32' && (st.mode & 0o111) !== 0;
      files.push(
        executable
          ? { path: relPath, content: buf.toString('utf8'), executable: true }
          : { path: relPath, content: buf.toString('utf8') },
      );
      maxMtimeMs = Math.max(maxMtimeMs, Math.floor(st.mtimeMs));
    }
  };

  walk(rootReal);
  files.sort((a, b) => a.path.localeCompare(b.path));
  return {
    files,
    updatedAt: maxMtimeMs,
    contentHash: hashSkillFiles(files),
  };
}

export function scanSkillRootForDiscovery(opts: {
  dir: string;
  harness: string;
  scope: 'global' | 'project';
  managedSkills: ReadonlySet<string>;
  managedSkillHashes: Readonly<Record<string, string>> | undefined;
  seenSkills: Set<string>;
  skills: ExtendedDiscoveredSkill[];
}): void {
  let entries: string[] = [];
  try {
    entries = readdirSync(opts.dir);
  } catch {
    return;
  }
  for (const entry of entries) {
    if (!isValidSkillSlug(entry) || opts.seenSkills.has(entry)) continue;
    const skillDir = join(opts.dir, entry);
    const skillMd = join(skillDir, 'SKILL.md');
    let content: string;
    try {
      if (!existsSync(skillMd)) continue;
      const st = statSync(skillMd);
      if (!st.isFile() || st.size > MAX_SYNC_SKILL_FILE_BYTES) continue;
      const buf = readFileSync(skillMd);
      if (buf.includes(0)) continue;
      content = buf.toString('utf8');
    } catch {
      continue;
    }

    const collected = collectSkillFiles(skillDir);
    if (opts.managedSkills.has(entry)) {
      const recordedHash = opts.managedSkillHashes?.[entry];
      if (!recordedHash || recordedHash === collected.contentHash) {
        continue;
      }
    }

    const fm = parseSharedSkillFrontmatter(content);
    const name = fm.name ?? entry;
    opts.seenSkills.add(entry);
    opts.skills.push({
      slug: entry,
      name,
      ...(fm.description ? { description: fm.description } : {}),
      harness: opts.harness,
      path: skillMd,
      content,
      scope: opts.scope,
      files: collected.files,
      updatedAt: collected.updatedAt,
    });
  }
}
