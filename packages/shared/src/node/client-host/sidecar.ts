import { spawn } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { chmodSync, existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:net';
import { hostname } from 'node:os';
import { dirname, posix, win32 } from 'node:path';
import { HOME_IN_USE, REMOTE_RUNNER_SUBDIR } from '../../protocol/local-host.js';
import { isRecord } from '../../protocol/record.js';
import { stripTrailingSlashes } from '../../tools/text.js';
import { ENV_VARS } from '../../ui-tokens/brand.js';
import { nodeExecPath } from '../node-exec-path.js';
import { pidAlive } from '../parent-watch.js';
import { runnerLockHeldByOther } from '../runner-lock.js';
import {
  allocatePreferredServerPort,
  ensureSidecarAccessToken,
  killProcessGroupOnHost,
  runSidecarBestEffort,
  signalProcessAndChild,
  warnSidecar,
} from './sidecar-utils.js';

export { allocatePreferredServerPort };

export type SidecarPlatform = 'darwin' | 'win32' | 'linux';

export type SidecarLifecycleStatus = 'idle' | 'starting' | 'running' | 'failed' | 'stopping';

export interface BootErrorPayload {
  readonly message: string;
  readonly activeId: string;
  readonly hostUrl: string | null;
}

export interface SidecarSnapshot {
  readonly status: SidecarLifecycleStatus;
  readonly origin: string | null;
  readonly serverPid: number | null;
  readonly runnerPid: number | null;
  readonly externalRunnerPid: number | null;
  readonly runnerStarting: boolean;
  readonly runnerDisabledByUser: boolean;
  readonly lastBootError: BootErrorPayload | null;
  readonly attemptCount: number;
}

export interface SidecarPaths {
  readonly resourcesRoot: string;
  readonly homeDir: string;
  readonly nodeBin: string;
  readonly serverDir: string;
  readonly serverEntry: string;
  readonly runnerDir: string;
  readonly runnerEntry: string;
  readonly otelEnvFile: string | null;
}

export interface CommandResolution {
  readonly command: string;
  readonly args: readonly string[];
  readonly cwd: string;
  readonly env: Readonly<Record<string, string>>;
  readonly detached: boolean;
  readonly windowsHide: boolean;
  readonly platform: SidecarPlatform;
  readonly ipc?: boolean;
}

export interface SidecarChildProcess {
  readonly pid: number | undefined;
  readonly exitCode: number | null;
  readonly killed: boolean;
  kill(signal?: NodeJS.Signals | number): boolean;
  closeStdin?: () => void;
  onExit?: (cb: (code: number | null, signal: NodeJS.Signals | null) => void) => () => void;
  onMessage?: (cb: (message: unknown) => void) => () => void;
  waitForExit?: (timeoutMs?: number) => Promise<void>;
}

export interface SidecarProcessAdapter {
  spawn(spec: CommandResolution): SidecarChildProcess;
  killProcessGroup(pid: number, signal: NodeJS.Signals): void;
  isPidAlive(pid: number): boolean;
  allocateLoopbackPort(): Promise<number>;
  allocateServerPort?: () => Promise<number>;
  currentPid(): number;
}

export interface SidecarHttpRequestInit {
  readonly method?: string;
  readonly headers?: Record<string, string>;
  readonly body?: string;
  readonly timeoutMs?: number;
}

export interface SidecarHttpResponse {
  readonly ok: boolean;
  readonly status: number;
  json(): Promise<unknown>;
}

export interface SidecarHttpAdapter {
  fetch(url: string, init?: SidecarHttpRequestInit): Promise<SidecarHttpResponse>;
}

export interface SidecarFsAdapter {
  exists(filePath: string): boolean;
  mkdir(dirPath: string): void;
  readText(filePath: string): string | null;
  writeTextPrivate(filePath: string, content: string): void;
}

export interface SidecarClockAdapter {
  sleep(ms: number): Promise<void>;
  now(): number;
}

export interface SidecarRunnerLockAdapter {
  heldByOther(homeDir: string): number | null;
}

export interface SidecarAdapters {
  readonly process: SidecarProcessAdapter;
  readonly http: SidecarHttpAdapter;
  readonly fs: SidecarFsAdapter;
  readonly clock: SidecarClockAdapter;
  readonly runnerLock?: SidecarRunnerLockAdapter;
}

export interface ManagedChildHandle {
  readonly pid: number;
  readonly command: CommandResolution;
  isExited(): boolean;
  terminate(graceMs?: number): Promise<void>;
  onExit?: (cb: (code: number | null, signal: NodeJS.Signals | null) => void) => () => void;
  onMessage?: (cb: (message: unknown) => void) => () => void;
}

export type RemoteHostProbeResult =
  | { readonly ok: true }
  | {
      readonly ok: false;
      readonly kind: 'answered';
      readonly status: number;
      readonly origin: string;
    }
  | { readonly ok: false; readonly kind: 'unreachable'; readonly origin: string };

export interface HealthCheckResult {
  readonly ok: true;
  readonly attempts: number;
}

export interface RunnerEnrollResult {
  readonly enrolled: true;
  readonly reused: boolean;
}

export interface SidecarLifecycleOptions {
  readonly resourcesRoot: string;
  readonly homeDir: string;
  readonly platform?: NodeJS.Platform;
  readonly fallbackNodeBin?: string;
  readonly serverEntry?: string;
  readonly runnerEntry?: string;
  readonly adapters?: SidecarAdapters;
  readonly healthMaxAttempts?: number;
  readonly healthIntervalMs?: number;
  readonly healthTimeoutMs?: number;
  readonly shutdownGraceMs?: number;
  readonly soleOwnerWaitMs?: number;
}

export interface SidecarLifecycleManager {
  getState(): SidecarSnapshot;
  getAuthToken(): string | null;
  runnerInFlightCount(): number;
  getBootError(): BootErrorPayload | null;
  recordBootError(payload: BootErrorPayload): void;
  clearBootError(): void;
  subscribe(listener: (snapshot: SidecarSnapshot) => void): () => void;
  startLocal(): Promise<string>;
  startLocalRunner(originOverride?: string): Promise<boolean>;
  startRemoteRunner(remote: {
    readonly origin: string;
    readonly authToken: string;
  }): Promise<boolean>;
  setRunnerEnabled(enabled?: boolean): Promise<boolean>;
  retryBoot(): Promise<string>;
  reapOrphans(candidatePids?: readonly number[]): Promise<readonly number[]>;
  shutdownAll(): Promise<void>;
}

const DEFAULT_HEALTH_MAX_ATTEMPTS = 80;
const DEFAULT_HEALTH_INTERVAL_MS = 250;
const DEFAULT_HEALTH_TIMEOUT_MS = 2_000;
const DEFAULT_REMOTE_PROBE_TIMEOUT_MS = 4_000;
const DEFAULT_ENROLL_TIMEOUT_MS = 3_000;
const DEFAULT_SHUTDOWN_GRACE_MS = 1_500;
const TERMINATE_POLL_STEP_MS = 25;
const PRIVATE_FILE_MODE = 0o600;
const LOCAL_ACTIVE_ID = 'local';

export function resolvePlatform(platform: NodeJS.Platform = process.platform): SidecarPlatform {
  if (platform === 'darwin') return 'darwin';
  if (platform === 'win32') return 'win32';
  return 'linux';
}

function pathLibForPlatform(platform: SidecarPlatform): typeof posix | typeof win32 {
  return platform === 'win32' ? win32 : posix;
}

function formatErrorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function tryReadJson(raw: string): unknown {
  try {
    return JSON.parse(raw);
  } catch {
    return null;
  }
}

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

export function resolveNodeCommand(options: {
  readonly nodeBin: string;
  readonly entry: string;
  readonly args?: readonly string[];
  readonly env?: Readonly<Record<string, string>>;
  readonly cwd: string;
  readonly platform?: NodeJS.Platform;
  readonly ipc?: boolean;
}): CommandResolution {
  const platform = resolvePlatform(options.platform);
  return {
    command: options.nodeBin,
    args: [options.entry, ...(options.args ?? [])],
    cwd: options.cwd,
    env: { ...(options.env ?? {}) },
    detached: platform !== 'win32',
    windowsHide: platform === 'win32',
    platform,
    ...(options.ipc ? { ipc: true } : {}),
  };
}

export function spawnNodeProcess(options: {
  readonly nodeBin: string;
  readonly entry: string;
  readonly args?: readonly string[];
  readonly env?: Readonly<Record<string, string>>;
  readonly cwd: string;
  readonly platform?: NodeJS.Platform;
  readonly ipc?: boolean;
  readonly processAdapter: SidecarProcessAdapter;
  readonly clock: SidecarClockAdapter;
}): ManagedChildHandle {
  const command = resolveNodeCommand({
    nodeBin: options.nodeBin,
    entry: options.entry,
    args: options.args,
    env: options.env,
    cwd: options.cwd,
    platform: options.platform,
    ...(options.ipc ? { ipc: true } : {}),
  });

  let child: SidecarChildProcess;
  try {
    child = options.processAdapter.spawn(command);
  } catch (error) {
    throw new Error(`Failed to spawn ${options.entry}: ${formatErrorMessage(error)}`);
  }

  const pid = child.pid;
  if (typeof pid !== 'number' || !Number.isInteger(pid) || pid <= 0) {
    throw new Error(`Failed to spawn ${options.entry}: child started without a process id`);
  }

  let exited = child.exitCode !== null;
  child.onExit?.(() => {
    exited = true;
  });

  let terminating: Promise<void> | null = null;

  const isExited = (): boolean => exited || child.exitCode !== null;

  const terminate = (graceMs = DEFAULT_SHUTDOWN_GRACE_MS): Promise<void> => {
    if (terminating !== null) return terminating;
    terminating = (async () => {
      runSidecarBestEffort('failed to close child stdin', () => child.closeStdin?.(), { pid });

      if (isExited() && !options.processAdapter.isPidAlive(pid)) {
        return;
      }

      signalProcessAndChild('SIGTERM', pid, options.processAdapter.killProcessGroup, child.kill);

      const deadline = options.clock.now() + Math.max(0, graceMs);
      while (options.clock.now() < deadline) {
        if (isExited() && !options.processAdapter.isPidAlive(pid)) {
          return;
        }
        await options.clock.sleep(Math.min(TERMINATE_POLL_STEP_MS, Math.max(1, graceMs)));
      }

      if (!isExited() || options.processAdapter.isPidAlive(pid)) {
        signalProcessAndChild('SIGKILL', pid, options.processAdapter.killProcessGroup, child.kill);
        await child.waitForExit?.(250);
      }
    })();
    return terminating;
  };

  const onExit = child.onExit;
  const onMessage = child.onMessage;
  return {
    pid,
    command,
    isExited,
    terminate,
    ...(onExit ? { onExit: (cb) => onExit(cb) } : {}),
    ...(onMessage ? { onMessage: (cb) => onMessage(cb) } : {}),
  };
}

export async function waitForServerHealth(
  origin: string,
  options: {
    readonly http: SidecarHttpAdapter;
    readonly clock: SidecarClockAdapter;
    readonly maxAttempts?: number;
    readonly intervalMs?: number;
    readonly timeoutMs?: number;
    readonly authToken?: string;
    readonly isServerExited?: () => boolean;
  },
): Promise<HealthCheckResult> {
  const maxAttempts = options.maxAttempts ?? DEFAULT_HEALTH_MAX_ATTEMPTS;
  const intervalMs = options.intervalMs ?? DEFAULT_HEALTH_INTERVAL_MS;
  const timeoutMs = options.timeoutMs ?? DEFAULT_HEALTH_TIMEOUT_MS;
  const normalizedOrigin = stripTrailingSlashes(origin);
  const healthUrl = `${normalizedOrigin}/api/server/version`;
  const headers =
    options.authToken !== undefined ? { Authorization: `Bearer ${options.authToken}` } : undefined;

  for (let attempt = 1; attempt <= maxAttempts; attempt += 1) {
    if (options.isServerExited?.()) {
      throw new Error(`Local Cairn server exited before becoming healthy at ${healthUrl}`);
    }
    try {
      const response = await options.http.fetch(healthUrl, {
        method: 'GET',
        ...(headers !== undefined ? { headers } : {}),
        timeoutMs,
      });
      if (response.ok) {
        return { ok: true, attempts: attempt };
      }
    } catch (err) {
      warnSidecar('health check attempt failed', err, { attempt });
    }

    if (attempt < maxAttempts) {
      await options.clock.sleep(intervalMs);
    }
  }

  throw new Error(`Local Cairn server did not become healthy at ${healthUrl}`);
}

export async function probeRemoteHost(
  origin: string,
  options: {
    readonly http: SidecarHttpAdapter;
    readonly timeoutMs?: number;
  },
): Promise<RemoteHostProbeResult> {
  const timeoutMs = options.timeoutMs ?? DEFAULT_REMOTE_PROBE_TIMEOUT_MS;
  const normalizedOrigin = stripTrailingSlashes(origin);
  const versionUrl = `${normalizedOrigin}/api/server/version`;

  try {
    const versionResponse = await options.http.fetch(versionUrl, { method: 'GET', timeoutMs });
    if (versionResponse.ok || versionResponse.status === 401) {
      return { ok: true };
    }
  } catch (err) {
    warnSidecar('version probe failed', err, { origin: normalizedOrigin });
  }

  try {
    const rootResponse = await options.http.fetch(normalizedOrigin, { method: 'GET', timeoutMs });
    if (rootResponse.status < 500) {
      return { ok: true };
    }
    return {
      ok: false,
      kind: 'answered',
      status: rootResponse.status,
      origin: normalizedOrigin,
    };
  } catch {
    return {
      ok: false,
      kind: 'unreachable',
      origin: normalizedOrigin,
    };
  }
}

export async function ensureLocalRunnerEnrolled(
  origin: string,
  cairnHome: string,
  options: {
    readonly fs: SidecarFsAdapter;
    readonly http: SidecarHttpAdapter;
    readonly platform?: NodeJS.Platform;
    readonly timeoutMs?: number;
    readonly authToken?: string;
  },
): Promise<RunnerEnrollResult> {
  const signedIn: Record<string, string> =
    options.authToken === undefined ? {} : { Authorization: `Bearer ${options.authToken}` };
  const platform = resolvePlatform(options.platform);
  const pathLib = pathLibForPlatform(platform);
  const timeoutMs = options.timeoutMs ?? DEFAULT_ENROLL_TIMEOUT_MS;
  const normalizedOrigin = stripTrailingSlashes(origin);
  const machinePath = pathLib.join(cairnHome, 'machine.json');

  const existingRaw = options.fs.readText(machinePath);
  if (existingRaw !== null) {
    const parsed = tryReadJson(existingRaw);
    const reuse = (): RunnerEnrollResult => {
      if (isRecord(parsed) && parsed.serverUrl !== normalizedOrigin) {
        options.fs.writeTextPrivate(
          machinePath,
          `${JSON.stringify({ ...parsed, serverUrl: normalizedOrigin }, null, 2)}\n`,
        );
      }
      return { enrolled: true, reused: true };
    };
    if (isRecord(parsed) && typeof parsed.token === 'string' && parsed.token.length > 0) {
      try {
        const meResponse = await options.http.fetch(`${normalizedOrigin}/api/machine/me`, {
          method: 'GET',
          headers: { Authorization: `Bearer ${parsed.token}` },
          timeoutMs,
        });
        if (meResponse.ok) {
          return reuse();
        }
      } catch (err) {
        warnSidecar('machine me probe failed', err);
      }
    }
    if (
      isRecord(parsed) &&
      typeof parsed.machineId === 'string' &&
      parsed.machineId.length > 0 &&
      options.fs.exists(pathLib.join(cairnHome, 'device.json'))
    ) {
      try {
        const bsResponse = await options.http.fetch(`${normalizedOrigin}/api/bootstrap`, {
          method: 'GET',
          headers: signedIn,
          timeoutMs,
        });
        if (bsResponse.ok) {
          const body = await bsResponse.json();
          if (
            isRecord(body) &&
            Array.isArray(body.machines) &&
            body.machines.some((m) => isRecord(m) && m.id === parsed.machineId)
          ) {
            return reuse();
          }
        } else if (
          typeof parsed.serverUrl === 'string' &&
          stripTrailingSlashes(parsed.serverUrl) === normalizedOrigin
        ) {
          return reuse();
        }
      } catch (err) {
        warnSidecar('machine credential probe failed', err);
      }
    }
  }

  const startResponse = await options.http
    .fetch(`${normalizedOrigin}/api/machine/enroll/start`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ name: hostname() }),
      timeoutMs,
    })
    .catch((error: unknown) => {
      throw new Error(`Local runner enroll/start failed: ${formatErrorMessage(error)}`);
    });

  if (!startResponse.ok) {
    throw new Error(`Local runner enroll/start error: HTTP ${startResponse.status}`);
  }

  const startBody = await startResponse.json().catch((error: unknown) => {
    throw new Error(`Invalid enroll/start response: ${formatErrorMessage(error)}`);
  });
  if (!isRecord(startBody) || typeof startBody.enrollId !== 'string' || startBody.enrollId === '') {
    throw new Error('Invalid enroll/start response: missing enrollId');
  }

  const confirmResponse = await options.http
    .fetch(`${normalizedOrigin}/api/machine/enroll/confirm`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Origin: normalizedOrigin,
        'Sec-Fetch-Site': 'same-origin',
        ...signedIn,
      },
      body: JSON.stringify({ enrollId: startBody.enrollId }),
      timeoutMs,
    })
    .catch((error: unknown) => {
      throw new Error(`Local runner enroll/confirm failed: ${formatErrorMessage(error)}`);
    });

  if (!confirmResponse.ok) {
    throw new Error(`Local runner enroll/confirm error: HTTP ${confirmResponse.status}`);
  }

  const confirmBody = await confirmResponse.json().catch((error: unknown) => {
    throw new Error(`Invalid enroll/confirm response: ${formatErrorMessage(error)}`);
  });
  if (!isRecord(confirmBody) || !isRecord(confirmBody.machine)) {
    throw new Error('Invalid enroll/confirm response: missing machine payload');
  }

  const encoded = `${JSON.stringify(confirmBody.machine, null, 2)}\n`;
  try {
    options.fs.writeTextPrivate(machinePath, encoded);
  } catch (error) {
    throw new Error(`Failed to write ${machinePath}: ${formatErrorMessage(error)}`);
  }

  return { enrolled: true, reused: false };
}

