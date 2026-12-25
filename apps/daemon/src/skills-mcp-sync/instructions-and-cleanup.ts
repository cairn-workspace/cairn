import {
  existsSync,
  lstatSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  rmSync,
  statSync,
  unlinkSync,
  writeFileSync,
} from 'node:fs';
import { homedir } from 'node:os';
import { basename, dirname, join, resolve } from 'node:path';
import {
  CANONICAL_GLOBAL_INSTRUCTIONS_PATH,
  CANONICAL_GLOBAL_SKILL_DIR,
  HOME_GLOBAL_INSTRUCTIONS_PATH,
  OAR_HARNESS_CONFIG_LOCATIONS,
} from '@cairn/oar-runtime';
import type {
  GlobalInstructionsSyncStatus,
  HarnessRuntime,
  MachineDesiredGlobalInstructions,
  MachineGlobalInstructionsReport,
} from '@cairn/shared';
import { sha256Text } from '@cairn/shared/sha256-text';
import {
  errorMessage,
  expandConfigPath,
  globalInstructionCandidates,
  isEnoent,
  isSymlinkPermissionError,
  MAX_GLOBAL_INSTRUCTIONS_BYTES,
  readExistingUtf8,
  type SymlinkFn,
  safeRealpath,
  sameFsPath,
  toDisplayPath,
  writeFileIfChanged,
} from './fs-and-hash.js';

export function discoverGlobalInstructionsReport(
  homeDir: string,
  harnesses: readonly HarnessRuntime[],
  baseHash: string | undefined,
): MachineGlobalInstructionsReport | null {
  for (const filePath of globalInstructionCandidates(homeDir, harnesses)) {
    let st: ReturnType<typeof statSync>;
    try {
      st = statSync(filePath);
    } catch {
      continue;
    }
    if (!st.isFile() || st.size === 0 || st.size > MAX_GLOBAL_INSTRUCTIONS_BYTES) continue;
    let buf: Buffer;
    try {
      buf = readFileSync(filePath);
    } catch {
      continue;
    }
    if (buf.length === 0 || buf.length > MAX_GLOBAL_INSTRUCTIONS_BYTES || buf.includes(0)) {
      continue;
    }
    const content = buf.toString('utf8');
    if (content.length === 0) continue;
    return {
      contentHash: sha256Text(content),
      content,
      baseHash: baseHash ?? null,
      sourcePath: toDisplayPath(filePath, homeDir),
      updatedAt: Math.max(0, Math.floor(st.mtimeMs)),
    };
  }
  return null;
}

export const DEFAULT_INSTRUCTION_BACKUP_KEEP = 3;

function parseInstructionBackupTimestamp(fileName: string): number {
  const dashIdx = fileName.indexOf('-');
  if (dashIdx <= 0) return 0;
  const n = Number(fileName.slice(0, dashIdx));
  return Number.isFinite(n) ? n : 0;
}

export function pruneInstructionBackups(
  backupDir: string,
  safeName: string,
  keep = DEFAULT_INSTRUCTION_BACKUP_KEEP,
): void {
  const boundedKeep = Math.max(1, keep);
  const marker = `-${safeName}-`;
  let files: string[];
  try {
    files = readdirSync(backupDir).filter((f) => f.includes(marker) && f.endsWith('.md'));
  } catch {
    return;
  }
  if (files.length <= boundedKeep) return;
  files.sort((a, b) => {
    const diff = parseInstructionBackupTimestamp(a) - parseInstructionBackupTimestamp(b);
    return diff !== 0 ? diff : a.localeCompare(b);
  });
  for (const oldest of files.slice(0, files.length - boundedKeep)) {
    try {
      unlinkSync(join(backupDir, oldest));
    } catch (err) {
      console.warn('[instructions-backup] failed to prune old backup', oldest, err);
    }
  }
}

export function backupGlobalInstructionFile(
  homeDir: string,
  sourceLabel: string,
  content: string,
  opts: { keep?: number; nowMs?: number } = {},
): void {
  const backupDir = join(homeDir, '.cairn', 'backups', 'instructions');
  mkdirSync(backupDir, { recursive: true });
  const hash12 = sha256Text(content).slice(0, 12);
  const safeName = basename(sourceLabel).replace(/[^a-zA-Z0-9._-]+/g, '_') || 'AGENTS.md';
  const keep = opts.keep ?? DEFAULT_INSTRUCTION_BACKUP_KEEP;
  try {
    const existing = readdirSync(backupDir);
    if (existing.some((f) => f.endsWith(`-${safeName}-${hash12}.md`))) {
      pruneInstructionBackups(backupDir, safeName, keep);
      return;
    }
  } catch (err) {
    if ((err as NodeJS.ErrnoException)?.code !== 'ENOENT') {
      console.warn('[instructions-cleanup] failed to list backup directory', {
        backupDir,
        err: err instanceof Error ? err.message : String(err),
      });
    }
  }
  const dest = join(backupDir, `${opts.nowMs ?? Date.now()}-${safeName}-${hash12}.md`);
  writeFileSync(dest, content, 'utf8');
  pruneInstructionBackups(backupDir, safeName, keep);
}

