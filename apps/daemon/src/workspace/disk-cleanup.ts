import { existsSync, lstatSync, readdirSync, rmSync, statSync, truncateSync } from 'node:fs';
import { dirname, join } from 'node:path';
import type { MachineCleanupGroup, MachineCleanupGroupId } from '@cairn/shared';
import { STRUCTURED_ERROR_LOG_FILENAME } from '../machine/log.js';
import type { StatePaths } from '../machine/state.js';
import { projectDepsTemplateDir } from './deps-template.js';
import { gitPrim } from './git/index.js';
import type { WorkspaceManager } from './index.js';
import { CONV_DIR_PATTERN, isScratchDir, isWorktreeDir } from './paths.js';
import { measureDirectoryBytesLowPriority, type WorktreeSizeCache } from './worktree-catalog.js';

const BYTES_PER_MB = 1024 * 1024;

function bytesToMb(bytes: number): number {
  return Math.max(0, Math.round(bytes / BYTES_PER_MB));
}

async function isCleanWorktree(dir: string): Promise<boolean> {
  if (isScratchDir(dir)) return true;
  if (!isWorktreeDir(dir)) return false;
  try {
    const dirty = await gitPrim.dirtyPaths(dir);
    if (dirty.length > 0) return false;
    const unpushed = await gitPrim.unpushedCommitCount(dir);
    if (unpushed > 0) {
      const unmerged = await gitPrim.unmergedPatchCount(dir);
      if (unmerged === null || unmerged > 0) return false;
    }
    return true;
  } catch {
    return false;
  }
}

export async function findCleanEndedWorktreeIds(input: {
  readonly workspacesRoot: string;
  readonly reclaimableConversationIds: readonly string[];
  readonly activeSessionIds: ReadonlySet<string>;
  readonly signal?: AbortSignal;
}): Promise<string[]> {
  const clean: string[] = [];
  for (const id of new Set(input.reclaimableConversationIds)) {
    if (input.signal?.aborted) break;
    if (!CONV_DIR_PATTERN.test(id) || input.activeSessionIds.has(id)) continue;
    const dir = join(input.workspacesRoot, id);
    if (!existsSync(dir)) continue;
    if (await isCleanWorktree(dir)) {
      clean.push(id);
    }
  }
  return clean;
}

function listProjectDepsTemplateDirs(workspacesRoot: string): string[] {
  let entries: string[] = [];
  try {
    entries = readdirSync(workspacesRoot);
  } catch {
    return [];
  }
  const dirs: string[] = [];
  for (const name of entries) {
    if (name.startsWith('.')) continue;
    const candidate = projectDepsTemplateDir(workspacesRoot, name);
    try {
      if (existsSync(candidate) && lstatSync(candidate).isDirectory()) {
        dirs.push(candidate);
      }
    } catch (err) {
      if ((err as NodeJS.ErrnoException)?.code !== 'ENOENT') {
        console.warn('[disk-cleanup] failed to inspect deps template dir', {
          candidate,
          err: err instanceof Error ? err.message : String(err),
        });
      }
    }
  }
  return dirs;
}

function listCacheTargets(paths: StatePaths): {
  readonly removeDirs: string[];
  readonly emptyDirs: string[];
} {
  const removeDirs = listProjectDepsTemplateDirs(paths.workspacesDir);
  const emptyDirs = [paths.teamSkillsCacheDir, paths.stepAttachmentsDir].filter((dir) => {
    try {
      return existsSync(dir) && lstatSync(dir).isDirectory();
    } catch {
      return false;
    }
  });
  return { removeDirs, emptyDirs };
}

