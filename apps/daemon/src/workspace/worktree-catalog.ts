import { existsSync, readdirSync, realpathSync, rmSync, statSync } from 'node:fs';
import { lstat, readdir } from 'node:fs/promises';
import { basename, dirname, join, resolve } from 'node:path';
import type { MachineWorktreeItem, MachineWorktreesRemoveResult } from '@cairn/shared';
import { isWithinRoot } from '@cairn/shared/path-boundary';
import type { DaemonLogger } from '../machine/log.js';
import { gitPrim } from './git/index.js';
import { archiveWorktreeMetadata, saveDirtyWorktreePatch } from './include.js';
import {
  baseRepoDirFromCommonGitDir,
  CONV_DIR_PATTERN,
  isScratchDir,
  isWorktreeDir,
  lastWorkspaceActivity,
} from './paths.js';
import { listConversationWorkspaces } from './reclaim.js';

const DEFAULT_SIZE_TTL_MS = 5 * 60 * 1000;
const YIELD_EVERY_ENTRIES = 64;

interface CachedWorktreeSize {
  readonly sizeBytes: number;
  readonly mtimeMs: number;
  readonly measuredAt: number;
}

const yieldEventLoop = () => new Promise<void>((r) => setImmediate(r));

export async function measureDirectoryBytesLowPriority(
  rootDir: string,
  signal?: AbortSignal,
): Promise<number | null> {
  const stack = [rootDir];
  let total = 0;
  let seen = 0;
  while (stack.length > 0) {
    if (signal?.aborted) return null;
    const current = stack.pop();
    if (current === undefined) break;
    let names: string[];
    try {
      names = await readdir(current);
    } catch {
      continue;
    }
    for (const name of names) {
      seen += 1;
      if (seen % YIELD_EVERY_ENTRIES === 0) {
        await yieldEventLoop();
        if (signal?.aborted) return null;
      }
      const full = join(current, name);
      try {
        const st = await lstat(full);
        if (st.isSymbolicLink()) continue;
        if (st.isDirectory()) {
          stack.push(full);
        } else if (st.isFile()) {
          total += st.size;
        }
      } catch (err) {
        if ((err as NodeJS.ErrnoException)?.code !== 'ENOENT') {
          console.warn('[worktree-catalog] failed to stat entry', {
            path: full,
            err: err instanceof Error ? err.message : String(err),
          });
        }
      }
    }
  }
  return total;
}

export class WorktreeSizeCache {
  private readonly entries = new Map<string, CachedWorktreeSize>();
  private readonly ttlMs: number;

  constructor(ttlMs = DEFAULT_SIZE_TTL_MS) {
    this.ttlMs = ttlMs;
  }

  peek(dir: string): number | null {
    return this.entries.get(dir)?.sizeBytes ?? null;
  }

  async getOrMeasure(
    dir: string,
    opts: { now?: number; signal?: AbortSignal } = {},
  ): Promise<number | null> {
    const now = opts.now ?? Date.now();
    let mtimeMs = 0;
    try {
      mtimeMs = statSync(dir).mtimeMs;
    } catch {
      this.entries.delete(dir);
      return null;
    }
    const cached = this.entries.get(dir);
    if (
      cached !== undefined &&
      cached.mtimeMs === mtimeMs &&
      now - cached.measuredAt < this.ttlMs
    ) {
      return cached.sizeBytes;
    }
    const sizeBytes = await measureDirectoryBytesLowPriority(dir, opts.signal);
    if (sizeBytes === null) return cached?.sizeBytes ?? null;
    this.entries.set(dir, { sizeBytes, mtimeMs, measuredAt: now });
    return sizeBytes;
  }

  prune(existingDirs: ReadonlySet<string>): void {
    for (const dir of this.entries.keys()) {
      if (!existingDirs.has(dir)) this.entries.delete(dir);
    }
  }
}

function canonicalPath(p: string): string {
  try {
    return realpathSync(p);
  } catch {
    return resolve(p);
  }
}