export function writeCanonicalInstructionFile(canonicalPath: string, content: string): void {
  try {
    if (lstatSync(canonicalPath).isSymbolicLink()) {
      unlinkSync(canonicalPath);
    }
  } catch (err) {
    if (!isEnoent(err)) throw err;
  }
  writeFileIfChanged(canonicalPath, content);
}

export function projectGlobalInstructionTarget(opts: {
  homeDir: string;
  canonicalPath: string;
  targetPath: string;
  content: string;
  symlinkFn: SymlinkFn;
  canSymlink: boolean;
}): void {
  const { homeDir, canonicalPath, targetPath, content, symlinkFn, canSymlink } = opts;
  if (sameFsPath(targetPath, canonicalPath)) return;
  const parentDir = dirname(targetPath);
  if (!existsSync(parentDir)) return;

  const canonicalReal = safeRealpath(canonicalPath) ?? resolve(canonicalPath);
  let st: ReturnType<typeof lstatSync> | null = null;
  try {
    st = lstatSync(targetPath);
  } catch (err) {
    if (!isEnoent(err)) throw err;
  }

  if (st !== null) {
    if (st.isSymbolicLink()) {
      const targetReal = safeRealpath(targetPath);
      if (canSymlink && targetReal !== null && sameFsPath(targetReal, canonicalReal)) return;
      const existingContent = readExistingUtf8(targetPath);
      if (existingContent && existingContent !== content) {
        backupGlobalInstructionFile(homeDir, targetPath, existingContent);
      }
      unlinkSync(targetPath);
    } else if (st.isFile()) {
      const existingContent = readExistingUtf8(targetPath);
      if (existingContent && existingContent !== content) {
        backupGlobalInstructionFile(homeDir, targetPath, existingContent);
      }
      if (!canSymlink) {
        writeFileIfChanged(targetPath, content);
        return;
      }
      unlinkSync(targetPath);
    } else {
      throw new Error(`instruction path exists and is not a file: ${targetPath}`);
    }
  }

  if (!canSymlink) {
    writeFileIfChanged(targetPath, content);
    return;
  }

  try {
    symlinkFn(canonicalPath, targetPath, 'file');
  } catch (err) {
    if (isSymlinkPermissionError(err)) {
      writeFileIfChanged(targetPath, content);
      return;
    }
    throw err;
  }
}

export function convergeGlobalInstructions(opts: {
  homeDir: string;
  harnesses: readonly HarnessRuntime[];
  desired: MachineDesiredGlobalInstructions | null | undefined;
  prevBaseHash: string | undefined;
  symlinkFn: SymlinkFn;
  canSymlink: boolean;
  warnings: string[];
}): { status: GlobalInstructionsSyncStatus; nextBaseHash: string | undefined } {
  const { homeDir, harnesses, desired, prevBaseHash, symlinkFn, canSymlink, warnings } = opts;
  if (desired == null) {
    return { status: 'none', nextBaseHash: prevBaseHash };
  }
  const canonicalPath = expandConfigPath(CANONICAL_GLOBAL_INSTRUCTIONS_PATH, homeDir);
  if (!canonicalPath) {
    return { status: 'none', nextBaseHash: prevBaseHash };
  }

  const localGi = discoverGlobalInstructionsReport(homeDir, harnesses, prevBaseHash);
  if (localGi && localGi.contentHash !== desired.contentHash) {
    const localDirty = prevBaseHash === undefined || localGi.contentHash !== prevBaseHash;
    if (localDirty && desired.forceApply !== true) {
      warnings.push(
        `global instructions conflict: local changes at ${localGi.sourcePath ?? canonicalPath} differ from team canonical`,
      );
      return { status: 'conflict', nextBaseHash: prevBaseHash };
    }
    backupGlobalInstructionFile(homeDir, localGi.sourcePath ?? canonicalPath, localGi.content);
  }

  writeCanonicalInstructionFile(canonicalPath, desired.content);

  const projectionTargets: string[] = [];
  const homeTarget = expandConfigPath(HOME_GLOBAL_INSTRUCTIONS_PATH, homeDir);
  if (homeTarget) projectionTargets.push(homeTarget);
  for (const harness of harnesses) {
    const loc = OAR_HARNESS_CONFIG_LOCATIONS[harness];
    if (!loc) continue;
    for (const rawTarget of loc.globalInstructionPaths) {
      const expanded = expandConfigPath(rawTarget, homeDir);
      if (expanded) projectionTargets.push(expanded);
    }
  }
  const seenTargets = new Set<string>([resolve(canonicalPath)]);
  for (const targetPath of projectionTargets) {
    const resolved = resolve(targetPath);
    if (seenTargets.has(resolved)) continue;
    seenTargets.add(resolved);
    try {
      projectGlobalInstructionTarget({
        homeDir,
        canonicalPath,
        targetPath,
        content: desired.content,
        symlinkFn,
        canSymlink,
      });
    } catch (err) {
      warnings.push(
        `global instructions ${toDisplayPath(targetPath, homeDir)}: ${errorMessage(err)}`,
      );
    }
  }

  return { status: 'synced', nextBaseHash: desired.contentHash };
}

