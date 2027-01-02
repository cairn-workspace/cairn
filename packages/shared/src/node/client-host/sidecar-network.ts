import { hostname } from 'node:os';
import { isRecord } from '../../protocol/record.js';
import { stripTrailingSlashes } from '../../tools/text.js';
import type {
  HealthCheckResult,
  RemoteHostProbeResult,
  RunnerEnrollResult,
  SidecarClockAdapter,
  SidecarFsAdapter,
  SidecarHttpAdapter,
} from './sidecar-types.js';
import {
  formatErrorMessage,
  pathLibForPlatform,
  resolvePlatform,
  tryReadJson,
  warnSidecar,
} from './sidecar-utils.js';

const DEFAULT_HEALTH_MAX_ATTEMPTS = 80;
const DEFAULT_HEALTH_INTERVAL_MS = 250;
const DEFAULT_HEALTH_TIMEOUT_MS = 2_000;
const DEFAULT_REMOTE_PROBE_TIMEOUT_MS = 4_000;
const DEFAULT_ENROLL_TIMEOUT_MS = 3_000;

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
