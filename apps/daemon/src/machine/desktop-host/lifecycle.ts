import { stripTrailingSlashes } from '@cairn/shared';
import { watchParentProcess } from '@cairn/shared/parent-watch';

export type DesktopHostLifecycleState = 'running' | 'parent_exited_draining' | 'stopped';

export interface DesktopHostHealthSnapshot {
  readonly ok: true;
  readonly pid: number;
  readonly appDataDir: string;
  readonly runtimeVersion: string;
  readonly entryPath: string;
  readonly hostState: DesktopHostLifecycleState;
  readonly parentPid: number | null;
  readonly inFlightCount: number;
  readonly localServerInFlight: number;
  readonly runnerInFlight: number;
  readonly restartPendingOnIdle: boolean;
  readonly serverRunning: boolean;
  readonly runnerRunning: boolean;
}

export interface DesktopHostAttachResult {
  readonly ok: true;
  readonly hostState: DesktopHostLifecycleState;
  readonly parentPid: number | null;
  readonly inFlightCount: number;
  readonly runtimeVersion: string;
  readonly entryPath: string;
  readonly versionMismatch: boolean;
  readonly restartPendingOnIdle: boolean;
  readonly restartRecommended: boolean;
}

export interface DesktopHostShutdownIfIdleResult {
  readonly ok: boolean;
  readonly shuttingDown: boolean;
  readonly inFlightCount: number;
  readonly restartPendingOnIdle: boolean;
}

export interface DesktopHostLifecycleEvent {
  readonly hostState: DesktopHostLifecycleState;
  readonly inFlightCount: number;
  readonly restartPendingOnIdle: boolean;
}

export type ParentWatcherFactory = (options: {
  readonly pid: number;
  readonly onDead: () => void;
}) => () => void;

export interface DesktopHostLifecycleOptions {
  readonly pid?: number;
  readonly appDataDir: string;
  readonly runtimeVersion: string;
  readonly entryPath: string;
  readonly initialParentPid?: number | null;
  readonly drainPollMs?: number;
  readonly readLocalServerInFlight: () => Promise<number>;
  readonly readRunnerInFlight: () => number;
  readonly isServerRunning: () => boolean;
  readonly isRunnerRunning: () => boolean;
  readonly onShutdown: () => void | Promise<void>;
  readonly onLifecycleChange?: (event: DesktopHostLifecycleEvent) => void;
  readonly watchParent?: ParentWatcherFactory;
}

export interface DesktopHostLifecycle {
  health(): Promise<DesktopHostHealthSnapshot>;
  attach(input: {
    readonly parentPid?: number | null;
    readonly clientVersion?: string | null;
    readonly entryPath?: string | null;
  }): Promise<DesktopHostAttachResult>;
  shutdownIfIdle(input?: {
    readonly markPendingIfBusy?: boolean;
  }): Promise<DesktopHostShutdownIfIdleResult>;
  handleParentDead(): Promise<void>;
  pollDrainOnce(): Promise<boolean>;
  state(): DesktopHostLifecycleState;
  dispose(): void;
}

const DEFAULT_DRAIN_POLL_MS = 1_000;
const DRAIN_STATUS_TIMEOUT_MS = 2_000;

function nonNegativeInt(value: unknown): number {
  return typeof value === 'number' && Number.isFinite(value) && value > 0 ? Math.floor(value) : 0;
}

function validPid(value: unknown): number | null {
  return typeof value === 'number' && Number.isInteger(value) && value > 0 ? value : null;
}

export async function fetchLocalServerInFlight(options: {
  readonly origin: string | null;
  readonly token: string | null;
  readonly fetchImpl: typeof fetch;
}): Promise<number> {
  if (!options.origin) return 0;
  const headers: Record<string, string> = options.token
    ? { authorization: `Bearer ${options.token}` }
    : {};
  try {
    const res = await options.fetchImpl(
      `${stripTrailingSlashes(options.origin)}/api/server/drain-status`,
      { method: 'GET', headers, signal: AbortSignal.timeout(DRAIN_STATUS_TIMEOUT_MS) },
    );
    if (!res.ok) return 0;
    const body = (await res.json()) as { total?: unknown } | null;
    return nonNegativeInt(body?.total);
  } catch {
    return 0;
  }
}