function projectIdFromBaseRepoDir(workspacesRoot: string, baseRepoDir: string): string | null {
  const projectDir = dirname(baseRepoDir);
  if (canonicalPath(dirname(projectDir)) !== canonicalPath(workspacesRoot)) return null;
  const name = basename(projectDir);
  return name === '' || name === '.' || name === '..' ? null : name;
}

export async function listWorktreeSummaries(input: {
  workspacesRoot: string;
  activeSessionIds: ReadonlySet<string>;
  sizeCache?: WorktreeSizeCache;
  measureSizes?: boolean;
  signal?: AbortSignal;
}): Promise<MachineWorktreeItem[]> {
  const names = listConversationWorkspaces(input.workspacesRoot);
  const existingDirs = new Set<string>();
  const items: MachineWorktreeItem[] = [];

  for (const name of names) {
    if (input.signal?.aborted) break;
    const dir = join(input.workspacesRoot, name);
    existingDirs.add(dir);
    if (!isWorktreeDir(dir)) continue;
    const branch = await gitPrim.currentBranch(dir).catch(() => null);
    if (branch === null || branch.trim() === '') continue;
    const commonDir = await gitPrim.commonGitDir(dir).catch(() => null);
    const projectId =
      commonDir === null
        ? null
        : projectIdFromBaseRepoDir(input.workspacesRoot, baseRepoDirFromCommonGitDir(commonDir));
    const lastUsedAt = Math.round(await lastWorkspaceActivity(dir));
    const dirty = await gitPrim.dirtyPaths(dir).catch(() => []);
    const unpushed = dirty.length > 0 ? 0 : await gitPrim.unpushedCommitCount(dir).catch(() => 0);
    const sizeBytes =
      input.sizeCache === undefined
        ? null
        : input.measureSizes === false
          ? input.sizeCache.peek(dir)
          : await input.sizeCache.getOrMeasure(dir, { signal: input.signal });
    items.push({
      id: name,
      projectId,
      branch,
      lastUsedAt: lastUsedAt > 0 ? lastUsedAt : null,
      sizeBytes,
      running: input.activeSessionIds.has(name),
      onlyHere: dirty.length > 0 || unpushed > 0,
    });
  }

  input.sizeCache?.prune(existingDirs);
  return items;
}