export interface BrokenSymlinkEntry {
  absPath: string;
  displayPath: string;
}

export function brokenSymlinkEntries(
  homeDir: string,
  harnesses: readonly HarnessRuntime[],
): BrokenSymlinkEntry[] {
  const byDisplay = new Map<string, string>();
  const skillRoots: string[] = [];
  const canonicalSkillRoot = expandConfigPath(CANONICAL_GLOBAL_SKILL_DIR, homeDir);
  if (canonicalSkillRoot) skillRoots.push(canonicalSkillRoot);
  for (const harness of harnesses) {
    const loc = OAR_HARNESS_CONFIG_LOCATIONS[harness];
    if (!loc) continue;
    for (const rawDir of loc.skillDirs) {
      if (!rawDir.startsWith('~/')) continue;
      const expanded = expandConfigPath(rawDir, homeDir);
      if (expanded) skillRoots.push(expanded);
    }
  }
  const visitedRoots = new Set<string>();
  for (const rootDir of skillRoots) {
    const key = resolve(rootDir);
    if (visitedRoots.has(key)) continue;
    visitedRoots.add(key);
    let children: string[];
    try {
      children = readdirSync(rootDir);
    } catch {
      continue;
    }
    for (const child of children) {
      const fullPath = join(rootDir, child);
      try {
        if (lstatSync(fullPath).isSymbolicLink() && !existsSync(fullPath)) {
          const display = toDisplayPath(fullPath, homeDir);
          if (!byDisplay.has(display)) byDisplay.set(display, fullPath);
        }
      } catch (err) {
        if ((err as NodeJS.ErrnoException)?.code !== 'ENOENT') {
          console.warn('[instructions-cleanup] failed to inspect skill entry', {
            fullPath,
            err: err instanceof Error ? err.message : String(err),
          });
        }
      }
    }
  }

  for (const candidate of globalInstructionCandidates(homeDir, harnesses)) {
    try {
      if (lstatSync(candidate).isSymbolicLink() && !existsSync(candidate)) {
        const display = toDisplayPath(candidate, homeDir);
        if (!byDisplay.has(display)) byDisplay.set(display, candidate);
      }
    } catch (err) {
      if ((err as NodeJS.ErrnoException)?.code !== 'ENOENT') {
        console.warn('[instructions-cleanup] failed to inspect instruction candidate', {
          candidate,
          err: err instanceof Error ? err.message : String(err),
        });
      }
    }
  }

  return [...byDisplay.entries()]
    .sort(([a], [b]) => a.localeCompare(b))
    .slice(0, 100)
    .map(([displayPath, absPath]) => ({ absPath, displayPath }));
}

export function scanBrokenSymlinks(
  homeDir: string,
  harnesses: readonly HarnessRuntime[],
): string[] {
  return brokenSymlinkEntries(homeDir, harnesses).map((entry) => entry.displayPath);
}

export function removeBrokenSymlinkPath(absPath: string): boolean {
  try {
    const st = lstatSync(absPath);
    if (!st.isSymbolicLink() || existsSync(absPath)) return false;
  } catch {
    return false;
  }
  try {
    unlinkSync(absPath);
    return true;
  } catch {
    try {
      rmSync(absPath, { force: true, recursive: true });
      return true;
    } catch {
      return false;
    }
  }
}

export function cleanBrokenSymlinks(
  opts: { homeDir?: string; harnesses?: readonly HarnessRuntime[] } = {},
): { removed: string[]; remaining: string[] } {
  const homeDir = opts.homeDir ?? homedir();
  const harnesses =
    opts.harnesses ?? (Object.keys(OAR_HARNESS_CONFIG_LOCATIONS) as HarnessRuntime[]);
  const entries = brokenSymlinkEntries(homeDir, harnesses);
  const removed: string[] = [];
  for (const entry of entries) {
    if (removeBrokenSymlinkPath(entry.absPath)) {
      removed.push(entry.displayPath);
    }
  }
  return {
    removed: removed.sort(),
    remaining: scanBrokenSymlinks(homeDir, harnesses),
  };
}
