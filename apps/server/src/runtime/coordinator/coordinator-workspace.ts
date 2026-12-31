import { mkdirSync, readdirSync, rmSync, statSync, unlinkSync } from 'node:fs';
import { join } from 'node:path';
import { eq } from 'drizzle-orm';
import type { Db } from '../../db/client.js';
import { chiefThread } from '../../db/schema.js';
import { nowMs } from '../../lib/ids.js';

export const COORDINATOR_WORKSPACES_SUBDIR = 'workspaces';
export const COORDINATOR_WORKSPACE_FILE_TTL_MS = 7 * 24 * 60 * 60 * 1000;
export const COORDINATOR_WORKSPACE_MAX_BYTES = 256 * 1024 * 1024;
export const COORDINATOR_WORKSPACE_ARCHIVED_GRACE_MS = 24 * 60 * 60 * 1000;
export const COORDINATOR_WORKSPACE_GC_INTERVAL_MS = 60 * 60 * 1000;

const SAFE_THREAD_ID_RE = /^[A-Za-z0-9][A-Za-z0-9-_]*$/;

export function coordinatorWorkspaceRoot(streamsDir: string): string {
  return join(streamsDir, COORDINATOR_WORKSPACES_SUBDIR);
}

/**
 * Ensure a clean, no-repo scratch directory exists for a Coordinator thread.
 * Prevents the Coordinator from touching repository sources regardless of
 * which underlying Harness/ACP runtime it runs on.
 */
export function ensureCoordinatorWorkspace(streamsDir: string, threadId: string): string {
  if (!SAFE_THREAD_ID_RE.test(threadId)) {
    throw new Error(`unsafe coordinator thread id: ${threadId}`);
  }
  const root = coordinatorWorkspaceRoot(streamsDir);
  mkdirSync(root, { recursive: true, mode: 0o700 });
  const dir = join(root, threadId);
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  return dir;
}

interface WalkFile {
  readonly path: string;
  readonly bytes: number;
  readonly mtimeMs: number;
}

function collectFilesAndMeasure(dir: string, files: WalkFile[]): number {
  let total = 0;
  let entries: string[];
  try {
    entries = readdirSync(dir);
  } catch (error) {
    console.debug('cairn: recoverable operation failed', error);
    return 0;
  }
  for (const name of entries) {
    const full = join(dir, name);
    try {
      const st = statSync(full);
      if (st.isDirectory()) {
        total += collectFilesAndMeasure(full, files);
      } else if (st.isFile()) {
        total += st.size;
        files.push({ path: full, bytes: st.size, mtimeMs: st.mtimeMs });
      }
    } catch (error) {
      console.debug('cairn: recoverable operation failed', error);
    }
  }
  return total;
}

function pruneEmptySubdirs(dir: string, isRoot: boolean): boolean {
  let entries: string[];
  try {
    entries = readdirSync(dir);
  } catch (error) {
    console.debug('cairn: recoverable operation failed', error);
    return false;
  }
  let hasEntries = false;
  for (const name of entries) {
    const full = join(dir, name);
    try {
      const st = statSync(full);
      if (st.isDirectory()) {
        const emptied = pruneEmptySubdirs(full, false);
        if (!emptied) hasEntries = true;
      } else {
        hasEntries = true;
      }
    } catch (error) {
      console.debug('cairn: recoverable operation failed', error);
    }
  }
  if (!isRoot && !hasEntries) {
    try {
      rmSync(dir, { recursive: true, force: true });
      return true;
    } catch (error) {
      console.debug('cairn: recoverable operation failed', error);
    }
  }
  return false;
}

export interface SweepCoordinatorWorkspacesResult {
  readonly removedWorkspaces: number;
  readonly removedFiles: number;
  readonly reclaimedBytes: number;
}

/**
 * 3-layer GC for Coordinator isolated workspaces:
 * 1. Delete workspaces whose thread is missing or archived past `archivedGraceMs`.
 * 2. Delete scratch files older than `fileTtlMs`.
 * 3. Enforce per-workspace `maxBytesPerWorkspace` cap via oldest-mtime LRU eviction.
 * Active-turn threads are always skipped.
 */
