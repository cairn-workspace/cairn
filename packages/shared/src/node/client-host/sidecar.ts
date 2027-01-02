import { HOME_IN_USE, REMOTE_RUNNER_SUBDIR } from '../../protocol/local-host.js';
import { isRecord } from '../../protocol/record.js';
import { stripTrailingSlashes } from '../../tools/text.js';
import { ENV_VARS } from '../../ui-tokens/brand.js';
import { nodeExecPath } from '../node-exec-path.js';
import {
  createNodeSidecarAdapters,
  resolveNodeCommand,
  spawnNodeProcess,
} from './sidecar-adapters.js';
import {
  ensureLocalRunnerEnrolled,
  probeRemoteHost,
  waitForServerHealth,
} from './sidecar-network.js';
import {
  allocatePreferredServerPort,
  ensureSidecarAccessToken,
  formatErrorMessage,
  pathLibForPlatform,
  resolvePlatform,
  runSidecarBestEffort,
} from './sidecar-utils.js';

export type * from './sidecar-types.js';
export {
  allocatePreferredServerPort,
  createNodeSidecarAdapters,
  ensureLocalRunnerEnrolled,
  probeRemoteHost,
  resolveNodeCommand,
  resolvePlatform,
  spawnNodeProcess,
  waitForServerHealth,
};

import type {
  BootErrorPayload,
  ManagedChildHandle,
  SidecarFsAdapter,
  SidecarLifecycleManager,
  SidecarLifecycleOptions,
  SidecarLifecycleStatus,
  SidecarPaths,
  SidecarSnapshot,
} from './sidecar-types.js';

const DEFAULT_HEALTH_INTERVAL_MS = 250;
const TERMINATE_POLL_STEP_MS = 25;
const DEFAULT_SHUTDOWN_GRACE_MS = 1_500;
const LOCAL_ACTIVE_ID = 'local';

export function resolveSidecarPaths(options: {
  readonly resourcesRoot: string;
  readonly homeDir: string;
  readonly platform?: NodeJS.Platform;
  readonly fs: SidecarFsAdapter;
  readonly fallbackNodeBin?: string;
  readonly serverEntry?: string;
  readonly runnerEntry?: string;
}): SidecarPaths {
  const platform = resolvePlatform(options.platform);
  const pathLib = pathLibForPlatform(platform);
  options.fs.mkdir(options.homeDir);

  const bundledNode = pathLib.join(
    options.resourcesRoot,
    platform === 'win32' ? 'node.exe' : 'node',
  );
  const nodeBin = options.fs.exists(bundledNode)
    ? bundledNode
    : (options.fallbackNodeBin ?? nodeExecPath());

  const serverEntry =
    options.serverEntry ?? pathLib.join(options.resourcesRoot, 'server', 'dist', 'index.mjs');
  const serverDir = options.serverEntry
    ? pathLib.dirname(pathLib.dirname(options.serverEntry))
    : pathLib.join(options.resourcesRoot, 'server');
  const runnerEntry =
    options.runnerEntry ?? pathLib.join(options.resourcesRoot, 'runner', 'dist', 'cli.mjs');
  const runnerDir = options.runnerEntry
    ? pathLib.dirname(pathLib.dirname(options.runnerEntry))
    : pathLib.join(options.resourcesRoot, 'runner');
  const otelCandidate = pathLib.join(options.homeDir, 'otel.env');
  const otelEnvFile = options.fs.exists(otelCandidate) ? otelCandidate : null;

  return {
    resourcesRoot: options.resourcesRoot,
    homeDir: options.homeDir,
    nodeBin,
    serverDir,
    serverEntry,
    runnerDir,
    runnerEntry,
    otelEnvFile,
  };
}