export function createNodeSidecarAdapters(): SidecarAdapters {
  const processAdapter: SidecarProcessAdapter = {
    spawn(spec) {
      const inheritedEnv: NodeJS.ProcessEnv = { ...process.env };
      if (spec.env.CAIRN_DESKTOP_BUNDLED === '1') {
        delete inheritedEnv[ENV_VARS.auth];
        delete inheritedEnv[ENV_VARS.token];
      }
      const child = spawn(spec.command, [...spec.args], {
        cwd: spec.cwd,
        env: { ...inheritedEnv, ...spec.env },
        detached: spec.detached,
        windowsHide: spec.windowsHide,
        stdio: spec.ipc ? ['pipe', 'ignore', 'ignore', 'ipc'] : ['pipe', 'ignore', 'ignore'],
      });
      return {
        get pid() {
          return child.pid;
        },
        get exitCode() {
          return child.exitCode;
        },
        get killed() {
          return child.killed;
        },
        kill(signal) {
          return child.kill(signal);
        },
        closeStdin() {
          child.stdin?.end();
        },
        onExit(cb) {
          const handler = (code: number | null, signal: NodeJS.Signals | null) => {
            cb(code, signal);
          };
          child.once('exit', handler);
          return () => {
            child.off('exit', handler);
          };
        },
        onMessage(cb) {
          const handler = (message: unknown) => {
            cb(message);
          };
          child.on('message', handler);
          return () => {
            child.off('message', handler);
          };
        },
        waitForExit(timeoutMs = 1_000) {
          if (child.exitCode !== null) return Promise.resolve();
          return new Promise((resolve) => {
            const timer = setTimeout(() => {
              child.off('exit', done);
              resolve();
            }, timeoutMs);
            const done = () => {
              clearTimeout(timer);
              resolve();
            };
            child.once('exit', done);
          });
        },
      };
    },
    killProcessGroup(pid, signal) {
      killProcessGroupOnHost(pid, signal);
    },
    isPidAlive(pid) {
      return pidAlive(pid);
    },
    allocateLoopbackPort() {
      return new Promise((resolve, reject) => {
        const server = createServer();
        server.unref();
        server.once('error', (error) => {
          reject(new Error(`Failed to bind 127.0.0.1:0: ${formatErrorMessage(error)}`));
        });
        server.listen(0, '127.0.0.1', () => {
          const address = server.address();
          if (address === null || typeof address === 'string') {
            server.close(() => reject(new Error('Failed to read bound port')));
            return;
          }
          const port = address.port;
          server.close((closeErr) => {
            if (closeErr) {
              reject(
                new Error(`Failed to release allocated port: ${formatErrorMessage(closeErr)}`),
              );
              return;
            }
            resolve(port);
          });
        });
      });
    },
    allocateServerPort() {
      return allocatePreferredServerPort();
    },
    currentPid() {
      return process.pid;
    },
  };

  const httpAdapter: SidecarHttpAdapter = {
    async fetch(url, init) {
      const controller = new AbortController();
      const timeoutMs = init?.timeoutMs ?? DEFAULT_HEALTH_TIMEOUT_MS;
      const timer = setTimeout(() => controller.abort(), timeoutMs);
      try {
        const response = await fetch(url, {
          method: init?.method ?? 'GET',
          headers: init?.headers,
          body: init?.body,
          signal: controller.signal,
        });
        return {
          ok: response.ok,
          status: response.status,
          json: () => response.json(),
        };
      } finally {
        clearTimeout(timer);
      }
    },
  };

  const fsAdapter: SidecarFsAdapter = {
    exists(filePath) {
      return existsSync(filePath);
    },
    mkdir(dirPath) {
      mkdirSync(dirPath, { recursive: true });
    },
    readText(filePath) {
      try {
        return readFileSync(filePath, 'utf8');
      } catch {
        return null;
      }
    },
    writeTextPrivate(filePath, content) {
      const parentDir = dirname(filePath);
      mkdirSync(parentDir, { recursive: true, mode: 0o700 });
      const tempPath = `${filePath}.${randomBytes(6).toString('hex')}.tmp`;
      writeFileSync(tempPath, content, { encoding: 'utf8', mode: PRIVATE_FILE_MODE });
      if (process.platform !== 'win32') {
        chmodSync(tempPath, PRIVATE_FILE_MODE);
      }
      renameSync(tempPath, filePath);
    },
  };

  const clockAdapter: SidecarClockAdapter = {
    sleep(ms) {
      return new Promise((resolve) => {
        setTimeout(resolve, ms);
      });
    },
    now() {
      return Date.now();
    },
  };

  return {
    process: processAdapter,
    http: httpAdapter,
    fs: fsAdapter,
    clock: clockAdapter,
    runnerLock: {
      heldByOther(homeDir) {
        return runnerLockHeldByOther(homeDir);
      },
    },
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
        cwd: paths.serverDir,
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
        cwd: paths.runnerDir,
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
