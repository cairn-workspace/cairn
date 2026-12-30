import { execFile } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import {
  type Dirent,
  lstatSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  readlinkSync,
  realpathSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { mkdir } from 'node:fs/promises';
import path from 'node:path';
import { worktreeAddBranchArgs, worktreeRemoveForceArgs } from '../../../workspace/git/worktree.js';
import { hasGitEntry } from '../../../workspace/paths.js';
import type {
  CapturedPathSnapshot,
  GitExec,
  GitExecResult,
  GitSnapshot,
  PorcelainEntry,
} from './types.js';

export async function defaultGitExec(args: readonly string[], cwd: string): Promise<GitExecResult> {
  return new Promise((resolve) => {
    const resolvedCwd = path.resolve(cwd);
    execFile(
      'git',
      [...args],
      {
        cwd,
        env: { ...process.env, GIT_CEILING_DIRECTORIES: path.dirname(resolvedCwd) },
        maxBuffer: 10 * 1024 * 1024,
      },
      (error, stdout, stderr) => {
        if (!error) {
          resolve({ ok: true, stdout, stderr, exitCode: 0 });
          return;
        }
        const exitCode = typeof error.code === 'number' ? error.code : 1;
        resolve({
          ok: false,
          stdout,
          stderr: stderr || error.message,
          exitCode,
        });
      },
    );
  });
}

function sanitizeSlug(input: string | undefined): string {
  if (!input) return '';
  return input
    .toLowerCase()
    .replace(/[^a-z0-9-]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 32);
}

function parsePorcelainZ(stdout: string): PorcelainEntry[] {
  const entries: PorcelainEntry[] = [];
  const tokens = stdout.split('\0');
  for (let i = 0; i < tokens.length; i += 1) {
    const token = tokens[i];
    if (!token || token.length < 4) continue;
    const xy = token.slice(0, 2);
    const filePath = token.slice(3);
    const isRenameOrCopy = xy[0] === 'R' || xy[0] === 'C' || xy[1] === 'R' || xy[1] === 'C';
    let origPath: string | undefined;
    if (isRenameOrCopy && i + 1 < tokens.length) {
      origPath = tokens[i + 1];
      i += 1;
    }
    entries.push({ xy, path: filePath, ...(origPath !== undefined ? { origPath } : {}) });
  }
  return entries;
}

function resolveSafeRelPath(
  cwd: string,
  relPath: string,
): {
  readonly resolvedCwd: string;
  readonly segments: readonly string[];
  readonly absPath: string;
} | null {
  if (!relPath || relPath.includes('\0') || path.isAbsolute(relPath)) return null;
  const rawSegments = relPath.split(/[\\/]+/).filter((seg) => seg !== '');
  if (rawSegments.length === 0) return null;
  for (const seg of rawSegments) {
    if (seg === '.' || seg === '..') return null;
  }
  const resolvedCwd = path.resolve(cwd);
  const absPath = path.resolve(resolvedCwd, ...rawSegments);
  const relativeBack = path.relative(resolvedCwd, absPath);
  if (relativeBack === '' || relativeBack.startsWith('..') || path.isAbsolute(relativeBack)) {
    return null;
  }
  return { resolvedCwd, segments: rawSegments, absPath };
}

function hasIntermediateSymlink(resolvedCwd: string, segments: readonly string[]): boolean {
  for (let i = 0; i < segments.length - 1; i += 1) {
    const segPath = path.join(resolvedCwd, ...segments.slice(0, i + 1));
    try {
      const st = lstatSync(segPath);
      if (st.isSymbolicLink() || !st.isDirectory()) return true;
    } catch {
      return false;
    }
  }
  return false;
}

function cleanIntermediateSymlinkOrNonDir(
  resolvedCwd: string,
  segments: readonly string[],
  allowedSymlinkSegments?: ReadonlySet<string>,
): void {
  for (let i = 0; i < segments.length - 1; i += 1) {
    const relPrefix = segments.slice(0, i + 1).join('/');
    if (allowedSymlinkSegments?.has(relPrefix)) continue;
    const segPath = path.join(resolvedCwd, ...segments.slice(0, i + 1));
    try {
      const st = lstatSync(segPath);
      if (st.isSymbolicLink() || !st.isDirectory()) {
        rmSync(segPath, { recursive: true, force: true });
        return;
      }
    } catch {
      return;
    }
  }
}

function safeRemoveRelPath(
  cwd: string,
  relPath: string,
  allowedSymlinkSegments?: ReadonlySet<string>,
): void {
  const resolved = resolveSafeRelPath(cwd, relPath);
  if (!resolved) return;
  for (let i = 0; i < resolved.segments.length - 1; i += 1) {
    const relPrefix = resolved.segments.slice(0, i + 1).join('/');
    const segPath = path.join(resolved.resolvedCwd, ...resolved.segments.slice(0, i + 1));
    try {
      const st = lstatSync(segPath);
      if (st.isSymbolicLink()) {
        if (!allowedSymlinkSegments?.has(relPrefix)) {
          rmSync(segPath, { recursive: true, force: true });
        }
        return;
      }
      if (!st.isDirectory()) return;
    } catch {
      return;
    }
  }
  rmSync(resolved.absPath, { recursive: true, force: true });
}

function safeRestorePathSnapshot(
  cwd: string,
  relPath: string,
  snap: CapturedPathSnapshot,
  allowedSymlinkSegments?: ReadonlySet<string>,
): void {
  const resolved = resolveSafeRelPath(cwd, relPath);
  if (!resolved) return;
  cleanIntermediateSymlinkOrNonDir(resolved.resolvedCwd, resolved.segments, allowedSymlinkSegments);
  if (snap.kind === 'deleted') {
    safeRemoveRelPath(cwd, relPath, allowedSymlinkSegments);
    return;
  }
  if (snap.kind === 'file') {
    mkdirSync(path.dirname(resolved.absPath), { recursive: true });
    rmSync(resolved.absPath, { recursive: true, force: true });
    writeFileSync(resolved.absPath, snap.content, { mode: snap.mode });
    return;
  }
  if (snap.kind === 'symlink') {
    mkdirSync(path.dirname(resolved.absPath), { recursive: true });
    rmSync(resolved.absPath, { recursive: true, force: true });
    symlinkSync(snap.target, resolved.absPath);
    return;
  }
  if (snap.kind === 'dir') {
    try {
      const st = lstatSync(resolved.absPath);
      if (st.isSymbolicLink() || !st.isDirectory()) {
        rmSync(resolved.absPath, { recursive: true, force: true });
      }
    } catch {
      mkdirSync(resolved.absPath, { recursive: true });
      return;
    }
    mkdirSync(resolved.absPath, { recursive: true });
  }
}

function capturePathSnapshot(cwd: string, relPath: string): CapturedPathSnapshot {
  const resolved = resolveSafeRelPath(cwd, relPath);
  if (!resolved || hasIntermediateSymlink(resolved.resolvedCwd, resolved.segments)) {
    return { kind: 'deleted' };
  }
  try {
    const st = lstatSync(resolved.absPath);
    if (st.isSymbolicLink()) {
      return { kind: 'symlink', target: readlinkSync(resolved.absPath) };
    }
    if (st.isFile()) {
      return { kind: 'file', content: readFileSync(resolved.absPath), mode: st.mode };
    }
    if (st.isDirectory()) {
      return { kind: 'dir' };
    }
    return { kind: 'deleted' };
  } catch {
    return { kind: 'deleted' };
  }
}

function collectNonGitEntries(
  rootCwd: string,
  relDir: string,
  out: Map<string, CapturedPathSnapshot>,
): void {
  const absDir = relDir === '' ? rootCwd : path.join(rootCwd, relDir);
  let dirents: Dirent[];
  try {
    dirents = readdirSync(absDir, { withFileTypes: true });
  } catch {
    return;
  }
  if (relDir !== '' && dirents.length === 0) {
    out.set(relDir, { kind: 'dir' });
    return;
  }
  for (const dirent of dirents) {
    const relPath = relDir === '' ? dirent.name : `${relDir}/${dirent.name}`;
    const absPath = path.join(rootCwd, relPath);
    try {
      const st = lstatSync(absPath);
      if (st.isSymbolicLink()) {
        out.set(relPath, { kind: 'symlink', target: readlinkSync(absPath) });
      } else if (st.isDirectory()) {
        collectNonGitEntries(rootCwd, relPath, out);
      } else if (st.isFile()) {
        out.set(relPath, { kind: 'file', content: readFileSync(absPath), mode: st.mode });
      }
    } catch {}
  }
}

export function snapshotsDiffer(baseline: GitSnapshot, after: GitSnapshot): boolean {
  if (baseline.isGitRepo !== after.isGitRepo) return true;
  if (baseline.head !== after.head) return true;
  if (baseline.indexTree !== after.indexTree) return true;
  if (baseline.status !== after.status) return true;
  if (baseline.dirtyFiles.size !== after.dirtyFiles.size) return true;
  for (const [relPath, baseEntry] of baseline.dirtyFiles) {
    const afterEntry = after.dirtyFiles.get(relPath);
    if (!afterEntry || afterEntry.kind !== baseEntry.kind) return true;
    if (baseEntry.kind === 'file' && afterEntry.kind === 'file') {
      if (!baseEntry.content.equals(afterEntry.content) || baseEntry.mode !== afterEntry.mode) {
        return true;
      }
    } else if (baseEntry.kind === 'symlink' && afterEntry.kind === 'symlink') {
      if (baseEntry.target !== afterEntry.target) return true;
    }
  }
  return false;
}

export async function isOwnGitWorktreeRoot(gitExec: GitExec, cwd: string): Promise<boolean> {
  if (!hasGitEntry(cwd)) return false;
  const topRes = await gitExec(['rev-parse', '--show-toplevel'], cwd);
  if (!topRes.ok) return false;
  try {
    return realpathSync(topRes.stdout.trim()) === realpathSync(cwd);
  } catch {
    return false;
  }
}

export async function snapshotGitState(gitExec: GitExec, cwd: string): Promise<GitSnapshot> {
  if (!(await isOwnGitWorktreeRoot(gitExec, cwd))) {
    const files = new Map<string, CapturedPathSnapshot>();
    collectNonGitEntries(cwd, '', files);
    return {
      isGitRepo: false,
      head: null,
      indexTree: null,
      status: '',
      entries: [],
      trackedPaths: new Set<string>(),
      dirtyFiles: files,
    };
  }
  const [headRes, indexTreeRes, statusRes, lsFilesRes] = await Promise.all([
    gitExec(['rev-parse', 'HEAD'], cwd),
    gitExec(['write-tree'], cwd),
    gitExec(['status', '--porcelain=v1', '-z', '-uall', '--no-renames'], cwd),
    gitExec(['ls-files', '-z'], cwd),
  ]);
  const status = statusRes.ok ? statusRes.stdout : '';
  const entries = statusRes.ok ? parsePorcelainZ(status) : [];
  const trackedPaths = new Set<string>(
    lsFilesRes.ok ? lsFilesRes.stdout.split(' ').filter((p) => p !== '') : [],
  );
  const dirtyFiles = new Map<string, CapturedPathSnapshot>();
  for (const entry of entries) {
    dirtyFiles.set(entry.path, capturePathSnapshot(cwd, entry.path));
    if (entry.origPath !== undefined) {
      dirtyFiles.set(entry.origPath, capturePathSnapshot(cwd, entry.origPath));
    }
  }
  return {
    isGitRepo: true,
    head: headRes.ok ? headRes.stdout.trim() : null,
    indexTree: indexTreeRes.ok ? indexTreeRes.stdout.trim() : null,
    status,
    entries,
    trackedPaths,
    dirtyFiles,
  };
}

function restoreNonGitDirectory(cwd: string, baseline: GitSnapshot, after: GitSnapshot): void {
  const allowedSymlinks = new Set<string>();
  for (const [relPath, snap] of baseline.dirtyFiles) {
    if (snap.kind === 'symlink') allowedSymlinks.add(relPath);
  }
  for (const relPath of after.dirtyFiles.keys()) {
    if (!baseline.dirtyFiles.has(relPath)) {
      safeRemoveRelPath(cwd, relPath, allowedSymlinks);
    }
  }
  for (const [relPath, snap] of baseline.dirtyFiles) {
    safeRestorePathSnapshot(cwd, relPath, snap, allowedSymlinks);
  }
}

export async function restoreGitState(
  gitExec: GitExec,
  cwd: string,
  baseline: GitSnapshot,
  after: GitSnapshot,
): Promise<void> {
  if (!baseline.isGitRepo || !after.isGitRepo) {
    restoreNonGitDirectory(cwd, baseline, after);
    return;
  }
  if (!(await isOwnGitWorktreeRoot(gitExec, cwd))) {
    return;
  }
  const allowedSymlinks = new Set<string>();
  for (const [relPath, snap] of baseline.dirtyFiles) {
    if (snap.kind === 'symlink') allowedSymlinks.add(relPath);
  }
  const cleanAfterEntries = () => {
    for (const entry of after.entries) {
      const pathsToClean =
        entry.origPath !== undefined ? [entry.path, entry.origPath] : [entry.path];
      for (const relPath of pathsToClean) {
        const resolved = resolveSafeRelPath(cwd, relPath);
        if (!resolved) continue;
        cleanIntermediateSymlinkOrNonDir(resolved.resolvedCwd, resolved.segments, allowedSymlinks);
        if (!baseline.trackedPaths.has(relPath) && !baseline.dirtyFiles.has(relPath)) {
          safeRemoveRelPath(cwd, relPath, allowedSymlinks);
        } else if (baseline.trackedPaths.has(relPath) && !baseline.dirtyFiles.has(relPath)) {
          try {
            const st = lstatSync(resolved.absPath);
            if (st.isDirectory()) {
              rmSync(resolved.absPath, { recursive: true, force: true });
            }
          } catch {}
        }
      }
    }
  };
  cleanAfterEntries();
  if (baseline.head !== null && after.head !== baseline.head) {
    await gitExec(['reset', '--hard', baseline.head], cwd);
  }
  if (baseline.indexTree !== null) {
    await gitExec(['read-tree', '--reset', baseline.indexTree], cwd);
    await gitExec(['checkout-index', '-a', '-f'], cwd);
  } else if (baseline.head !== null) {
    await gitExec(['checkout', '--', '.'], cwd);
  }
  cleanAfterEntries();
  for (const [relPath, snap] of baseline.dirtyFiles) {
    safeRestorePathSnapshot(cwd, relPath, snap, allowedSymlinks);
  }
  if (baseline.indexTree !== null) {
    await gitExec(['read-tree', '--reset', baseline.indexTree], cwd);
  }
}

export async function createHelperWorktree(
  gitExec: GitExec,
  parentCwd: string,
  worktreeRoot: string,
  name: string | undefined,
): Promise<
  | {
      readonly ok: true;
      readonly worktreePath: string;
      readonly branch: string;
      readonly baseHead: string;
    }
  | { readonly ok: false; readonly error: string }
> {
  if (!(await isOwnGitWorktreeRoot(gitExec, parentCwd))) {
    return {
      ok: false,
      error: 'Parent workspace is not a git repository root.',
    };
  }
  const headRes = await gitExec(['rev-parse', 'HEAD'], parentCwd);
  if (!headRes.ok) {
    return {
      ok: false,
      error: headRes.stderr.trim() || 'Parent workspace is not a git repository.',
    };
  }
  const baseHead = headRes.stdout.trim();
  const slug = sanitizeSlug(name);
  const id = slug ? `${slug}-${randomUUID().slice(0, 8)}` : randomUUID().slice(0, 12);
  const branch = `cairn/helper/${id}`;
  const worktreePath = path.join(worktreeRoot, id);
  await mkdir(worktreeRoot, { recursive: true });
  const addRes = await gitExec(worktreeAddBranchArgs(branch, worktreePath, baseHead), parentCwd);
  if (!addRes.ok) {
    return {
      ok: false,
      error: addRes.stderr.trim() || `Failed to create helper worktree at ${worktreePath}.`,
    };
  }
  return { ok: true, worktreePath, branch, baseHead };
}

export async function cleanupHelperWorktree(
  gitExec: GitExec,
  parentCwd: string,
  worktreePath: string,
  branch: string,
  deleteBranch: boolean,
): Promise<void> {
  await gitExec(worktreeRemoveForceArgs(worktreePath), parentCwd);
  if (deleteBranch) {
    await gitExec(['branch', '-D', branch], parentCwd);
  }
}

export class SharedBaselineTracker {
  private sharedBaseline: { snapshot: GitSnapshot; activeCount: number } | null = null;
  private sharedBaselineLock: Promise<void> = Promise.resolve();

  constructor(
    private readonly gitExec: GitExec,
    private readonly parentCwd: string,
  ) {}

  private async withLock<T>(fn: () => Promise<T>): Promise<T> {
    const prev = this.sharedBaselineLock;
    let release!: () => void;
    this.sharedBaselineLock = new Promise<void>((resolve) => {
      release = resolve;
    });
    await prev;
    try {
      return await fn();
    } finally {
      release();
    }
  }

  async acquire(): Promise<GitSnapshot> {
    return this.withLock(async () => {
      if (this.sharedBaseline === null) {
        const snapshot = await snapshotGitState(this.gitExec, this.parentCwd);
        this.sharedBaseline = { snapshot, activeCount: 1 };
      } else {
        this.sharedBaseline.activeCount += 1;
      }
      return this.sharedBaseline.snapshot;
    });
  }

  async release(restoreIfChanged: boolean): Promise<boolean> {
    return this.withLock(async () => {
      const entry = this.sharedBaseline;
      if (!entry) return false;
      entry.activeCount = Math.max(0, entry.activeCount - 1);
      let sharedWrite = false;
      try {
        if (restoreIfChanged) {
          const after = await snapshotGitState(this.gitExec, this.parentCwd);
          if (snapshotsDiffer(entry.snapshot, after)) {
            sharedWrite = true;
            await restoreGitState(this.gitExec, this.parentCwd, entry.snapshot, after);
          }
        }
      } finally {
        if (entry.activeCount === 0) {
          this.sharedBaseline = null;
        }
      }
      return sharedWrite;
    });
  }
}
