import { accessSync, constants, readFileSync } from 'node:fs';
import { createConnection } from 'node:net';
import { homedir } from 'node:os';
import { dirname, join } from 'node:path';
import { HarnessRefusal } from './harness.js';

export const REQUIRE_SANDBOX_ENV = 'SELF_USE_REQUIRE_SANDBOX';
export const METADATA_HOST = '169.254.169.254';
export const METADATA_PORT = 80;
export const METADATA_TIMEOUT_MS = 2_000;
export const PROD_LOOPBACK_HOST = '127.0.0.1';
export const PROD_LOOPBACK_PORT = 8787;
export const PROD_LOOPBACK_TIMEOUT_MS = 1_000;
export const HOST_ACCEPTANCE_ENV_REL = '.config/cairn/self-use-acceptance.env';
export const DOCKER_SOCKET_PATHS: readonly string[] = ['/run/docker.sock', '/var/run/docker.sock'];

export interface IsolationProbes {
  noNewPrivs(): boolean;
  metadataReachable(): Promise<boolean>;
  dockerSocketAccessible(): boolean;
  prodLoopbackReachable?: () => Promise<boolean>;
  hostConfigAccessible?: () => boolean;
}

/** Reads `/proc/self/status` and reports whether `NoNewPrivs:\t1` is active. */
export function readNoNewPrivs(statusPath = '/proc/self/status'): boolean {
  try {
    return /^NoNewPrivs:\t1$/m.test(readFileSync(statusPath, 'utf8'));
  } catch {
    return false;
  }
}

/**
 * Attempts a direct TCP connection to `host:port` within `timeoutMs`.
 * Only a completed TCP handshake counts as reachable; errors and timeouts count as isolated.
 */
export function isTcpReachable(
  host = METADATA_HOST,
  port = METADATA_PORT,
  timeoutMs = METADATA_TIMEOUT_MS,
): Promise<boolean> {
  return new Promise((resolve) => {
    let settled = false;
    const socket = createConnection({ host, port });
    const finish = (reachable: boolean) => {
      if (settled) return;
      settled = true;
      socket.destroy();
      resolve(reachable);
    };
    socket.setTimeout(timeoutMs);
    socket.once('connect', () => finish(true));
    socket.once('timeout', () => finish(false));
    socket.once('error', () => finish(false));
    socket.once('close', () => finish(false));
  });
}

/** Reports whether any Docker socket path is both readable and writable. */
export function isDockerSocketAccessible(paths: readonly string[] = DOCKER_SOCKET_PATHS): boolean {
  for (const path of paths) {
    try {
      accessSync(path, constants.R_OK | constants.W_OK);
      return true;
    } catch {
      // Missing or unreadable/unwritable socket counts as inaccessible.
    }
  }
  return false;
}

/** Reports whether any path is readable (detecting exposed 0400/0600 host secrets). */
export function isPathReadable(paths: readonly string[]): boolean {
  for (const candidate of paths) {
    try {
      accessSync(candidate, constants.R_OK);
      return true;
    } catch {
      // Missing or hidden inside sandbox mount namespace.
    }
  }
  return false;
}

function resolveHostHomeCandidates(currentHome: string = homedir()): string[] {
  const candidates = [currentHome];
  const normalized = currentHome.replace(/\/+$/, '');
  if (normalized.endsWith('/cairn-eval/work/home')) {
    const outerHome = dirname(dirname(dirname(normalized)));
    if (outerHome && outerHome !== normalized) {
      candidates.push(outerHome);
    }
  }
  return candidates;
}

export const realProbes: Required<IsolationProbes> = {
  noNewPrivs: () => readNoNewPrivs(),
  metadataReachable: () => isTcpReachable(),
  dockerSocketAccessible: () => isDockerSocketAccessible(),
  prodLoopbackReachable: () =>
    isTcpReachable(PROD_LOOPBACK_HOST, PROD_LOOPBACK_PORT, PROD_LOOPBACK_TIMEOUT_MS),
  hostConfigAccessible: () =>
    isPathReadable(resolveHostHomeCandidates().map((h) => join(h, HOST_ACCEPTANCE_ENV_REL))),
};

/**
 * When `SELF_USE_REQUIRE_SANDBOX` is set, verifies that all isolation probes pass;
 * throws `HarnessRefusal` naming every failed probe before any credential read or model call.
 */
export async function assertIsolatedWhenRequired(
  env: NodeJS.ProcessEnv = process.env,
  probes: IsolationProbes = realProbes,
): Promise<void> {
  if ((env[REQUIRE_SANDBOX_ENV]?.trim() ?? '') === '') return;
  const failures: string[] = [];
  if (!probes.noNewPrivs()) failures.push('NoNewPrivs is not 1');
  if (await probes.metadataReachable())
    failures.push(`metadata ${METADATA_HOST}:${METADATA_PORT} is reachable`);
  if (probes.dockerSocketAccessible()) failures.push('docker socket is accessible');
  if (probes.prodLoopbackReachable && (await probes.prodLoopbackReachable())) {
    failures.push(`prod server ${PROD_LOOPBACK_HOST}:${PROD_LOOPBACK_PORT} is reachable`);
  }
  if (probes.hostConfigAccessible?.()) {
    failures.push(`host config ~/${HOST_ACCEPTANCE_ENV_REL} is accessible`);
  }
  if (failures.length > 0) {
    throw new HarnessRefusal(
      `${REQUIRE_SANDBOX_ENV} is set but isolation checks failed: ${failures.join('; ')}`,
    );
  }
}
