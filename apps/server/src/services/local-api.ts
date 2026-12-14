import { randomBytes } from 'node:crypto';
import { chmodSync, mkdirSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import type { Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { join, resolve } from 'node:path';
import {
  ENV_VARS,
  LOCAL_API_DIR_NAME,
  LOCAL_API_HEADERS_FILE,
  LOCAL_API_TOKEN_FILE,
  LOCAL_API_URL_FILE,
  type LocalApiStatus,
} from '@cairn/shared';
import { createAdaptorServer } from '@hono/node-server';
import { createLocalApiApp, type LocalApiAppDeps } from '../routes-local-api.js';

export interface LocalApiServiceDeps extends LocalApiAppDeps {
  homeDir: string;
}

export interface LocalApiController {
  status(): LocalApiStatus;
  sync(): Promise<LocalApiStatus>;
  stop(): Promise<void>;
}

function parseEnvToggle(env: NodeJS.ProcessEnv): boolean | null {
  const raw = env[ENV_VARS.localApi];
  if (raw === undefined || raw === '') return null;
  const lower = raw.trim().toLowerCase();
  if (lower === '1' || lower === 'true' || lower === 'yes' || lower === 'on') return true;
  if (lower === '0' || lower === 'false' || lower === 'no' || lower === 'off') return false;
  return null;
}

function parseEnvPort(env: NodeJS.ProcessEnv): number {
  const raw = env[ENV_VARS.localApiPort];
  if (raw === undefined || raw === '') return 0;
  const port = Number(raw);
  if (!Number.isInteger(port) || port < 0 || port > 65535) {
    throw new Error(`${ENV_VARS.localApiPort} must be an integer between 0 and 65535`);
  }
  return port;
}

function writeAtomicPrivate(path: string, content: string): void {
  const tmp = `${path}.${process.pid}.${randomBytes(4).toString('hex')}.tmp`;
  writeFileSync(tmp, content, { mode: 0o600 });
  chmodSync(tmp, 0o600);
  renameSync(tmp, path);
  chmodSync(path, 0o600);
}

export function createLocalApiService(
  deps: LocalApiServiceDeps,
  options: {
    env?: NodeJS.ProcessEnv;
    onToken?: (token: string) => void;
  } = {},
): LocalApiController {
  const env = options.env ?? process.env;
  const envToggle = parseEnvToggle(env);
  const configuredPort = parseEnvPort(env);
  const rawStateDir = env[ENV_VARS.localApiDir];
  const stateDir =
    rawStateDir !== undefined && rawStateDir !== ''
      ? resolve(rawStateDir)
      : join(deps.homeDir, LOCAL_API_DIR_NAME);

  let server: Server | null = null;
  let port = 0;
  let token: string | null = null;
  let stopped = false;
  let queue: Promise<void> = Promise.resolve();

  const isEnabled = (): boolean => (envToggle !== null ? envToggle : true);

  const currentStatus = (): LocalApiStatus => ({
    enabled: isEnabled(),
    running: server !== null,
    url: server !== null ? `http://127.0.0.1:${port}` : null,
    envControlled: envToggle !== null,
    stateDir,
  });

  const removeStateFiles = (): void => {
    for (const name of [LOCAL_API_URL_FILE, LOCAL_API_TOKEN_FILE, LOCAL_API_HEADERS_FILE]) {
      rmSync(join(stateDir, name), { force: true });
    }
  };

  const closeListener = async (): Promise<void> => {
    const active = server;
    server = null;
    port = 0;
    token = null;
    removeStateFiles();
    if (active === null) return;
    active.closeAllConnections?.();
    await new Promise<void>((resolveClose) => {
      active.close(() => resolveClose());
    });
    deps.logger?.info({ component: 'local-api' }, 'local scripts API stopped');
  };

  const startListener = async (): Promise<void> => {
    if (server !== null || stopped) return;
    const nextToken = randomBytes(32).toString('base64url');
    options.onToken?.(nextToken);
    token = nextToken;

    const app = createLocalApiApp(deps, {
      port: () => port,
      token: () => token,
    });
    const nextServer = createAdaptorServer({ fetch: app.fetch }) as Server;
    try {
      await new Promise<void>((resolveListen, rejectListen) => {
        nextServer.once('error', rejectListen);
        nextServer.listen(configuredPort, '127.0.0.1', () => {
          nextServer.off('error', rejectListen);
          resolveListen();
        });
      });
      port = (nextServer.address() as AddressInfo).port;
      server = nextServer;
      mkdirSync(stateDir, { recursive: true, mode: 0o700 });
      chmodSync(stateDir, 0o700);
      writeAtomicPrivate(join(stateDir, LOCAL_API_TOKEN_FILE), nextToken);
      writeAtomicPrivate(
        join(stateDir, LOCAL_API_HEADERS_FILE),
        `Authorization: Bearer ${nextToken}\n`,
      );
      writeAtomicPrivate(join(stateDir, LOCAL_API_URL_FILE), `http://127.0.0.1:${port}`);
      deps.logger?.info({ component: 'local-api', port, stateDir }, 'local scripts API listening');
    } catch (error) {
      server = nextServer;
      await closeListener();
      throw error;
    }
  };

  const serialize = <T>(fn: () => Promise<T>): Promise<T> => {
    const run = queue.then(fn, fn);
    queue = run.then(
      () => undefined,
      () => undefined,
    );
    return run;
  };

  const reconcile = async (): Promise<LocalApiStatus> => {
    const want = !stopped && isEnabled();
    if (want && server === null) await startListener();
    if (!want && server !== null) await closeListener();
    if (!want && server === null) removeStateFiles();
    return currentStatus();
  };

  return {
    status: () => currentStatus(),
    sync: () => serialize(reconcile),
    stop: () =>
      serialize(async () => {
        stopped = true;
        await closeListener();
      }),
  };
}
