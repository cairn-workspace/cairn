import {
  existsSync,
  mkdirSync,
  readFileSync,
  renameSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs';
import { dirname, join } from 'node:path';
import { isServerVersionNewer } from '@cairn/shared';

export const SELF_UPDATE_EXIT_CODE = 75;
export const RUNNER_SELF_UPDATE_BACKOFF_MS = 30 * 60_000;
export const RUNNER_PROBATION_SUSTAINED_MS = 30_000;
export const RUNNER_PREBOOT_DEADLINE_MS = 60_000;
const RUNNER_VERSION_FAILURE_BLOCK_COUNT = 2;
const RUNNER_VERSION_FAILURE_RETRY_MS = RUNNER_SELF_UPDATE_BACKOFF_MS;

export interface SelfUpdateNotice {
  failedVersion: string;
  restoredVersion: string;
  reason: string;
  at: number;
}

export interface SelfUpdateFailureRecord {
  count: number;
  at: number;
  retryAt: number;
  reason: string;
}

export interface SelfUpdateDiskState {
  activeVersion: string | null;
  previousVersion: string | null;
  pending: string | null;
  blocked: Record<string, { at: number; reason: string }>;
  failures: Record<string, SelfUpdateFailureRecord>;
  notice: SelfUpdateNotice | null;
}

export interface SelfUpdateHealthyRecord {
  attemptId: string;
  version: string;
  status: 'booted' | 'confirmed';
  at: number;
}

export type RunnerInstallClassification =
  | { supported: true; reason: null }
  | {
      supported: false;
      reason: 'desktop-bundled' | 'homebrew' | 'docker' | 'development' | 'read-only';
    };

export function selfUpdatePaths(cairnHome: string) {
  const root = join(cairnHome, 'self-update');
  return {
    root,
    versionsDir: join(root, 'versions'),
    stateFile: join(root, 'state.json'),
    healthyFile: join(root, 'healthy.json'),
  };
}

export function emptySelfUpdateState(): SelfUpdateDiskState {
  return {
    activeVersion: null,
    previousVersion: null,
    pending: null,
    blocked: {},
    failures: {},
    notice: null,
  };
}

export function readSelfUpdateState(cairnHome: string): SelfUpdateDiskState {
  const { stateFile } = selfUpdatePaths(cairnHome);
  if (!existsSync(stateFile)) return emptySelfUpdateState();
  try {
    const raw = JSON.parse(readFileSync(stateFile, 'utf8')) as Partial<SelfUpdateDiskState>;
    const blocked: Record<string, { at: number; reason: string }> = {};
    if (raw.blocked !== null && typeof raw.blocked === 'object' && !Array.isArray(raw.blocked)) {
      for (const [k, v] of Object.entries(raw.blocked)) {
        if (
          v !== null &&
          typeof v === 'object' &&
          typeof v.at === 'number' &&
          typeof v.reason === 'string'
        ) {
          blocked[k] = { at: v.at, reason: v.reason };
        }
      }
    }
    const failures: Record<string, SelfUpdateFailureRecord> = {};
    if (raw.failures !== null && typeof raw.failures === 'object' && !Array.isArray(raw.failures)) {
      for (const [k, v] of Object.entries(raw.failures)) {
        if (
          v !== null &&
          typeof v === 'object' &&
          typeof v.count === 'number' &&
          typeof v.at === 'number' &&
          typeof v.retryAt === 'number' &&
          typeof v.reason === 'string'
        ) {
          failures[k] = { count: v.count, at: v.at, retryAt: v.retryAt, reason: v.reason };
        }
      }
    }
    const notice =
      raw.notice !== null &&
      typeof raw.notice === 'object' &&
      typeof raw.notice.failedVersion === 'string' &&
      typeof raw.notice.restoredVersion === 'string' &&
      typeof raw.notice.reason === 'string' &&
      typeof raw.notice.at === 'number'
        ? raw.notice
        : null;
    return {
      activeVersion:
        typeof raw.activeVersion === 'string' && raw.activeVersion !== ''
          ? raw.activeVersion
          : null,
      previousVersion:
        typeof raw.previousVersion === 'string' && raw.previousVersion !== ''
          ? raw.previousVersion
          : null,
      pending: typeof raw.pending === 'string' && raw.pending !== '' ? raw.pending : null,
      blocked,
      failures,
      notice,
    };
  } catch {
    return emptySelfUpdateState();
  }
}

export function writeJson0600(filePath: string, data: unknown): void {
  mkdirSync(dirname(filePath), { recursive: true, mode: 0o700 });
  const tempPath = `${filePath}.${process.pid}.${Date.now()}.tmp`;
  writeFileSync(tempPath, `${JSON.stringify(data, null, 2)}\n`, { mode: 0o600 });
  renameSync(tempPath, filePath);
}

export function writeSelfUpdateState(cairnHome: string, state: SelfUpdateDiskState): void {
  writeJson0600(selfUpdatePaths(cairnHome).stateFile, state);
}

const STATE_LOCK_STALE_MS = 10_000;
const STATE_LOCK_WAIT_MS = 3_000;

function withStateLock<T>(cairnHome: string, run: () => T): T {
  const { root } = selfUpdatePaths(cairnHome);
  const lockDir = join(root, 'state.lock');
  mkdirSync(root, { recursive: true, mode: 0o700 });
  const giveUpAt = Date.now() + STATE_LOCK_WAIT_MS;
  for (;;) {
    try {
      mkdirSync(lockDir, { mode: 0o700 });
      break;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error;
      let heldMs = 0;
      try {
        heldMs = Date.now() - statSync(lockDir).mtimeMs;
      } catch {
        continue;
      }
      if (heldMs > STATE_LOCK_STALE_MS || Date.now() > giveUpAt) {
        rmSync(lockDir, { recursive: true, force: true });
        continue;
      }
      Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 5);
    }
  }
  try {
    return run();
  } finally {
    rmSync(lockDir, { recursive: true, force: true });
  }
}

