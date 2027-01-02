import { createHash } from 'node:crypto';
import {
  chmodSync,
  type Dirent,
  existsSync,
  lstatSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  readlinkSync,
  realpathSync,
  rmSync,
  statSync,
  unlinkSync,
  writeFileSync,
} from 'node:fs';
import { homedir } from 'node:os';
import { dirname, join, relative, resolve, sep } from 'node:path';
import {
  CANONICAL_GLOBAL_INSTRUCTIONS_PATH,
  CANONICAL_GLOBAL_SKILL_DIR,
  CANONICAL_PROJECT_SKILL_DIR,
  HOME_GLOBAL_INSTRUCTIONS_PATH,
  OAR_HARNESS_CONFIG_LOCATIONS,
  type OarHarnessMcpConfigLocation,
} from '@cairn/oar-runtime';
import type {
  HarnessRuntime,
  MachineDiscoveredSkill,
  MachineSyncDesiredSkill,
  MachineSyncSkillFile,
} from '@cairn/shared';
import { isRecord, MAX_GLOBAL_INSTRUCTIONS_BYTES, MAX_SYNC_SKILL_FILE_BYTES } from '@cairn/shared';

export { MAX_GLOBAL_INSTRUCTIONS_BYTES, MAX_SYNC_SKILL_FILE_BYTES };
export const WINDOWS_DRIVE_RE = /^[a-zA-Z]:/;

export type SkillFileEntry = MachineSyncSkillFile;
export type ExtendedDiscoveredSkill = MachineDiscoveredSkill;
export type ExtendedDesiredSkill = MachineSyncDesiredSkill;

export interface SyncManifest {
  skillSlugs: string[];
  mcpNames: string[];
  skillHashes?: Record<string, string>;
  globalInstructionsBaseHash?: string;
}

export type SymlinkFn = (target: string, path: string, type?: 'dir' | 'file' | 'junction') => void;

