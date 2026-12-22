import {
  copyFileSync,
  existsSync,
  lstatSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  realpathSync,
  renameSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { dirname, isAbsolute, join, relative, resolve } from 'node:path';
import type { WorktreeArchiveSummary } from '@cairn/shared';

const WORKTREE_INCLUDE_FILENAME = '.worktreeinclude';
const ARCHIVE_DIR_NAME = '.archived';

/** Parse `.worktreeinclude` lines into normalized include/negation patterns. */
export function parseWorktreeInclude(content: string): string[] {
  const patterns: string[] = [];
  for (const rawLine of content.split(/\r?\n/)) {
    const trimmed = rawLine.trim();
    if (!trimmed || trimmed.startsWith('#')) continue;
    const negated = trimmed.startsWith('!');
    const body = (negated ? trimmed.slice(1) : trimmed).replace(/^\.\//, '').replace(/^\/+/, '');
    if (!body) continue;
    patterns.push(negated ? `!${body}` : body);
  }
  return patterns;
}

function globToRegExp(pattern: string): RegExp {
  const clean = pattern.replace(/\/+$/, '');
  let regex = '^';
  let i = 0;
  while (i < clean.length) {
    const ch = clean[i] ?? '';
    if (ch === '*' && clean[i + 1] === '*') {
      if (clean[i + 2] === '/') {
        regex += '(?:.+/)?';
        i += 3;
      } else {
        regex += '.*';
        i += 2;
      }
      continue;
    }
    if (ch === '*') {
      regex += '[^/]*';
      i += 1;
      continue;
    }
    if (ch === '?') {
      regex += '[^/]';
      i += 1;
      continue;
    }
    regex += ch.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    i += 1;
  }
  if (pattern.endsWith('/')) {
    regex += '(?:/.*)?$';
  } else {
    regex += '(?:/.*)?$';
  }
  return new RegExp(regex);
}

/** Return true if a relative POSIX path matches `.worktreeinclude` rules. */
export function matchesWorktreeIncludePattern(
  relPath: string,
  patterns: readonly string[],
): boolean {
  const normalized = relPath.replace(/\\/g, '/').replace(/^\.\//, '').replace(/^\/+/, '');
  if (!normalized) return false;
  let matched = false;
  for (const raw of patterns) {
    const negated = raw.startsWith('!');
    const body = negated ? raw.slice(1) : raw;
    const re = globToRegExp(body);
    const hits =
      re.test(normalized) ||
      (!body.includes('/') && re.test(normalized.split('/').pop() ?? normalized));
    if (hits) matched = !negated;
  }
  return matched;
}

function walkFiles(dir: string, root: string, out: string[]): void {
  let entries: string[] = [];
  try {
    entries = readdirSync(dir);
  } catch {
    return;
  }
  for (const name of entries) {
    if (name === '.git') continue;
    const full = join(dir, name);
    let st: ReturnType<typeof lstatSync>;
    try {
      st = lstatSync(full);
    } catch {
      continue;
    }
    if (st.isSymbolicLink()) continue;
    if (st.isDirectory()) {
      walkFiles(full, root, out);
    } else if (st.isFile()) {
      out.push(relative(root, full).replace(/\\/g, '/'));
    }
  }
}

function isWithinRoot(rootPath: string, candidatePath: string): boolean {
  const rel = relative(rootPath, candidatePath);
  return (
    rel !== '' &&
    rel !== '..' &&
    !rel.startsWith('../') &&
    !rel.startsWith('..\\') &&
    !isAbsolute(rel)
  );
}

function isSafeRelativePath(rootDir: string, rel: string): boolean {
  if (!rel || rel.includes('\0') || isAbsolute(rel)) return false;
  const normalized = rel.replace(/\\/g, '/').replace(/\/+$/, '');
  if (normalized === '.git' || normalized.startsWith('.git/')) return false;
  const rootResolved = resolve(rootDir);
  const resolved = resolve(rootResolved, normalized);
  return isWithinRoot(rootResolved, resolved);
}

function isAncestorRealPathContained(rootReal: string, targetPath: string): boolean {
  let cursor = dirname(resolve(targetPath));
  while (!existsSync(cursor)) {
    const parent = dirname(cursor);
    if (parent === cursor) return false;
    cursor = parent;
  }
  try {
    const cursorReal = realpathSync(cursor);
    return cursorReal === rootReal || isWithinRoot(rootReal, cursorReal);
  } catch {
    return false;
  }
}

/**
 * Copy files matching `.worktreeinclude` from `sourceDir` into `targetDir`
 * without overwriting already-checked-out tracked files in `targetDir`.
 */
export function copyWorktreeIncludes(params: {
  sourceDir: string;
  targetDir: string;
  includeFileDir?: string;
}): string[] {
  const includeDir = params.includeFileDir ?? params.sourceDir;
  const includeFile = join(includeDir, WORKTREE_INCLUDE_FILENAME);
  if (!existsSync(includeFile)) return [];
  const patterns = parseWorktreeInclude(readFileSync(includeFile, 'utf8'));
  if (patterns.length === 0) return [];

  const sourceReal = realpathSync(params.sourceDir);
  const targetReal = realpathSync(params.targetDir);
  const candidates: string[] = [];
  walkFiles(params.sourceDir, params.sourceDir, candidates);

  const copied: string[] = [];
  for (const relPath of candidates) {
    if (!matchesWorktreeIncludePattern(relPath, patterns)) continue;
    if (!isSafeRelativePath(params.sourceDir, relPath)) continue;
    if (!isSafeRelativePath(params.targetDir, relPath)) continue;
    const src = join(params.sourceDir, relPath);
    const dest = join(params.targetDir, relPath);
    if (existsSync(dest)) continue;
    try {
      if (!isWithinRoot(sourceReal, realpathSync(src))) continue;
    } catch {
      continue;
    }
    if (!isAncestorRealPathContained(targetReal, dest)) continue;
    mkdirSync(dirname(dest), { recursive: true });
    copyFileSync(src, dest);
    copied.push(relPath);
  }
  return copied;
}

/**
 * Symlink shared cache directories (e.g. `node_modules`, `.cache`) from
 * `sourceDir` into `targetDir` when present in source and absent in target.
 */
export function linkSharedDirectories(params: {
  sourceDir: string;
  targetDir: string;
  directories: readonly string[];
}): string[] {
  const sourceReal = realpathSync(params.sourceDir);
  const targetReal = realpathSync(params.targetDir);
  const linked: string[] = [];
  for (const rawDir of params.directories) {
    const rel = rawDir.trim().replace(/^\.\//, '').replace(/\/+$/, '');
    if (!isSafeRelativePath(params.sourceDir, rel)) continue;
    if (!isSafeRelativePath(params.targetDir, rel)) continue;
    const src = join(params.sourceDir, rel);
    const dest = join(params.targetDir, rel);
    if (!existsSync(src) || existsSync(dest)) continue;
    try {
      if (!statSync(src).isDirectory()) continue;
      if (!isWithinRoot(sourceReal, realpathSync(src))) continue;
    } catch {
      continue;
    }
    if (!isAncestorRealPathContained(targetReal, dest)) continue;
    mkdirSync(dirname(dest), { recursive: true });
    symlinkSync(src, dest, 'dir');
    linked.push(rel);
  }
  return linked;
}

/**
 * Persist thread/branch/PR summary metadata before a worktree directory is
 * removed during GC (`orca#59580`) so historical session context is never orphaned.
 */
export function archiveWorktreeMetadata(params: {
  workspacesRoot: string;
  conversationId: string;
  branch: string | null;
  baseRepoDir: string | null;
  lastActivityMs: number;
  reason: 'orphan' | 'reclaim';
  metadata?: Record<string, unknown>;
}): string {
  const id = params.conversationId;
  if (
    !id ||
    id === '.' ||
    id === '..' ||
    id.includes('/') ||
    id.includes('\\') ||
    id.includes('\0')
  ) {
    throw new Error(`invalid conversationId for worktree archive: ${id}`);
  }
  const archiveDir = join(params.workspacesRoot, ARCHIVE_DIR_NAME);
  if (!isSafeRelativePath(archiveDir, `${id}.json`)) {
    throw new Error(`invalid conversationId for worktree archive: ${id}`);
  }
  mkdirSync(archiveDir, { recursive: true });
  const summary: WorktreeArchiveSummary = {
    conversationId: id,
    branch: params.branch,
    baseRepoDir: params.baseRepoDir,
    lastActivityMs: params.lastActivityMs,
    archivedAtMs: Date.now(),
    reason: params.reason,
    ...(params.metadata !== undefined ? { metadata: params.metadata } : {}),
  };
  const targetPath = join(archiveDir, `${id}.json`);
  const tmpPath = `${targetPath}.tmp-${process.pid}`;
  writeFileSync(tmpPath, `${JSON.stringify(summary, null, 2)}\n`, 'utf8');
  renameSync(tmpPath, targetPath);
  return targetPath;
}

const DEFAULT_DIRTY_PATCH_MAX_BYTES = 2 * 1024 * 1024;

export function saveDirtyWorktreePatch(params: {
  workspacesRoot: string;
  conversationId: string;
  diffText: string;
  untrackedPaths: readonly string[];
  maxBytes?: number;
}): string {
  const id = params.conversationId;
  if (
    !id ||
    id === '.' ||
    id === '..' ||
    id.includes('/') ||
    id.includes('\\') ||
    id.includes('\0')
  ) {
    throw new Error(`invalid conversationId for dirty worktree patch: ${id}`);
  }
  const archiveDir = join(params.workspacesRoot, ARCHIVE_DIR_NAME);
  if (!isSafeRelativePath(archiveDir, `${id}.patch`)) {
    throw new Error(`invalid conversationId for dirty worktree patch: ${id}`);
  }
  mkdirSync(archiveDir, { recursive: true });
  const maxBytes = params.maxBytes ?? DEFAULT_DIRTY_PATCH_MAX_BYTES;
  const header = [
    `# Dirty worktree backup for ${id}`,
    '## Dirty paths',
    ...params.untrackedPaths.map((p) => `- ${p}`),
    '## git diff HEAD',
    '',
  ].join('\n');
  const full = `${header}${params.diffText}`;
  const fullBuf = Buffer.from(full, 'utf8');
  const content =
    fullBuf.length <= maxBytes
      ? fullBuf
      : Buffer.concat([
          fullBuf.subarray(0, maxBytes),
          Buffer.from('\n...<truncated by cairn dirty reclaim>\n', 'utf8'),
        ]);
  const targetPath = join(archiveDir, `${id}.patch`);
  const tmpPath = `${targetPath}.tmp-${process.pid}`;
  writeFileSync(tmpPath, content);
  renameSync(tmpPath, targetPath);
  return targetPath;
}