export function sweepCoordinatorWorkspaces(
  deps: {
    readonly db: Db;
    readonly streamsDir: string;
    readonly isActiveThread?: (threadId: string) => boolean;
    readonly logger?: {
      info?: (obj: object, message: string) => void;
      warn?: (obj: object, message: string) => void;
    };
  },
  opts: {
    readonly now?: number;
    readonly fileTtlMs?: number;
    readonly maxBytesPerWorkspace?: number;
    readonly archivedGraceMs?: number;
  } = {},
): SweepCoordinatorWorkspacesResult {
  const root = coordinatorWorkspaceRoot(deps.streamsDir);
  let entries: string[];
  try {
    entries = readdirSync(root);
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    if (code !== 'ENOENT') {
      deps.logger?.warn?.({ error: String(error) }, 'coordinator workspace root unreadable');
    }
    return { removedWorkspaces: 0, removedFiles: 0, reclaimedBytes: 0 };
  }

  const now = opts.now ?? nowMs();
  const fileTtlMs = opts.fileTtlMs ?? COORDINATOR_WORKSPACE_FILE_TTL_MS;
  const maxBytes = opts.maxBytesPerWorkspace ?? COORDINATOR_WORKSPACE_MAX_BYTES;
  const archivedGraceMs = opts.archivedGraceMs ?? COORDINATOR_WORKSPACE_ARCHIVED_GRACE_MS;

  let removedWorkspaces = 0;
  let removedFiles = 0;
  let reclaimedBytes = 0;

  for (const threadId of entries) {
    if (!SAFE_THREAD_ID_RE.test(threadId)) continue;
    const dir = join(root, threadId);
    try {
      if (!statSync(dir).isDirectory()) continue;
    } catch (error) {
      console.debug('cairn: recoverable operation failed', error);
      continue;
    }

    if (deps.isActiveThread?.(threadId) === true) continue;

    const row = deps.db
      .select({ id: chiefThread.id, archivedAt: chiefThread.archivedAt })
      .from(chiefThread)
      .where(eq(chiefThread.id, threadId))
      .get();

    const files: WalkFile[] = [];
    const totalBytes = collectFilesAndMeasure(dir, files);

    const archivedExpired =
      row === undefined || (row.archivedAt !== null && now - row.archivedAt >= archivedGraceMs);
    if (archivedExpired) {
      rmSync(dir, { recursive: true, force: true });
      removedWorkspaces += 1;
      removedFiles += files.length;
      reclaimedBytes += totalBytes;
      continue;
    }

    const cutoff = now - fileTtlMs;
    const kept: WalkFile[] = [];
    let remainingBytes = totalBytes;
    for (const file of files) {
      if (file.mtimeMs < cutoff) {
        try {
          unlinkSync(file.path);
          removedFiles += 1;
          reclaimedBytes += file.bytes;
          remainingBytes -= file.bytes;
        } catch (error) {
          console.debug('cairn: recoverable operation failed', error);
        }
      } else {
        kept.push(file);
      }
    }

    if (remainingBytes > maxBytes) {
      kept.sort((a, b) => a.mtimeMs - b.mtimeMs);
      for (const file of kept) {
        if (remainingBytes <= maxBytes) break;
        try {
          unlinkSync(file.path);
          removedFiles += 1;
          reclaimedBytes += file.bytes;
          remainingBytes -= file.bytes;
        } catch (error) {
          console.debug('cairn: recoverable operation failed', error);
        }
      }
    }

    pruneEmptySubdirs(dir, true);
  }

  if (removedWorkspaces > 0 || removedFiles > 0) {
    deps.logger?.info?.(
      {
        event: 'coordinator_workspace_gc',
        removedWorkspaces,
        removedFiles,
        reclaimedBytes,
      },
      'swept coordinator workspaces',
    );
  }

  return { removedWorkspaces, removedFiles, reclaimedBytes };
}
