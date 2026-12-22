import {
  chmodSync,
  closeSync,
  existsSync,
  lstatSync,
  mkdirSync,
  openSync,
  readFileSync,
  renameSync,
  rmSync,
  unlinkSync,
  writeFileSync,
} from 'node:fs';
import { dirname, join } from 'node:path';
import { and, asc, eq, gt } from 'drizzle-orm';
import type { Db } from '../../db/client.js';
import { session } from '../../db/schema.js';
import type {
  AutoDreamConsolidationRunner,
  AutoDreamModelHint,
  AutoDreamPhaseTrace,
  AutoDreamZombieReminder,
} from './memory-autodream-semantic.js';
import { listMemoryScopes, type MemoryScope } from './memory-file-layout.js';
import { MEMORY_INDEX_MAX_BYTES, MEMORY_INDEX_MAX_LINES } from './memory-files.js';

export const AUTODREAM_MIN_INTERVAL_MS = 24 * 60 * 60 * 1000;
export const AUTODREAM_MIN_NEW_SESSIONS = 5;
export const AUTODREAM_MAX_INDEX_LINES = MEMORY_INDEX_MAX_LINES;
export const AUTODREAM_MAX_INDEX_BYTES = MEMORY_INDEX_MAX_BYTES;
export const AUTODREAM_BACKGROUND_TICK_MS = 10 * 60 * 1000;

const AUTODREAM_STATE_FILE = '.autodream-state.json';
const AUTODREAM_LOCK_FILE = '.autodream.lock';
const AUTODREAM_LOCK_STALE_MS = 60_000;

export interface AutoDreamState {
  version: 1;
  lastConsolidatedAt: number;
  lastSessionCreatedAt: number;
  totalRuns: number;
}

export type AutoDreamSkippedReason =
  | 'locked'
  | 'insufficient_sessions'
  | 'interval_not_elapsed'
  | 'no_memory_files';

export interface AutoDreamResult {
  scope: MemoryScope;
  consolidated: boolean;
  skippedReason?: AutoDreamSkippedReason;
  newSessionCount: number;
  duplicatesMerged: number;
  contradictionsPruned: number;
  stalePruned: number;
  indexTrimmedLines: number;
  filesTouched: string[];
  conflictsSkipped: number;
}

export interface AutoDreamAsyncResult extends AutoDreamResult {
  readonly mode: 'semantic' | 'deterministic-fallback' | 'deterministic';
  readonly modelUsed?: string;
  readonly fallbackUsed: boolean;
  readonly fallbackReason?: string;
  readonly datesNormalized: number;
  readonly deadRefsPruned: number;
  readonly zombieReminders: AutoDreamZombieReminder[];
  readonly oversizedTopicsSplit: string[];
  readonly snapshotId: string | null;
  readonly phases: AutoDreamPhaseTrace[];
}

export interface AutoDreamAsyncOptions {
  readonly scope: MemoryScope;
  readonly now?: number;
  readonly minIntervalMs?: number;
  readonly minNewSessions?: number;
  readonly maxIndexLines?: number;
  readonly maxIndexBytes?: number;
  readonly maxTopicBytes?: number;
  readonly model?: AutoDreamModelHint;
  readonly workspaceRoot?: string;
  readonly fileExists?: (refPath: string) => boolean;
  readonly symbolExists?: (refPath: string, symbol: string) => boolean;
  readonly flagExists?: (flag: string) => boolean;
  readonly consolidationRunner?: AutoDreamConsolidationRunner;
}

export interface AutoDreamResolvedRunner {
  readonly model?: AutoDreamModelHint;
  readonly consolidationRunner?: AutoDreamConsolidationRunner;
}

export function readAutoDreamState(scopeRoot: string): AutoDreamState {
  const path = join(scopeRoot, AUTODREAM_STATE_FILE);
  if (!existsSync(path)) {
    return { version: 1, lastConsolidatedAt: 0, lastSessionCreatedAt: 0, totalRuns: 0 };
  }
  try {
    const parsed = JSON.parse(readFileSync(path, 'utf8')) as Partial<AutoDreamState>;
    if (parsed.version !== 1) {
      return { version: 1, lastConsolidatedAt: 0, lastSessionCreatedAt: 0, totalRuns: 0 };
    }
    return {
      version: 1,
      lastConsolidatedAt:
        typeof parsed.lastConsolidatedAt === 'number' && Number.isFinite(parsed.lastConsolidatedAt)
          ? parsed.lastConsolidatedAt
          : 0,
      lastSessionCreatedAt:
        typeof parsed.lastSessionCreatedAt === 'number' &&
        Number.isFinite(parsed.lastSessionCreatedAt)
          ? parsed.lastSessionCreatedAt
          : 0,
      totalRuns:
        typeof parsed.totalRuns === 'number' && Number.isFinite(parsed.totalRuns)
          ? parsed.totalRuns
          : 0,
    };
  } catch {
    return { version: 1, lastConsolidatedAt: 0, lastSessionCreatedAt: 0, totalRuns: 0 };
  }
}

