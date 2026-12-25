import { execFile } from 'node:child_process';
import {
  cpSync,
  existsSync,
  renameSync as fsRenameSync,
  mkdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { dirname, join } from 'node:path';
import { promisify } from 'node:util';

const execFileAsync = promisify(execFile);

export const DEFAULT_PROBATION_MS = 15_000;
export const DEFAULT_MAX_STARTUP_ATTEMPTS = 1;
const STATE_FILENAME = 'update-rollback-state.json';
const CURRENT_SLOT_DIR = 'current';
const PREVIOUS_SLOT_DIR = 'previous';
const STAGING_SLOT_DIR = 'staging';
const FAILED_SLOT_DIR = 'failed';
const LOCK_ERROR_CODES = new Set(['EBUSY', 'EPERM', 'EACCES']);

export interface PendingStartupMarker {
  fromVersion: string | null;
  toVersion: string;
  startedAt: number;
  attempts: number;
  maxAttempts: number;
  deferredSwap: boolean;
}

export interface BlockedVersionRecord {
  version: string;
  reason: string;
  failedAt: number;
  attempts: number;
  rolledBackTo: string | null;
}

export interface AppUpdateRollbackState {
  schemaVersion: 1;
  activeVersion: string | null;
  previousVersion: string | null;
  channel: string;
  pending: PendingStartupMarker | null;
  healthyVersion: string | null;
  healthyAt: number | null;
  blockedVersions: Record<string, BlockedVersionRecord>;
  lastDiagnostic: string | null;
}

export interface MacosSignatureCheckResult {
  ok: boolean;
  detail?: string;
}

export interface MacosBundleHooks {
  clearQuarantine?: (bundlePath: string) => Promise<void>;
  verifyCodeSignature?: (bundlePath: string) => Promise<MacosSignatureCheckResult>;
}

export interface SwapFsOps {
  renameSync?: (oldPath: string, newPath: string) => void;
}

export interface StageAndSwapOptions {
  rootDir: string;
  fromVersion: string | null;
  toVersion: string;
  stagedSourceDir: string;
  channel?: string;
  maxAttempts?: number;
  platform?: NodeJS.Platform;
  macosHooks?: MacosBundleHooks;
  fsOps?: SwapFsOps;
  now?: () => number;
}

export type StageAndSwapResult =
  | { status: 'swapped'; state: AppUpdateRollbackState }
  | { status: 'deferred'; state: AppUpdateRollbackState; reason: string }
  | { status: 'aborted-signature'; state: AppUpdateRollbackState; detail: string };

export type ReconcileBootResult =
  | { action: 'noop'; activeVersion: string | null; state: AppUpdateRollbackState }
  | {
      action: 'probation';
      pending: PendingStartupMarker;
      probationMs: number;
      state: AppUpdateRollbackState;
    }
  | {
      action: 'rolled-back';
      fromVersion: string;
      toVersion: string;
      blockedVersion: string;
      state: AppUpdateRollbackState;
    }
  | {
      action: 'rollback-skipped-no-previous-slot';
      failedVersion: string;
      diagnostic: string;
      state: AppUpdateRollbackState;
    };

export interface ConfirmHealthyOptions {
  rootDir: string;
  windowRendered: boolean;
  elapsedMs: number;
  probationMs?: number;
  now?: () => number;
}

export interface ConfirmHealthyResult {
  promoted: boolean;
  version: string | null;
  state: AppUpdateRollbackState;
}

export interface StartupProbationGuardOptions {
  rootDir: string;
  probationMs?: number;
  now?: () => number;
  schedule?: (fn: () => void, delayMs: number) => unknown;
  unschedule?: (handle: unknown) => void;
  onPromoted?: (version: string) => void;
}

export interface StartupProbationGuard {
  markWindowRendered: () => void;
  cancel: () => void;
  isPromoted: () => boolean;
}

function defaultState(channel = 'preview'): AppUpdateRollbackState {
  return {
    schemaVersion: 1,
    activeVersion: null,
    previousVersion: null,
    channel,
    pending: null,
    healthyVersion: null,
    healthyAt: null,
    blockedVersions: {},
    lastDiagnostic: null,
  };
}

function statePath(rootDir: string): string {
  return join(rootDir, STATE_FILENAME);
}

function writeJsonAtomic(filePath: string, payload: unknown): void {
  mkdirSync(dirname(filePath), { recursive: true });
  const tmpPath = `${filePath}.${process.pid}.${Date.now()}.tmp`;
  writeFileSync(tmpPath, `${JSON.stringify(payload, null, 2)}\n`, 'utf8');
  fsRenameSync(tmpPath, filePath);
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function parsePendingMarker(raw: unknown): PendingStartupMarker | null {
  if (!isRecord(raw)) return null;
  if (typeof raw.toVersion !== 'string' || !raw.toVersion) return null;
  if (typeof raw.startedAt !== 'number' || typeof raw.attempts !== 'number') return null;
  return {
    fromVersion: typeof raw.fromVersion === 'string' ? raw.fromVersion : null,
    toVersion: raw.toVersion,
    startedAt: raw.startedAt,
    attempts: raw.attempts,
    maxAttempts:
      typeof raw.maxAttempts === 'number' && raw.maxAttempts >= 1
        ? raw.maxAttempts
        : DEFAULT_MAX_STARTUP_ATTEMPTS,
    deferredSwap: raw.deferredSwap === true,
  };
}

function parseBlockedVersions(raw: unknown): Record<string, BlockedVersionRecord> {
  if (!isRecord(raw)) return {};
  const result: Record<string, BlockedVersionRecord> = {};
  for (const [key, entry] of Object.entries(raw)) {
    if (!isRecord(entry) || typeof entry.version !== 'string') continue;
    result[key] = {
      version: entry.version,
      reason: typeof entry.reason === 'string' ? entry.reason : 'crash-before-confirmation',
      failedAt: typeof entry.failedAt === 'number' ? entry.failedAt : 0,
      attempts: typeof entry.attempts === 'number' ? entry.attempts : 1,
      rolledBackTo: typeof entry.rolledBackTo === 'string' ? entry.rolledBackTo : null,
    };
  }
  return result;
}

export function readAppUpdateRollbackState(rootDir: string): AppUpdateRollbackState {
  const file = statePath(rootDir);
  if (!existsSync(file)) return defaultState();
  try {
    const parsed: unknown = JSON.parse(readFileSync(file, 'utf8'));
    if (!isRecord(parsed)) return defaultState();
    return {
      schemaVersion: 1,
      activeVersion: typeof parsed.activeVersion === 'string' ? parsed.activeVersion : null,
      previousVersion: typeof parsed.previousVersion === 'string' ? parsed.previousVersion : null,
      channel: typeof parsed.channel === 'string' && parsed.channel ? parsed.channel : 'preview',
      pending: parsePendingMarker(parsed.pending),
      healthyVersion: typeof parsed.healthyVersion === 'string' ? parsed.healthyVersion : null,
      healthyAt: typeof parsed.healthyAt === 'number' ? parsed.healthyAt : null,
      blockedVersions: parseBlockedVersions(parsed.blockedVersions),
      lastDiagnostic: typeof parsed.lastDiagnostic === 'string' ? parsed.lastDiagnostic : null,
    };
  } catch {
    return defaultState();
  }
}

export function writeAppUpdateRollbackState(
  rootDir: string,
  state: AppUpdateRollbackState,
): AppUpdateRollbackState {
  writeJsonAtomic(statePath(rootDir), state);
  return state;
}

function isLockError(err: unknown): boolean {
  if (!(err instanceof Error)) return false;
  const code = (err as NodeJS.ErrnoException).code;
  return typeof code === 'string' && LOCK_ERROR_CODES.has(code);
}

async function defaultClearMacosQuarantine(bundlePath: string): Promise<void> {
  try {
    await execFileAsync('xattr', ['-dr', 'com.apple.quarantine', bundlePath]);
  } catch (err) {
    console.warn('[app-update-rollback] failed to clear macOS quarantine attribute', {
      bundlePath,
      err: err instanceof Error ? err.message : String(err),
    });
  }
}

async function defaultVerifyMacosSignature(bundlePath: string): Promise<MacosSignatureCheckResult> {
  try {
    await execFileAsync('codesign', ['--verify', '--deep', '--strict', bundlePath]);
    return { ok: true };
  } catch (err) {
    return {
      ok: false,
      detail: err instanceof Error ? err.message : String(err),
    };
  }
}

function performAtomicSlotSwap(
  rootDir: string,
  stagedDir: string,
  renameFn: (oldPath: string, newPath: string) => void,
): void {
  const currentDir = join(rootDir, CURRENT_SLOT_DIR);
  const previousDir = join(rootDir, PREVIOUS_SLOT_DIR);
  const hasCurrent = existsSync(currentDir);

  if (hasCurrent) {
    rmSync(previousDir, { recursive: true, force: true });
    renameFn(currentDir, previousDir);
  }

  try {
    renameFn(stagedDir, currentDir);
  } catch (err) {
    if (hasCurrent && !existsSync(currentDir) && existsSync(previousDir)) {
      try {
        fsRenameSync(previousDir, currentDir);
      } catch (rollbackErr) {
        console.warn('[app-update-rollback] failed to restore previous app directory', {
          previousDir,
          currentDir,
          err: rollbackErr instanceof Error ? rollbackErr.message : String(rollbackErr),
        });
      }
    }
    throw err;
  }
}

export async function stageAndSwapAppUpdate(
  opts: StageAndSwapOptions,
): Promise<StageAndSwapResult> {
  const now = opts.now ?? Date.now;
  const platform = opts.platform ?? process.platform;
  const renameFn = opts.fsOps?.renameSync ?? fsRenameSync;
  const state = readAppUpdateRollbackState(opts.rootDir);
  const channel = opts.channel ?? state.channel;
  const stagingDir = join(opts.rootDir, STAGING_SLOT_DIR);

  rmSync(stagingDir, { recursive: true, force: true });
  mkdirSync(opts.rootDir, { recursive: true });
  cpSync(opts.stagedSourceDir, stagingDir, { recursive: true, preserveTimestamps: true });

  if (platform === 'darwin') {
    const clearQuarantine = opts.macosHooks?.clearQuarantine ?? defaultClearMacosQuarantine;
    const verifyCodeSignature = opts.macosHooks?.verifyCodeSignature ?? defaultVerifyMacosSignature;
    await clearQuarantine(stagingDir);
    const sig = await verifyCodeSignature(stagingDir);
    if (!sig.ok) {
      rmSync(stagingDir, { recursive: true, force: true });
      const detail = sig.detail ?? 'macOS code signature verification failed';
      const nextState = writeAppUpdateRollbackState(opts.rootDir, {
        ...state,
        channel,
        lastDiagnostic: detail,
      });
      return { status: 'aborted-signature', state: nextState, detail };
    }
  }

  const marker: PendingStartupMarker = {
    fromVersion: opts.fromVersion,
    toVersion: opts.toVersion,
    startedAt: now(),
    attempts: 0,
    maxAttempts: opts.maxAttempts ?? DEFAULT_MAX_STARTUP_ATTEMPTS,
    deferredSwap: false,
  };

  try {
    performAtomicSlotSwap(opts.rootDir, stagingDir, renameFn);
  } catch (err) {
    if (platform === 'win32' && isLockError(err)) {
      const deferredMarker: PendingStartupMarker = { ...marker, deferredSwap: true };
      const reason = err instanceof Error ? err.message : String(err);
      const nextState = writeAppUpdateRollbackState(opts.rootDir, {
        ...state,
        channel,
        previousVersion: opts.fromVersion,
        pending: deferredMarker,
        lastDiagnostic: `Deferred Windows swap due to file lock: ${reason}`,
      });
      return { status: 'deferred', state: nextState, reason };
    }
    rmSync(stagingDir, { recursive: true, force: true });
    throw err;
  }

  const nextState = writeAppUpdateRollbackState(opts.rootDir, {
    ...state,
    channel,
    activeVersion: opts.toVersion,
    previousVersion: opts.fromVersion,
    pending: marker,
    lastDiagnostic: null,
  });
  return { status: 'swapped', state: nextState };
}

export async function reconcileAppUpdateOnBoot(opts: {
  rootDir: string;
  probationMs?: number;
  now?: () => number;
  fsOps?: SwapFsOps;
}): Promise<ReconcileBootResult> {
  const now = opts.now ?? Date.now;
  const probationMs = opts.probationMs ?? DEFAULT_PROBATION_MS;
  const renameFn = opts.fsOps?.renameSync ?? fsRenameSync;
  const state = readAppUpdateRollbackState(opts.rootDir);
  const currentDir = join(opts.rootDir, CURRENT_SLOT_DIR);
  const previousDir = join(opts.rootDir, PREVIOUS_SLOT_DIR);
  const stagingDir = join(opts.rootDir, STAGING_SLOT_DIR);
  const failedDir = join(opts.rootDir, FAILED_SLOT_DIR);

  if (!state.pending) {
    if (!existsSync(currentDir) && existsSync(previousDir)) {
      renameFn(previousDir, currentDir);
    }
    return { action: 'noop', activeVersion: state.activeVersion, state };
  }

  let pending = state.pending;
  if (pending.deferredSwap) {
    if (existsSync(stagingDir)) {
      performAtomicSlotSwap(opts.rootDir, stagingDir, renameFn);
    }
    pending = { ...pending, deferredSwap: false };
  }

  if (pending.attempts < pending.maxAttempts) {
    const nextPending: PendingStartupMarker = {
      ...pending,
      attempts: pending.attempts + 1,
    };
    const nextState = writeAppUpdateRollbackState(opts.rootDir, {
      ...state,
      activeVersion: nextPending.toVersion,
      pending: nextPending,
    });
    return { action: 'probation', pending: nextPending, probationMs, state: nextState };
  }

  const failedVersion = pending.toVersion;
  const hasPreviousSlot = existsSync(previousDir) && pending.fromVersion !== null;

  if (!hasPreviousSlot || pending.fromVersion === null) {
    const diagnostic = `Rollback skipped for ${failedVersion}: no previous slot available`;
    const nextState = writeAppUpdateRollbackState(opts.rootDir, {
      ...state,
      pending: null,
      blockedVersions: {
        ...state.blockedVersions,
        [failedVersion]: {
          version: failedVersion,
          reason: 'crash-before-confirmation',
          failedAt: now(),
          attempts: pending.attempts,
          rolledBackTo: null,
        },
      },
      lastDiagnostic: diagnostic,
    });
    return {
      action: 'rollback-skipped-no-previous-slot',
      failedVersion,
      diagnostic,
      state: nextState,
    };
  }

  const rollbackTarget = pending.fromVersion;
  if (existsSync(currentDir)) {
    rmSync(failedDir, { recursive: true, force: true });
    renameFn(currentDir, failedDir);
  }
  renameFn(previousDir, currentDir);

  const nextState = writeAppUpdateRollbackState(opts.rootDir, {
    ...state,
    activeVersion: rollbackTarget,
    previousVersion: null,
    pending: null,
    blockedVersions: {
      ...state.blockedVersions,
      [failedVersion]: {
        version: failedVersion,
        reason: 'crash-before-confirmation',
        failedAt: now(),
        attempts: pending.attempts,
        rolledBackTo: rollbackTarget,
      },
    },
    lastDiagnostic: `Rolled back ${failedVersion} to ${rollbackTarget} after crash before confirmation`,
  });
  return {
    action: 'rolled-back',
    fromVersion: failedVersion,
    toVersion: rollbackTarget,
    blockedVersion: failedVersion,
    state: nextState,
  };
}

export function confirmAppUpdateHealthy(opts: ConfirmHealthyOptions): ConfirmHealthyResult {
  const now = opts.now ?? Date.now;
  const probationMs = opts.probationMs ?? DEFAULT_PROBATION_MS;
  const state = readAppUpdateRollbackState(opts.rootDir);
  if (!state.pending) {
    return { promoted: false, version: state.healthyVersion, state };
  }
  if (!opts.windowRendered || opts.elapsedMs < probationMs) {
    return { promoted: false, version: null, state };
  }
  const promotedVersion = state.pending.toVersion;
  const nextState = writeAppUpdateRollbackState(opts.rootDir, {
    ...state,
    activeVersion: promotedVersion,
    pending: null,
    healthyVersion: promotedVersion,
    healthyAt: now(),
    lastDiagnostic: null,
  });
  return { promoted: true, version: promotedVersion, state: nextState };
}

export function isVersionBlocked(state: AppUpdateRollbackState, version: string): boolean {
  return Object.hasOwn(state.blockedVersions, version);
}

export function shouldSkipUpdateVersion(
  state: AppUpdateRollbackState,
  candidateVersion: string,
): boolean {
  return isVersionBlocked(state, candidateVersion);
}

export function clearBlockedVersionsOnChannelSwitch(
  rootDir: string,
  nextChannel: string,
): AppUpdateRollbackState {
  const state = readAppUpdateRollbackState(rootDir);
  return writeAppUpdateRollbackState(rootDir, {
    ...state,
    channel: nextChannel,
    blockedVersions: {},
    lastDiagnostic: null,
  });
}

export function clearBlockedVersionForManualInstall(
  rootDir: string,
  version: string,
): AppUpdateRollbackState {
  const state = readAppUpdateRollbackState(rootDir);
  if (!isVersionBlocked(state, version)) return state;
  const nextBlocked = { ...state.blockedVersions };
  delete nextBlocked[version];
  return writeAppUpdateRollbackState(rootDir, {
    ...state,
    blockedVersions: nextBlocked,
  });
}

export function createStartupProbationGuard(
  opts: StartupProbationGuardOptions,
): StartupProbationGuard {
  const probationMs = opts.probationMs ?? DEFAULT_PROBATION_MS;
  const now = opts.now ?? Date.now;
  const schedule = opts.schedule ?? ((fn: () => void, ms: number) => setTimeout(fn, ms));
  const unschedule =
    opts.unschedule ?? ((handle: unknown) => clearTimeout(handle as ReturnType<typeof setTimeout>));

  let timerHandle: unknown = null;
  let promoted = false;
  let cancelled = false;

  const markWindowRendered = () => {
    if (cancelled || promoted || timerHandle !== null) return;
    timerHandle = schedule(() => {
      timerHandle = null;
      if (cancelled || promoted) return;
      const res = confirmAppUpdateHealthy({
        rootDir: opts.rootDir,
        windowRendered: true,
        elapsedMs: probationMs,
        probationMs,
        now,
      });
      if (res.promoted && res.version) {
        promoted = true;
        opts.onPromoted?.(res.version);
      }
    }, probationMs);
  };

  const cancel = () => {
    cancelled = true;
    if (timerHandle !== null) {
      unschedule(timerHandle);
      timerHandle = null;
    }
  };

  return {
    markWindowRendered,
    cancel,
    isPromoted: () => promoted,
  };
}