function listLogTargets(paths: StatePaths): {
  readonly truncateFiles: string[];
  readonly removeFiles: string[];
} {
  const truncateFiles: string[] = [];
  const removeFiles: string[] = [];
  const logDir = dirname(paths.daemonLog);
  const structuredPath = join(logDir, STRUCTURED_ERROR_LOG_FILENAME);

  for (const file of [paths.daemonLog, structuredPath]) {
    try {
      if (existsSync(file) && lstatSync(file).isFile()) truncateFiles.push(file);
    } catch (err) {
      if ((err as NodeJS.ErrnoException)?.code !== 'ENOENT') {
        console.warn('[disk-cleanup] failed to inspect log file', {
          file,
          err: err instanceof Error ? err.message : String(err),
        });
      }
    }
  }

  try {
    for (const name of readdirSync(logDir)) {
      if (!name.startsWith('daemon.log.')) continue;
      const full = join(logDir, name);
      try {
        if (lstatSync(full).isFile()) removeFiles.push(full);
      } catch (err) {
        if ((err as NodeJS.ErrnoException)?.code !== 'ENOENT') {
          console.warn('[disk-cleanup] failed to inspect rotated log', {
            full,
            err: err instanceof Error ? err.message : String(err),
          });
        }
      }
    }
  } catch (err) {
    if ((err as NodeJS.ErrnoException)?.code !== 'ENOENT') {
      console.warn('[disk-cleanup] failed to list log directory', {
        logDir,
        err: err instanceof Error ? err.message : String(err),
      });
    }
  }

  return { truncateFiles, removeFiles };
}

async function measureDirsBytes(
  dirs: readonly string[],
  opts: {
    readonly signal?: AbortSignal;
    readonly sizeCache?: WorktreeSizeCache;
    readonly now?: number;
  } = {},
): Promise<number> {
  let total = 0;
  for (const dir of dirs) {
    if (opts.signal?.aborted) break;
    if (!existsSync(dir)) continue;
    const measured =
      opts.sizeCache !== undefined
        ? await opts.sizeCache.getOrMeasure(dir, {
            ...(opts.now !== undefined ? { now: opts.now } : {}),
            ...(opts.signal !== undefined ? { signal: opts.signal } : {}),
          })
        : await measureDirectoryBytesLowPriority(dir, opts.signal);
    if (measured !== null) total += measured;
  }
  return total;
}

function measureFilesBytes(files: readonly string[]): number {
  let total = 0;
  for (const file of files) {
    try {
      if (existsSync(file)) total += statSync(file).size;
    } catch (err) {
      if ((err as NodeJS.ErrnoException)?.code !== 'ENOENT') {
        console.warn('[disk-cleanup] failed to stat file', {
          file,
          err: err instanceof Error ? err.message : String(err),
        });
      }
    }
  }
  return total;
}

export async function measureDiskCleanupGroups(input: {
  readonly paths: StatePaths;
  readonly reclaimableConversationIds: readonly string[];
  readonly activeSessionIds: ReadonlySet<string>;
  readonly sizeCache?: WorktreeSizeCache;
  readonly now?: number;
  readonly signal?: AbortSignal;
}): Promise<MachineCleanupGroup[]> {
  const cleanWorktreeIds = await findCleanEndedWorktreeIds({
    workspacesRoot: input.paths.workspacesDir,
    reclaimableConversationIds: input.reclaimableConversationIds,
    activeSessionIds: input.activeSessionIds,
    ...(input.signal !== undefined ? { signal: input.signal } : {}),
  });
  const worktreeDirs = cleanWorktreeIds.map((id) => join(input.paths.workspacesDir, id));
  const measureOpts = {
    ...(input.signal !== undefined ? { signal: input.signal } : {}),
    ...(input.sizeCache !== undefined ? { sizeCache: input.sizeCache } : {}),
    ...(input.now !== undefined ? { now: input.now } : {}),
  };
  const worktreeBytes = await measureDirsBytes(worktreeDirs, measureOpts);

  const caches = listCacheTargets(input.paths);
  const cacheDirs = [...caches.removeDirs, ...caches.emptyDirs];
  const cacheBytes = await measureDirsBytes(cacheDirs, measureOpts);
  input.sizeCache?.prune(new Set([...worktreeDirs, ...cacheDirs]));

  const logs = listLogTargets(input.paths);
  const logBytes = measureFilesBytes([...logs.truncateFiles, ...logs.removeFiles]);

  return [
    { id: 'worktrees', sizeMb: bytesToMb(worktreeBytes) },
    { id: 'caches', sizeMb: bytesToMb(cacheBytes) },
    { id: 'logs', sizeMb: bytesToMb(logBytes) },
  ];
}