export function updateSelfUpdateState(
  cairnHome: string,
  mutate: (current: SelfUpdateDiskState) => SelfUpdateDiskState,
): SelfUpdateDiskState {
  return withStateLock(cairnHome, () => {
    const next = mutate(readSelfUpdateState(cairnHome));
    writeSelfUpdateState(cairnHome, next);
    return next;
  });
}

export function isVersionSuppressed(
  state: SelfUpdateDiskState,
  version: string,
  at: number,
): boolean {
  if (state.blocked[version] !== undefined) return true;
  const failure = state.failures[version];
  return failure !== undefined && at < failure.retryAt;
}

export function recordVersionFailure(
  state: SelfUpdateDiskState,
  failure: { version: string; restoredVersion: string; reason: string; at: number },
): SelfUpdateDiskState {
  const count = (state.failures[failure.version]?.count ?? 0) + 1;
  const blocked =
    count >= RUNNER_VERSION_FAILURE_BLOCK_COUNT
      ? { ...state.blocked, [failure.version]: { at: failure.at, reason: failure.reason } }
      : state.blocked;
  return {
    ...state,
    pending: null,
    blocked,
    failures: {
      ...state.failures,
      [failure.version]: {
        count,
        at: failure.at,
        retryAt: failure.at + RUNNER_VERSION_FAILURE_RETRY_MS,
        reason: failure.reason,
      },
    },
    notice: {
      failedVersion: failure.version,
      restoredVersion: failure.restoredVersion,
      reason: failure.reason,
      at: failure.at,
    },
  };
}

export function clearSettledFailures(
  state: SelfUpdateDiskState,
  confirmedVersion: string,
): SelfUpdateDiskState {
  const settled = (version: string) =>
    version === confirmedVersion || isServerVersionNewer(confirmedVersion, version);
  return {
    ...state,
    blocked: Object.fromEntries(Object.entries(state.blocked).filter(([v]) => !settled(v))),
    failures: Object.fromEntries(Object.entries(state.failures).filter(([v]) => !settled(v))),
  };
}

export function readHealthyRecord(cairnHome: string): SelfUpdateHealthyRecord | null {
  const { healthyFile } = selfUpdatePaths(cairnHome);
  if (!existsSync(healthyFile)) return null;
  try {
    const raw = JSON.parse(readFileSync(healthyFile, 'utf8')) as Partial<SelfUpdateHealthyRecord>;
    if (
      typeof raw.attemptId === 'string' &&
      typeof raw.version === 'string' &&
      (raw.status === 'booted' || raw.status === 'confirmed') &&
      typeof raw.at === 'number'
    ) {
      return raw as SelfUpdateHealthyRecord;
    }
    return null;
  } catch {
    return null;
  }
}

export function writeHealthyRecord(cairnHome: string, record: SelfUpdateHealthyRecord): void {
  writeJson0600(selfUpdatePaths(cairnHome).healthyFile, record);
}

export function clearHealthyRecord(cairnHome: string): void {
  const { healthyFile } = selfUpdatePaths(cairnHome);
  rmSync(healthyFile, { force: true });
}