export function errorMessage(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

export function isEnoent(err: unknown): boolean {
  return typeof err === 'object' && err !== null && (err as { code?: unknown }).code === 'ENOENT';
}

export function isSymlinkPermissionError(err: unknown): boolean {
  if (typeof err !== 'object' || err === null) return false;
  const code = (err as { code?: unknown }).code;
  return code === 'EPERM' || code === 'EACCES';
}

export function readExistingUtf8(filePath: string): string | undefined {
  try {
    return readFileSync(filePath, 'utf8');
  } catch {
    return undefined;
  }
}

function tryChmodFile(filePath: string, mode: number): void {
  try {
    chmodSync(filePath, mode);
  } catch (error) {
    const detail = error instanceof Error ? error.message : String(error);
    console.warn(`[skills-mcp-sync] failed to chmod ${filePath}: ${detail}`);
  }
}

export function writeFileIfChanged(filePath: string, content: string, mode?: number): void {
  if (readExistingUtf8(filePath) === content) {
    if (mode !== undefined) tryChmodFile(filePath, mode);
    return;
  }
  mkdirSync(dirname(filePath), { recursive: true });
  writeFileSync(filePath, content, mode !== undefined ? { encoding: 'utf8', mode } : 'utf8');
  if (mode !== undefined) tryChmodFile(filePath, mode);
}

export function isValidSkillSlug(slug: string): boolean {
  if (!slug || slug === '.' || slug === '..') return false;
  if (slug.includes('/') || slug.includes('\\') || slug.includes('\0')) return false;
  return true;
}

export function sanitizeRelativeSkillPath(rawPath: string): string | null {
  if (!rawPath || rawPath.includes('\0')) return null;
  const normalized = rawPath.replace(/\\/g, '/');
  if (normalized.startsWith('/') || WINDOWS_DRIVE_RE.test(normalized)) return null;
  const parts = normalized.split('/');
  if (parts.some((p) => p === '' || p === '.' || p === '..')) return null;
  return parts.join('/');
}

export function hashSkillFiles(files: readonly SkillFileEntry[]): string {
  const hash = createHash('sha256');
  const sorted = [...files].sort((a, b) => a.path.localeCompare(b.path));
  for (const file of sorted) {
    hash.update(file.path);
    hash.update('\0');
    hash.update(file.content);
    hash.update('\0');
    if (file.executable === true) {
      hash.update('x\0');
    }
  }
  return hash.digest('hex');
}

export function toDisplayPath(fullPath: string, homeDir: string): string {
  const resolved = resolve(fullPath);
  const homeResolved = resolve(homeDir);
  if (resolved === homeResolved) return '~';
  if (resolved.startsWith(`${homeResolved}${sep}`)) {
    return `~/${relative(homeResolved, resolved).split(sep).join('/')}`;
  }
  return fullPath;
}

export function isEmptyDir(dirPath: string): boolean {
  try {
    return readdirSync(dirPath).length === 0;
  } catch {
    return false;
  }
}

export function removeStaleFilesInDir(dirPath: string, keepRelPaths: ReadonlySet<string>): void {
  const walk = (currentDir: string): boolean => {
    let entries: Dirent[];
    try {
      entries = readdirSync(currentDir, { withFileTypes: true });
    } catch {
      return false;
    }
    let hasKept = false;
    for (const entry of entries) {
      const fullPath = join(currentDir, entry.name);
      const rel = relative(dirPath, fullPath).split(sep).join('/');
      if (entry.isDirectory()) {
        const subHasKept = walk(fullPath);
        if (!subHasKept) {
          rmSync(fullPath, { recursive: true, force: true });
        } else {
          hasKept = true;
        }
      } else if (entry.isSymbolicLink()) {
        unlinkSync(fullPath);
      } else if (keepRelPaths.has(rel)) {
        hasKept = true;
      } else {
        unlinkSync(fullPath);
      }
    }
    return hasKept;
  };
  walk(dirPath);
}

export function ensureRealDirectory(targetDir: string): void {
  let st: ReturnType<typeof lstatSync>;
  try {
    st = lstatSync(targetDir);
  } catch (err) {
    if (isEnoent(err)) {
      mkdirSync(targetDir, { recursive: true });
      return;
    }
    throw err;
  }
  if (st.isSymbolicLink()) {
    unlinkSync(targetDir);
    mkdirSync(targetDir, { recursive: true });
    return;
  }
  if (!st.isDirectory()) {
    throw new Error(`skill path exists and is not a directory: ${targetDir}`);
  }
}

export function safeRealpath(p: string): string | null {
  try {
    return realpathSync(p);
  } catch {
    return null;
  }
}

export function sameFsPath(
  a: string,
  b: string,
  platform: NodeJS.Platform = process.platform,
): boolean {
  const ra = resolve(a);
  const rb = resolve(b);
  return platform === 'win32' ? ra.toLowerCase() === rb.toLowerCase() : ra === rb;
}

export function probeSymlinkSupport(homeDir: string, symlinkFn: SymlinkFn): boolean {
  const probeDir = join(homeDir, '.cairn');
  const suffix = `${process.pid}-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
  const targetFile = join(probeDir, `.symlink-probe-target-${suffix}`);
  const linkFile = join(probeDir, `.symlink-probe-link-${suffix}`);
  try {
    mkdirSync(probeDir, { recursive: true });
    writeFileSync(targetFile, '', 'utf8');
    symlinkFn(targetFile, linkFile, 'file');
    return true;
  } catch (err) {
    if (isSymlinkPermissionError(err)) return false;
    return true;
  } finally {
    try {
      unlinkSync(linkFile);
    } catch (err) {
      if ((err as NodeJS.ErrnoException)?.code !== 'ENOENT') {
        console.warn('[skills-mcp-sync] failed to unlink probe symlink', {
          linkFile,
          err: err instanceof Error ? err.message : String(err),
        });
      }
    }
    try {
      unlinkSync(targetFile);
    } catch (err) {
      if ((err as NodeJS.ErrnoException)?.code !== 'ENOENT') {
        console.warn('[skills-mcp-sync] failed to unlink probe target', {
          targetFile,
          err: err instanceof Error ? err.message : String(err),
        });
      }
    }
  }
}

export function toStringRecord(val: unknown): Record<string, string> | undefined {
  if (!isRecord(val)) return undefined;
  const out: Record<string, string> = {};
  for (const [k, v] of Object.entries(val)) {
    if (typeof v === 'string') out[k] = v;
  }
  return Object.keys(out).length > 0 ? out : undefined;
}

export function isHarnessPresent(
  loc: {
    skillDirs: readonly string[];
    mcpConfigPaths: readonly OarHarnessMcpConfigLocation[];
  },
  homeDir: string,
  projectDir?: string,
): boolean {
  const configRoot = join(homeDir, '.config');
  for (const rawDir of loc.skillDirs) {
    const expanded = expandConfigPath(rawDir, homeDir, projectDir);
    if (!expanded) continue;
    if (existsSync(expanded)) return true;
    if (rawDir.startsWith('~/')) {
      const parent = dirname(expanded);
      if (parent !== homeDir && parent !== configRoot && existsSync(parent)) return true;
    }
  }
  for (const cfg of loc.mcpConfigPaths) {
    const expanded = expandConfigPath(cfg.path, homeDir, projectDir);
    if (!expanded) continue;
    if (existsSync(expanded)) return true;
    if (cfg.path.startsWith('~/')) {
      const parent = dirname(expanded);
      if (parent !== homeDir && parent !== configRoot && existsSync(parent)) return true;
    }
  }
  return false;
}

export function expandConfigPath(raw: string, homeDir: string, projectDir?: string): string | null {
  if (raw.startsWith('~/')) {
    return join(homeDir, raw.slice(2));
  }
  if (!projectDir) return null;
  return resolve(projectDir, raw);
}

export function readManifest(homeDir: string): SyncManifest {
  const path = join(homeDir, '.cairn', 'cairn-sync-manifest.json');
  if (!existsSync(path)) return { skillSlugs: [], mcpNames: [] };
  try {
    const parsed = JSON.parse(readFileSync(path, 'utf8')) as Partial<SyncManifest>;
    return {
      skillSlugs: Array.isArray(parsed.skillSlugs) ? parsed.skillSlugs : [],
      mcpNames: Array.isArray(parsed.mcpNames) ? parsed.mcpNames : [],
      ...(isRecord(parsed.skillHashes) ? { skillHashes: toStringRecord(parsed.skillHashes) } : {}),
      ...(typeof parsed.globalInstructionsBaseHash === 'string' &&
      parsed.globalInstructionsBaseHash.length > 0
        ? { globalInstructionsBaseHash: parsed.globalInstructionsBaseHash }
        : {}),
    };
  } catch {
    return { skillSlugs: [], mcpNames: [] };
  }
}

export function writeManifest(homeDir: string, manifest: SyncManifest): void {
  const path = join(homeDir, '.cairn', 'cairn-sync-manifest.json');
  writeFileIfChanged(path, JSON.stringify(manifest, null, 2));
}

export function fingerprintSkillRoot(rootDir: string, entries: string[]): void {
  if (!existsSync(rootDir)) return;
  let children: string[];
  try {
    children = readdirSync(rootDir);
  } catch {
    return;
  }
  for (const child of children) {
    if (child === '.git') continue;
    const childPath = join(rootDir, child);
    let lst: ReturnType<typeof lstatSync>;
    try {
      lst = lstatSync(childPath);
    } catch {
      continue;
    }
    if (lst.isSymbolicLink()) {
      let target = '';
      try {
        target = readlinkSync(childPath);
      } catch (err) {
        if ((err as NodeJS.ErrnoException)?.code !== 'ENOENT') {
          console.warn('[skills-mcp-sync] failed to read symlink target', {
            childPath,
            err: err instanceof Error ? err.message : String(err),
          });
        }
      }
      entries.push(`sym:${childPath}->${target}:${Math.floor(lst.mtimeMs)}`);
    }
    const walk = (dirPath: string): void => {
      let dirents: Dirent[];
      try {
        dirents = readdirSync(dirPath, { withFileTypes: true });
      } catch {
        return;
      }
      for (const d of dirents) {
        if (d.name === '.git') continue;
        const full = join(dirPath, d.name);
        let st: ReturnType<typeof statSync>;
        try {
          st = statSync(full);
        } catch {
          continue;
        }
        if (st.isDirectory()) {
          walk(full);
        } else if (st.isFile()) {
          const exec = process.platform !== 'win32' && (st.mode & 0o111) !== 0 ? 1 : 0;
          entries.push(`f:${full}:${st.size}:${Math.floor(st.mtimeMs)}:${exec}`);
        }
      }
    };
    try {
      if (statSync(childPath).isDirectory()) walk(childPath);
    } catch (err) {
      if ((err as NodeJS.ErrnoException)?.code !== 'ENOENT') {
        console.warn('[skills-mcp-sync] failed to stat skill child', {
          childPath,
          err: err instanceof Error ? err.message : String(err),
        });
      }
    }
  }
}

export function computeLocalSkillsMcpFingerprint(
  opts: { homeDir?: string; projectDir?: string; harnesses?: readonly HarnessRuntime[] } = {},
): string {
  const homeDir = opts.homeDir ?? homedir();
  const harnesses =
    opts.harnesses ?? (Object.keys(OAR_HARNESS_CONFIG_LOCATIONS) as HarnessRuntime[]);
  const entries: string[] = [];
  const scannedDirs = new Set<string>();

  const canonicalRoot = expandConfigPath(CANONICAL_GLOBAL_SKILL_DIR, homeDir);
  if (canonicalRoot) {
    scannedDirs.add(safeRealpath(canonicalRoot) ?? resolve(canonicalRoot));
    fingerprintSkillRoot(canonicalRoot, entries);
  }

  const canonicalProjectRoot = opts.projectDir
    ? expandConfigPath(CANONICAL_PROJECT_SKILL_DIR, homeDir, opts.projectDir)
    : null;
  if (canonicalProjectRoot) {
    scannedDirs.add(safeRealpath(canonicalProjectRoot) ?? resolve(canonicalProjectRoot));
    fingerprintSkillRoot(canonicalProjectRoot, entries);
  }

  for (const harness of harnesses) {
    const loc = OAR_HARNESS_CONFIG_LOCATIONS[harness];
    if (!loc || !isHarnessPresent(loc, homeDir, opts.projectDir)) continue;

    for (const rawDir of loc.skillDirs) {
      if (!rawDir.startsWith('~/') && !opts.projectDir) continue;
      const dir = expandConfigPath(rawDir, homeDir, opts.projectDir);
      if (!dir) continue;
      const resolved = safeRealpath(dir) ?? resolve(dir);
      if (scannedDirs.has(resolved)) continue;
      scannedDirs.add(resolved);
      fingerprintSkillRoot(dir, entries);
    }

    for (const cfg of loc.mcpConfigPaths) {
      const filePath = expandConfigPath(cfg.path, homeDir, opts.projectDir);
      if (!filePath) continue;
      const resolved = resolve(filePath);
      if (scannedDirs.has(resolved)) continue;
      scannedDirs.add(resolved);
      try {
        const st = statSync(filePath);
        entries.push(`mcp:${filePath}:${st.size}:${Math.floor(st.mtimeMs)}`);
      } catch {
        entries.push(`mcp:${filePath}:missing`);
      }
    }
  }

  for (const giPath of globalInstructionCandidates(homeDir, harnesses)) {
    try {
      const lst = lstatSync(giPath);
      const linkTarget = lst.isSymbolicLink() ? readlinkSync(giPath) : '';
      const st = statSync(giPath);
      entries.push(`gi:${giPath}:${linkTarget}:${st.size}:${Math.floor(st.mtimeMs)}`);
    } catch {
      entries.push(`gi:${giPath}:missing`);
    }
  }

  entries.sort();
  const hash = createHash('sha256');
  for (const line of entries) {
    hash.update(line);
    hash.update('\n');
  }
  return hash.digest('hex');
}

export function globalInstructionCandidates(
  homeDir: string,
  harnesses: readonly HarnessRuntime[],
): string[] {
  const rawList: string[] = [CANONICAL_GLOBAL_INSTRUCTIONS_PATH, HOME_GLOBAL_INSTRUCTIONS_PATH];
  for (const harness of harnesses) {
    const loc = OAR_HARNESS_CONFIG_LOCATIONS[harness];
    if (!loc) continue;
    for (const p of loc.globalInstructionPaths) {
      rawList.push(p);
    }
  }
  const seen = new Set<string>();
  const out: string[] = [];
  for (const raw of rawList) {
    const expanded = expandConfigPath(raw, homeDir);
    if (!expanded) continue;
    const key = resolve(expanded);
    if (seen.has(key)) continue;
    seen.add(key);
    out.push(expanded);
  }
  return out;
}