export async function removeWorktreeById(input: {
  workspacesRoot: string;
  worktreeId: string;
  activeSessionIds: ReadonlySet<string>;
  logger: DaemonLogger;
  onlyIfClean?: boolean;
}): Promise<MachineWorktreesRemoveResult> {
  const { worktreeId } = input;
  if (!CONV_DIR_PATTERN.test(worktreeId)) {
    return { status: 'not_found' };
  }
  const root = resolve(input.workspacesRoot);
  const dir = resolve(root, worktreeId);
  if (!isWithinRoot(root, dir, { allowRoot: false })) {
    return { status: 'not_found' };
  }
  if (input.activeSessionIds.has(worktreeId)) {
    return { status: 'running', error: 'Worktree is in use by a running task' };
  }
  if (!existsSync(dir)) {
    return { status: 'not_found' };
  }
  if (isScratchDir(dir)) {
    if (input.onlyIfClean) {
      return { status: 'dirty', error: 'Scratch folder cannot be auto-archived' };
    }
    if (input.activeSessionIds.has(worktreeId)) {
      return { status: 'running', error: 'Worktree is in use by a running task' };
    }
    rmSync(dir, { recursive: true, force: true });
    input.logger.workspace(`removed requested scratch folder ${worktreeId}`);
    return { status: 'removed' };
  }
  if (!isWorktreeDir(dir)) {
    return { status: 'not_found' };
  }
  try {
    const dirty = await gitPrim.dirtyPaths(dir);
    if (input.onlyIfClean) {
      const unpushed = dirty.length > 0 ? 0 : await gitPrim.unpushedCommitCount(dir).catch(() => 1);
      if (dirty.length > 0 || unpushed > 0) {
        return { status: 'dirty', error: 'Worktree has uncommitted or unpushed changes' };
      }
    }
    let extraMeta: Record<string, unknown> = input.onlyIfClean
      ? { autoArchivedMerged: true }
      : { manualRemoval: true };
    if (dirty.length > 0) {
      const diffText = (await gitPrim.diffHead(dir, 15_000).catch(() => null)) ?? '';
      saveDirtyWorktreePatch({
        workspacesRoot: input.workspacesRoot,
        conversationId: worktreeId,
        diffText,
        untrackedPaths: dirty,
      });
      extraMeta = {
        ...extraMeta,
        savedDirtyPatch: true,
        dirtyFileCount: dirty.length,
      };
    }
    const branch = await gitPrim.currentBranch(dir);
    const commonDir = await gitPrim.commonGitDir(dir);
    const lastActivityMs = await lastWorkspaceActivity(dir);
    if (commonDir === null) {
      return { status: 'failed', error: 'Could not resolve repository git dir' };
    }
    const baseRepoDir = baseRepoDirFromCommonGitDir(commonDir);
    if (input.activeSessionIds.has(worktreeId)) {
      return { status: 'running', error: 'Worktree is in use by a running task' };
    }
    archiveWorktreeMetadata({
      workspacesRoot: input.workspacesRoot,
      conversationId: worktreeId,
      branch,
      baseRepoDir,
      lastActivityMs,
      reason: 'reclaim',
      metadata: extraMeta,
    });
    if (input.activeSessionIds.has(worktreeId)) {
      return { status: 'running', error: 'Worktree is in use by a running task' };
    }
    await gitPrim.worktreeRemoveForce(baseRepoDir, dir);
    await gitPrim.worktreePrune(baseRepoDir);
    input.logger.workspace(
      `removed requested worktree ${worktreeId}${branch === null ? '' : ` (branch ${branch} kept)`}`,
    );
    return { status: 'removed' };
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    input.logger.workspace(`removing requested worktree ${worktreeId} failed: ${message}`);
    return { status: 'failed', error: message.slice(0, 500) };
  }
}

export function startWorktreeReporter(options: {
  readonly workspacesRoot: string;
  readonly activeSessionIds: ReadonlySet<string>;
  readonly report: (worktrees: MachineWorktreeItem[], signal: AbortSignal) => Promise<void>;
  readonly signal: AbortSignal;
  readonly log: (line: string) => void;
  readonly intervalMs?: number;
  readonly autoStart?: boolean;
}): { readonly refresh: () => void; readonly stop: () => void } {
  const sizeCache = new WorktreeSizeCache();
  const intervalMs = options.intervalMs ?? 60_000;
  let stopped = false;
  let inFlight = false;
  let rerun = false;

  const run = async (): Promise<void> => {
    if (stopped || options.signal.aborted) return;
    if (inFlight) {
      rerun = true;
      return;
    }
    inFlight = true;
    try {
      do {
        rerun = false;
        if (stopped || options.signal.aborted) break;
        const exists = (() => {
          try {
            return readdirSync(options.workspacesRoot).length >= 0;
          } catch {
            return false;
          }
        })();
        const items = exists
          ? await listWorktreeSummaries({
              workspacesRoot: options.workspacesRoot,
              activeSessionIds: options.activeSessionIds,
              sizeCache,
              measureSizes: true,
              signal: options.signal,
            })
          : [];
        if (stopped || options.signal.aborted) break;
        await options.report(items, options.signal);
      } while (rerun && !stopped && !options.signal.aborted);
    } catch (error) {
      if (!stopped && !options.signal.aborted) {
        options.log(
          `worktree report failed: ${error instanceof Error ? error.message : String(error)}`,
        );
      }
    } finally {
      inFlight = false;
    }
  };

  const timer = setInterval(() => {
    void run();
  }, intervalMs);
  timer.unref?.();
  if (options.autoStart !== false) void run();

  const stop = () => {
    stopped = true;
    clearInterval(timer);
  };
  options.signal.addEventListener('abort', stop, { once: true });

  return {
    refresh: () => {
      void run();
    },
    stop,
  };
}