export function writeAutoDreamState(scopeRoot: string, state: AutoDreamState): void {
  mkdirSync(scopeRoot, { recursive: true, mode: 0o700 });
  const target = join(scopeRoot, AUTODREAM_STATE_FILE);
  const temp = join(
    dirname(target),
    `.autodream-state.tmp-${process.pid}-${Math.random().toString(16).slice(2)}`,
  );
  try {
    writeFileSync(temp, `${JSON.stringify(state, null, 2)}\n`, { encoding: 'utf8', mode: 0o600 });
    renameSync(temp, target);
    chmodSync(target, 0o600);
  } finally {
    if (existsSync(temp)) rmSync(temp, { force: true });
  }
}

export function tryWithAutoDreamLock<T>(
  scopeRoot: string,
  fn: () => T,
): { acquired: true; value: T } | { acquired: false } {
  mkdirSync(scopeRoot, { recursive: true, mode: 0o700 });
  const lockPath = join(scopeRoot, AUTODREAM_LOCK_FILE);
  let fd: number | null = null;
  try {
    fd = openSync(lockPath, 'wx', 0o600);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error;
    try {
      const st = lstatSync(lockPath);
      if (Date.now() - st.mtimeMs > AUTODREAM_LOCK_STALE_MS) {
        unlinkSync(lockPath);
        fd = openSync(lockPath, 'wx', 0o600);
      } else {
        return { acquired: false };
      }
    } catch {
      return { acquired: false };
    }
  }
  try {
    return { acquired: true, value: fn() };
  } finally {
    try {
      closeSync(fd);
    } finally {
      try {
        unlinkSync(lockPath);
      } catch {
        void 0;
      }
    }
  }
}

export function queryNewSessions(
  db: Db,
  scope: MemoryScope,
  afterCreatedAt: number,
): { count: number; earliestAt: number | null; latestAt: number | null } {
  const conditions = [eq(session.teamId, scope.teamId), gt(session.createdAt, afterCreatedAt)];
  if (scope.projectId !== undefined && scope.projectId !== null) {
    conditions.push(eq(session.projectId, scope.projectId));
  }
  const rows = db
    .select({ createdAt: session.createdAt })
    .from(session)
    .where(and(...conditions))
    .orderBy(asc(session.createdAt))
    .all();
  if (rows.length === 0) return { count: 0, earliestAt: null, latestAt: null };
  return {
    count: rows.length,
    earliestAt: rows[0]?.createdAt ?? null,
    latestAt: rows[rows.length - 1]?.createdAt ?? null,
  };
}

export function resolveTeamMemoryScopes(dataDir: string, teamId: string): MemoryScope[] {
  const scopes = listMemoryScopes(dataDir, teamId);
  const normalizedScopes: MemoryScope[] = scopes.map((entry) => ({
    teamId: entry.teamId,
    projectId: entry.projectId ?? null,
    ...(entry.agentId !== undefined && entry.agentId !== null ? { agentId: entry.agentId } : {}),
  }));
  const hasTeamScope = normalizedScopes.some(
    (entry) =>
      entry.teamId === teamId &&
      (entry.projectId ?? null) === null &&
      (entry.agentId ?? null) === null,
  );
  return hasTeamScope ? normalizedScopes : [{ teamId, projectId: null }, ...normalizedScopes];
}

export async function tryWithAutoDreamLockAsync<T>(
  scopeRoot: string,
  fn: () => Promise<T>,
): Promise<{ acquired: true; value: T } | { acquired: false }> {
  mkdirSync(scopeRoot, { recursive: true, mode: 0o700 });
  const lockPath = join(scopeRoot, AUTODREAM_LOCK_FILE);
  let fd: number | null = null;
  try {
    fd = openSync(lockPath, 'wx', 0o600);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error;
    try {
      const st = lstatSync(lockPath);
      if (Date.now() - st.mtimeMs > AUTODREAM_LOCK_STALE_MS) {
        unlinkSync(lockPath);
        fd = openSync(lockPath, 'wx', 0o600);
      } else {
        return { acquired: false };
      }
    } catch {
      return { acquired: false };
    }
  }
  try {
    return { acquired: true, value: await fn() };
  } finally {
    try {
      closeSync(fd);
    } finally {
      try {
        unlinkSync(lockPath);
      } catch {
        void 0;
      }
    }
  }
}

export function queryNewSessionsDetailed(
  db: Db,
  scope: MemoryScope,
  afterCreatedAt: number,
): { count: number; earliestAt: number | null; latestAt: number | null; recentIds: string[] } {
  const conditions = [eq(session.teamId, scope.teamId), gt(session.createdAt, afterCreatedAt)];
  if (scope.projectId !== undefined && scope.projectId !== null) {
    conditions.push(eq(session.projectId, scope.projectId));
  }
  const rows = db
    .select({ id: session.id, createdAt: session.createdAt })
    .from(session)
    .where(and(...conditions))
    .orderBy(asc(session.createdAt))
    .all();
  if (rows.length === 0) return { count: 0, earliestAt: null, latestAt: null, recentIds: [] };
  return {
    count: rows.length,
    earliestAt: rows[0]?.createdAt ?? null,
    latestAt: rows[rows.length - 1]?.createdAt ?? null,
    recentIds: rows.slice(-20).map((r) => r.id),
  };
}