export async function runDiskCleanup(input: {
  readonly paths: StatePaths;
  readonly workspaces: Pick<WorkspaceManager, 'reclaimFinished'>;
  readonly groups: readonly MachineCleanupGroupId[];
  readonly reclaimableConversationIds: readonly string[];
  readonly activeSessionIds: ReadonlySet<string>;
  readonly onWorktreeRemoved?: (conversationId: string) => void;
  readonly signal?: AbortSignal;
}): Promise<{ readonly freedMb: number; readonly removedWorktreeIds: string[] }> {
  const wanted = new Set(input.groups);

  const cleanWorktreeIds = wanted.has('worktrees')
    ? await findCleanEndedWorktreeIds({
        workspacesRoot: input.paths.workspacesDir,
        reclaimableConversationIds: input.reclaimableConversationIds,
        activeSessionIds: input.activeSessionIds,
        ...(input.signal !== undefined ? { signal: input.signal } : {}),
      })
    : [];
  const worktreeDirs = cleanWorktreeIds.map((id) => join(input.paths.workspacesDir, id));
  const caches = wanted.has('caches')
    ? listCacheTargets(input.paths)
    : { removeDirs: [] as string[], emptyDirs: [] as string[] };
  const logs = wanted.has('logs')
    ? listLogTargets(input.paths)
    : { truncateFiles: [] as string[], removeFiles: [] as string[] };

  const beforeBytes =
    (wanted.has('worktrees')
      ? await measureDirsBytes(
          worktreeDirs,
          input.signal !== undefined ? { signal: input.signal } : {},
        )
      : 0) +
    (wanted.has('caches')
      ? await measureDirsBytes(
          [...caches.removeDirs, ...caches.emptyDirs],
          input.signal !== undefined ? { signal: input.signal } : {},
        )
      : 0) +
    (wanted.has('logs') ? measureFilesBytes([...logs.truncateFiles, ...logs.removeFiles]) : 0);

  let removedWorktreeIds: string[] = [];
  if (wanted.has('worktrees') && cleanWorktreeIds.length > 0) {
    removedWorktreeIds = await input.workspaces.reclaimFinished({
      workspacesRoot: input.paths.workspacesDir,
      conversationIds: cleanWorktreeIds,
      activeConversationIds: [...input.activeSessionIds],
      unpushedGraceTtlMs: Number.POSITIVE_INFINITY,
      dirtyGraceTtlMs: Number.POSITIVE_INFINITY,
    });
    for (const id of removedWorktreeIds) {
      input.onWorktreeRemoved?.(id);
    }
  }

  if (wanted.has('caches')) {
    for (const dir of caches.removeDirs) {
      rmSync(dir, { recursive: true, force: true });
    }
    for (const dir of caches.emptyDirs) {
      try {
        for (const entry of readdirSync(dir)) {
          rmSync(join(dir, entry), { recursive: true, force: true });
        }
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== 'ENOENT') {
          const detail = error instanceof Error ? error.message : String(error);
          console.warn(`[disk-cleanup] failed to empty cache directory ${dir}: ${detail}`);
        }
      }
    }
  }

  if (wanted.has('logs')) {
    for (const file of logs.truncateFiles) {
      try {
        truncateSync(file, 0);
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== 'ENOENT') {
          const detail = error instanceof Error ? error.message : String(error);
          console.warn(`[disk-cleanup] failed to truncate log file ${file}: ${detail}`);
        }
      }
    }
    for (const file of logs.removeFiles) {
      rmSync(file, { force: true });
    }
  }

  const afterBytes =
    (wanted.has('worktrees')
      ? await measureDirsBytes(
          worktreeDirs,
          input.signal !== undefined ? { signal: input.signal } : {},
        )
      : 0) +
    (wanted.has('caches')
      ? await measureDirsBytes(
          [...caches.removeDirs, ...caches.emptyDirs],
          input.signal !== undefined ? { signal: input.signal } : {},
        )
      : 0) +
    (wanted.has('logs') ? measureFilesBytes([...logs.truncateFiles, ...logs.removeFiles]) : 0);

  return {
    freedMb: bytesToMb(Math.max(0, beforeBytes - afterBytes)),
    removedWorktreeIds,
  };
}