export function createDesktopHostLifecycle(
  options: DesktopHostLifecycleOptions,
): DesktopHostLifecycle {
  const pid = options.pid ?? process.pid;
  const drainPollMs = Math.max(10, options.drainPollMs ?? DEFAULT_DRAIN_POLL_MS);
  const watchParent = options.watchParent ?? watchParentProcess;

  let hostState: DesktopHostLifecycleState = 'running';
  let parentPid: number | null = validPid(options.initialParentPid);
  let restartPendingOnIdle = false;
  let stopParentWatch: (() => void) | null = null;
  let drainTimer: ReturnType<typeof setInterval> | null = null;
  let shutdownTriggered = false;
  let lastEmittedKey = '';

  const emitLifecycle = (inFlightCount: number): void => {
    if (!options.onLifecycleChange) return;
    const key = `${hostState}:${restartPendingOnIdle ? 1 : 0}:${inFlightCount}`;
    if (key === lastEmittedKey) return;
    lastEmittedKey = key;
    options.onLifecycleChange({
      hostState,
      inFlightCount,
      restartPendingOnIdle,
    });
  };

  const armDrainTimer = (): void => {
    if (drainTimer !== null || shutdownTriggered) return;
    drainTimer = setInterval(() => {
      void pollDrainOnce();
    }, drainPollMs);
    drainTimer.unref?.();
  };

  const clearDrainTimer = (): void => {
    if (drainTimer !== null) {
      clearInterval(drainTimer);
      drainTimer = null;
    }
  };

  const clearParentWatch = (): void => {
    if (stopParentWatch !== null) {
      stopParentWatch();
      stopParentWatch = null;
    }
  };

  const triggerShutdown = (): void => {
    if (shutdownTriggered) return;
    shutdownTriggered = true;
    hostState = 'stopped';
    restartPendingOnIdle = false;
    clearDrainTimer();
    clearParentWatch();
    emitLifecycle(0);
    void Promise.resolve(options.onShutdown()).catch(() => {});
  };

  const readCounts = async () => {
    const [localServerInFlight, runnerInFlight] = await Promise.all([
      options
        .readLocalServerInFlight()
        .then(nonNegativeInt)
        .catch(() => 0),
      Promise.resolve(nonNegativeInt(options.readRunnerInFlight())),
    ]);
    return { localServerInFlight, runnerInFlight, total: localServerInFlight + runnerInFlight };
  };

  const pollDrainOnce = async (): Promise<boolean> => {
    if ((hostState !== 'parent_exited_draining' && !restartPendingOnIdle) || shutdownTriggered) {
      return false;
    }
    const counts = await readCounts();
    if ((hostState !== 'parent_exited_draining' && !restartPendingOnIdle) || shutdownTriggered) {
      return false;
    }
    if (counts.total === 0) {
      triggerShutdown();
      return true;
    }
    emitLifecycle(counts.total);
    return false;
  };

  const isStopped = (): boolean => hostState === 'stopped' || shutdownTriggered;

  const handleParentDead = async (): Promise<void> => {
    if (isStopped()) return;
    clearParentWatch();
    parentPid = null;
    const counts = await readCounts();
    if (isStopped() || parentPid !== null) return;
    if (counts.total === 0) {
      triggerShutdown();
      return;
    }
    hostState = 'parent_exited_draining';
    emitLifecycle(counts.total);
    armDrainTimer();
  };

  const armParentWatch = (nextParentPid: number | null): void => {
    clearParentWatch();
    parentPid = nextParentPid;
    if (nextParentPid === null || hostState === 'stopped') return;
    const watchedPid = nextParentPid;
    stopParentWatch = watchParent({
      pid: watchedPid,
      onDead: () => {
        if (parentPid !== watchedPid) return;
        void handleParentDead();
      },
    });
  };

  if (parentPid !== null) armParentWatch(parentPid);

  return {
    async health() {
      const counts = await readCounts();
      return {
        ok: true,
        pid,
        appDataDir: options.appDataDir,
        runtimeVersion: options.runtimeVersion,
        entryPath: options.entryPath,
        hostState,
        parentPid,
        inFlightCount: counts.total,
        localServerInFlight: counts.localServerInFlight,
        runnerInFlight: counts.runnerInFlight,
        restartPendingOnIdle,
        serverRunning: options.isServerRunning(),
        runnerRunning: options.isRunnerRunning(),
      };
    },
    async attach(input) {
      if (hostState === 'stopped' || shutdownTriggered) {
        throw new Error('desktop-host is already stopping');
      }
      clearDrainTimer();
      hostState = 'running';
      armParentWatch(validPid(input.parentPid) ?? parentPid);
      const versionMismatch =
        (typeof input.clientVersion === 'string' &&
          input.clientVersion.trim().length > 0 &&
          input.clientVersion.trim() !== options.runtimeVersion) ||
        (typeof input.entryPath === 'string' &&
          input.entryPath.trim().length > 0 &&
          input.entryPath.trim() !== options.entryPath);
      const counts = await readCounts();
      restartPendingOnIdle = versionMismatch && counts.total > 0;
      if (restartPendingOnIdle) armDrainTimer();
      emitLifecycle(counts.total);
      return {
        ok: true,
        hostState,
        parentPid,
        inFlightCount: counts.total,
        runtimeVersion: options.runtimeVersion,
        entryPath: options.entryPath,
        versionMismatch,
        restartPendingOnIdle,
        restartRecommended: versionMismatch && counts.total === 0,
      };
    },
    async shutdownIfIdle(input) {
      const counts = await readCounts();
      if (counts.total === 0) {
        triggerShutdown();
        return { ok: true, shuttingDown: true, inFlightCount: 0, restartPendingOnIdle: false };
      }
      if (input?.markPendingIfBusy !== false) {
        restartPendingOnIdle = true;
        armDrainTimer();
      }
      emitLifecycle(counts.total);
      return { ok: false, shuttingDown: false, inFlightCount: counts.total, restartPendingOnIdle };
    },
    handleParentDead,
    pollDrainOnce,
    state: () => hostState,
    dispose() {
      hostState = 'stopped';
      clearDrainTimer();
      clearParentWatch();
    },
  };
}