export function createSidecarLifecycleManager(
  options: SidecarLifecycleOptions,
): SidecarLifecycleManager {
  const adapters = options.adapters ?? createNodeSidecarAdapters();
  const platform = resolvePlatform(options.platform);
  const shutdownGraceMs = options.shutdownGraceMs ?? DEFAULT_SHUTDOWN_GRACE_MS;

  let status: SidecarLifecycleStatus = 'idle';
  let origin: string | null = null;
  let localAuthToken: string | null = null;
  let server: ManagedChildHandle | null = null;
  let runner: ManagedChildHandle | null = null;
  let externalRunnerPid: number | null = null;
  let runnerStarting = false;
  let runnerDisabledByUser = false;
  let runnerInFlight = 0;
  let runnerIpcReceived = false;
  let runnerDrainFile: string | null = null;
  let remoteRunnerTarget: { readonly origin: string; readonly authToken: string } | null = null;
  let lastBootError: BootErrorPayload | null = null;
  let attemptCount = 0;
  const knownPids = new Set<number>();
  const listeners = new Set<(snapshot: SidecarSnapshot) => void>();

  const livePid = (child: ManagedChildHandle | null): number | null =>
    child === null || child.isExited() ? null : child.pid;

  const getState = (): SidecarSnapshot => ({
    status,
    origin,
    serverPid: livePid(server),
    runnerPid: livePid(runner),
    externalRunnerPid,
    runnerStarting,
    runnerDisabledByUser,
    lastBootError,
    attemptCount,
  });

  const emit = (): void => {
    const snapshot = getState();
    for (const listener of listeners) {
      listener(snapshot);
    }
  };

  const recordBootError = (payload: BootErrorPayload): void => {
    lastBootError = payload;
    status = 'failed';
    emit();
  };

  const clearBootError = (): void => {
    lastBootError = null;
    emit();
  };

  const shutdownAll = async (): Promise<void> => {
    status = 'stopping';
    emit();
    const activeRunner = runner;
    const activeServer = server;
    runner = null;
    server = null;
    runnerStarting = false;
    runnerDisabledByUser = false;
    remoteRunnerTarget = null;
    origin = null;
    localAuthToken = null;

    if (activeRunner !== null) {
      await activeRunner.terminate(shutdownGraceMs);
      knownPids.delete(activeRunner.pid);
    }
    if (activeServer !== null) {
      await activeServer.terminate(shutdownGraceMs);
      knownPids.delete(activeServer.pid);
    }
    status = 'idle';
    emit();
  };

  const waitToOwnHome = async (waitMs: number): Promise<void> => {
    const deadline = adapters.clock.now() + waitMs;
    while ((adapters.runnerLock?.heldByOther(options.homeDir) ?? null) !== null) {
      if (adapters.clock.now() >= deadline) throw new Error(HOME_IN_USE);
      await adapters.clock.sleep(DEFAULT_HEALTH_INTERVAL_MS);
    }
  };

  const startLocal = async (): Promise<string> => {
    clearBootError();
    if (server !== null || runner !== null) {
      await shutdownAll();
    }

    attemptCount += 1;
    status = 'starting';
    emit();

    try {
      if (options.soleOwnerWaitMs !== undefined) await waitToOwnHome(options.soleOwnerWaitMs);
      const paths = resolveSidecarPaths({
        resourcesRoot: options.resourcesRoot,
        homeDir: options.homeDir,
        platform,
        fs: adapters.fs,
        fallbackNodeBin: options.fallbackNodeBin,
        serverEntry: options.serverEntry,
        runnerEntry: options.runnerEntry,
      });
      const authToken = ensureSidecarAccessToken(paths.homeDir, adapters.fs, platform);
      const port = await (adapters.process.allocateServerPort
        ? adapters.process.allocateServerPort()
        : adapters.process.allocateLoopbackPort());
      const localOrigin = `http://127.0.0.1:${port}`;
      const env: Record<string, string> = {
        HOST: '0.0.0.0',
        PORT: String(port),
        [ENV_VARS.home]: paths.homeDir,
        CAIRN_DESKTOP_BUNDLED: '1',
        [ENV_VARS.parentPid]: String(adapters.process.currentPid()),
      };
      if (paths.otelEnvFile !== null) {
        env.CAIRN_OTEL_ENV_FILE = paths.otelEnvFile;
      }

      const spawnedServer = spawnNodeProcess({
        nodeBin: paths.nodeBin,
        entry: paths.serverEntry,
        args: [],
        env,
        cwd: paths.homeDir,
        platform,
        processAdapter: adapters.process,
        clock: adapters.clock,
      });
      server = spawnedServer;
      knownPids.add(spawnedServer.pid);
      origin = localOrigin;
      localAuthToken = authToken;
      emit();

      try {
        await waitForServerHealth(localOrigin, {
          http: adapters.http,
          clock: adapters.clock,
          maxAttempts: options.healthMaxAttempts,
          intervalMs: options.healthIntervalMs,
          timeoutMs: options.healthTimeoutMs,
          authToken,
          isServerExited: () => spawnedServer.isExited(),
        });
      } catch (healthError) {
        server = null;
        origin = null;
        localAuthToken = null;
        await spawnedServer.terminate(shutdownGraceMs);
        knownPids.delete(spawnedServer.pid);
        throw healthError;
      }

      status = 'running';
      emit();
      return localOrigin;
    } catch (error) {
      const message = formatErrorMessage(error);
      recordBootError({
        message,
        activeId: LOCAL_ACTIVE_ID,
        hostUrl: null,
      });
      throw error;
    }
  };

  const startRunner = async (
    targetOrigin: string,
    subdir: string | null,
    authToken?: string,
  ): Promise<boolean> => {
    const paths = resolveSidecarPaths({
      resourcesRoot: options.resourcesRoot,
      homeDir: options.homeDir,
      platform,
      fs: adapters.fs,
      fallbackNodeBin: options.fallbackNodeBin,
      serverEntry: options.serverEntry,
      runnerEntry: options.runnerEntry,
    });
    const home =
      subdir === null ? paths.homeDir : pathLibForPlatform(platform).join(paths.homeDir, subdir);
    if (!adapters.fs.exists(paths.runnerEntry)) {
      return false;
    }
    if (runner !== null || runnerDisabledByUser || runnerStarting) {
      return runner !== null;
    }

    const externalHolderPid = adapters.runnerLock?.heldByOther(home) ?? null;
    if (externalHolderPid !== null) {
      externalRunnerPid = externalHolderPid;
      emit();
      return false;
    }
    externalRunnerPid = null;

    runnerStarting = true;
    emit();

    try {
      adapters.fs.mkdir(home);
      await ensureLocalRunnerEnrolled(targetOrigin, home, {
        fs: adapters.fs,
        http: adapters.http,
        platform,
        ...(authToken !== undefined ? { authToken } : {}),
      });
    } catch (error) {
      runnerStarting = false;
      emit();
      throw error;
    }

    if (runnerDisabledByUser || origin !== targetOrigin) {
      runnerStarting = false;
      emit();
      return false;
    }

    const drainFile = pathLibForPlatform(platform).join(home, 'runner-drain-status.json');
    const env: Record<string, string> = {
      [ENV_VARS.home]: home,
      CAIRN_RUNNER_DRAIN_FILE: drainFile,
      [ENV_VARS.server]: targetOrigin,
      CAIRN_DESKTOP_BUNDLED: '1',
      [ENV_VARS.parentPid]: String(adapters.process.currentPid()),
    };
    if (paths.otelEnvFile !== null) {
      env.CAIRN_OTEL_ENV_FILE = paths.otelEnvFile;
    }

    try {
      const spawnedRunner = spawnNodeProcess({
        nodeBin: paths.nodeBin,
        entry: paths.runnerEntry,
        args: ['start', '--foreground', '--server', targetOrigin],
        env,
        cwd: home,
        platform,
        ipc: true,
        processAdapter: adapters.process,
        clock: adapters.clock,
      });
      runnerStarting = false;
      if (origin === targetOrigin && !runnerDisabledByUser) {
        runner = spawnedRunner;
        runnerInFlight = 0;
        runnerIpcReceived = false;
        runnerDrainFile = drainFile;
        spawnedRunner.onMessage?.((message) => {
          if (runner !== spawnedRunner || !isRecord(message)) return;
          if (message.type !== 'in_flight' || typeof message.count !== 'number') return;
          runnerIpcReceived = true;
          runnerInFlight =
            Number.isFinite(message.count) && message.count > 0 ? Math.floor(message.count) : 0;
          emit();
        });
        spawnedRunner.onExit?.(() => {
          if (runner === spawnedRunner) {
            runnerInFlight = 0;
            runnerIpcReceived = false;
            emit();
          }
        });
        knownPids.add(spawnedRunner.pid);
        emit();
        return true;
      }
      await spawnedRunner.terminate(shutdownGraceMs);
      emit();
      return false;
    } catch {
      runnerStarting = false;
      emit();
      return false;
    }
  };

  const startLocalRunner = async (originOverride?: string): Promise<boolean> => {
    const targetOrigin = originOverride ?? origin;
    if (targetOrigin === null) return false;
    return startRunner(targetOrigin, null, localAuthToken ?? undefined).catch(() => false);
  };

  const startRemoteRunner = async (remote: {
    readonly origin: string;
    readonly authToken: string;
  }): Promise<boolean> => {
    const targetOrigin = stripTrailingSlashes(remote.origin);
    const runningThere = origin === targetOrigin && server === null;
    if (runningThere && (runnerStarting || (runner !== null && !runner.isExited()))) return true;
    await shutdownAll();
    origin = targetOrigin;
    remoteRunnerTarget = { origin: targetOrigin, authToken: remote.authToken };
    return startRunner(targetOrigin, REMOTE_RUNNER_SUBDIR, remote.authToken);
  };

  const setRunnerEnabled = async (enabled?: boolean): Promise<boolean> => {
    const currentlyActive = runner !== null || runnerStarting;
    const target = enabled ?? !currentlyActive;
    if (!target) {
      runnerDisabledByUser = true;
      runnerStarting = false;
      const existing = runner;
      runner = null;
      emit();
      if (existing !== null) {
        await existing.terminate(shutdownGraceMs);
        runnerInFlight = 0;
        runnerIpcReceived = false;
        runnerDrainFile = null;
        knownPids.delete(existing.pid);
      }
      return false;
    }

    runnerDisabledByUser = false;
    emit();
    if (origin !== null && server !== null) {
      await startLocalRunner(origin);
    } else if (remoteRunnerTarget !== null) {
      await startRunner(
        remoteRunnerTarget.origin,
        REMOTE_RUNNER_SUBDIR,
        remoteRunnerTarget.authToken,
      ).catch(() => false);
    }
    return runner !== null;
  };

  const retryBoot = async (): Promise<string> => {
    clearBootError();
    await shutdownAll();
    return startLocal();
  };

  const reapOrphans = async (candidatePids?: readonly number[]): Promise<readonly number[]> => {
    const pids = new Set<number>(candidatePids ?? knownPids);
    const reaped: number[] = [];
    for (const pid of pids) {
      if (!Number.isInteger(pid) || pid <= 0) continue;
      if (!adapters.process.isPidAlive(pid)) {
        knownPids.delete(pid);
        continue;
      }
      runSidecarBestEffort(
        'failed to SIGTERM orphan',
        () => adapters.process.killProcessGroup(pid, 'SIGTERM'),
        { pid },
      );
      await adapters.clock.sleep(Math.min(TERMINATE_POLL_STEP_MS, shutdownGraceMs));
      if (adapters.process.isPidAlive(pid)) {
        runSidecarBestEffort(
          'failed to SIGKILL orphan',
          () => adapters.process.killProcessGroup(pid, 'SIGKILL'),
          { pid },
        );
      }
      knownPids.delete(pid);
      reaped.push(pid);
    }
    return reaped;
  };

  const runnerInFlightCount = (): number => {
    if (runner === null || runner.isExited()) return 0;
    if (runnerIpcReceived) return runnerInFlight;
    if (runnerDrainFile === null) return 0;
    const raw = adapters.fs.readText(runnerDrainFile);
    if (!raw) return 0;
    try {
      const parsed: unknown = JSON.parse(raw);
      if (!isRecord(parsed)) return 0;
      if (typeof parsed.pid === 'number' && parsed.pid !== runner.pid) return 0;
      const count = parsed.count;
      return typeof count === 'number' && Number.isFinite(count) && count > 0
        ? Math.floor(count)
        : 0;
    } catch {
      return 0;
    }
  };

  return {
    getState,
    getAuthToken: () => (livePid(server) !== null ? localAuthToken : null),
    runnerInFlightCount,
    getBootError: () => lastBootError,
    recordBootError,
    clearBootError,
    subscribe(listener) {
      listeners.add(listener);
      return () => {
        listeners.delete(listener);
      };
    },
    startLocal,
    startLocalRunner,
    startRemoteRunner,
    setRunnerEnabled,
    retryBoot,
    reapOrphans,
    shutdownAll,
  };
}
