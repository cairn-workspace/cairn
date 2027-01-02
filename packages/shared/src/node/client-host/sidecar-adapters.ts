import { spawn } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { chmodSync, existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:net';
import { dirname } from 'node:path';
import { ENV_VARS } from '../../ui-tokens/brand.js';
import { pidAlive } from '../parent-watch.js';
import { runnerLockHeldByOther } from '../runner-lock.js';
import type {
  CommandResolution,
  ManagedChildHandle,
  SidecarAdapters,
  SidecarChildProcess,
  SidecarClockAdapter,
  SidecarFsAdapter,
  SidecarHttpAdapter,
  SidecarProcessAdapter,
} from './sidecar-types.js';
import {
  allocatePreferredServerPort,
  formatErrorMessage,
  killProcessGroupOnHost,
  resolvePlatform,
  runSidecarBestEffort,
  signalProcessAndChild,
} from './sidecar-utils.js';

const DEFAULT_HEALTH_TIMEOUT_MS = 2_000;
const DEFAULT_SHUTDOWN_GRACE_MS = 1_500;
const TERMINATE_POLL_STEP_MS = 25;
const PRIVATE_FILE_MODE = 0o600;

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
