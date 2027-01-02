import { sleep } from '@cairn/shared';
import { collectLegacyHostKeys, probeHostIdentity } from '@cairn/shared/host-identity';
import { ensureDeviceKey } from '@cairn/shared/runner-credential';
import { MachineApiError, MachineClient } from '../../machine/client.js';
import type { DaemonConfig } from '../../machine/config.js';
import { RunnerCredential } from '../../machine/credential.js';
import { enrollThroughBrowser, RetryableEnrollmentError } from '../../machine/enroll.js';
import type { DaemonLogger } from '../../machine/log.js';
import { loadMachineJson, type StatePaths, saveMachineJson } from '../../machine/state.js';
import { DAEMON_VERSION } from '../../machine/version.js';

const ENROLL_BACKOFF_CAP_MS = 60_000;
const ENROLL_BACKOFF_BASE_MS = 1_000;

type MachineJson = NonNullable<ReturnType<typeof loadMachineJson>>;

export interface AuthenticatedMachineClient {
  readonly machineId: string;
  readonly serverUrl: string;
  readonly authHeader: () => string;
  readonly client: MachineClient;
  readonly stop: () => void;
}

async function interruptibleSleep(ms: number, signal: AbortSignal): Promise<void> {
  if (signal.aborted) return;
  await Promise.race([
    sleep(ms),
    new Promise<void>((resolve) => {
      if (signal.aborted) resolve();
      else signal.addEventListener('abort', () => resolve(), { once: true });
    }),
  ]);
}

function retryableEnrollmentFailure(error: unknown): { signature: string; message: string } | null {
  if (error instanceof RetryableEnrollmentError) {
    return { signature: `local:${error.message}`, message: error.message };
  }
  if (error instanceof MachineApiError) {
    if (![401, 403, 409, 429].includes(error.status) && error.status < 500) return null;
    return {
      signature: `api:${error.status}:${error.body}`,
      message: `enrollment refused or unavailable (${error.status})`,
    };
  }
  if (error instanceof TypeError && error.message === 'fetch failed') {
    return {
      signature: 'network:fetch failed',
      message: 'enrollment unreachable: fetch failed',
    };
  }
  return null;
}

async function retryEnrollment<T>(
  enroll: () => Promise<T>,
  options: {
    readonly log: (line: string) => void;
    readonly signal: AbortSignal;
  },
): Promise<T> {
  let backoff = ENROLL_BACKOFF_BASE_MS;
  let lastSignature: string | undefined;
  for (;;) {
    try {
      return await enroll();
    } catch (error) {
      if (options.signal.aborted) throw new Error('runner stopped during enrollment');
      const failure = retryableEnrollmentFailure(error);
      if (failure === null) throw error;
      if (failure.signature !== lastSignature) {
        options.log(`${failure.message}; retrying until it is accepted`);
        lastSignature = failure.signature;
      }
      await interruptibleSleep(backoff, options.signal);
      backoff = Math.min(backoff * 2, ENROLL_BACKOFF_CAP_MS);
    }
  }
}

async function enrollMachineIfNeeded(options: {
  readonly config: DaemonConfig;
  readonly paths: StatePaths;
  readonly logger: DaemonLogger;
  readonly signal: AbortSignal;
  readonly client: MachineClient;
}): Promise<MachineJson> {
  const existing = loadMachineJson(options.paths);
  if (existing !== null) return existing;
  const host = probeHostIdentity(options.paths.home);
  const hostKey = host?.hostKey;
  const legacyHostKeys = collectLegacyHostKeys(hostKey, host?.legacyHostKeys ?? []);
  const retry = {
    log: (line: string) => options.logger.machine(line),
    signal: options.signal,
  };
  if (options.config.apiKey !== undefined && options.config.teamId !== undefined) {
    const apiKey = options.config.apiKey;
    const teamId = options.config.teamId;
    const enrolled = await retryEnrollment(async () => {
      const proof = await options.client.deviceProof?.(ensureDeviceKey(options.paths.home));
      return options.client.enroll({
        apiKey,
        teamId,
        name: options.config.name,
        cliVersion: DAEMON_VERSION,
        ...(proof ?? {}),
        ...(hostKey !== undefined ? { hostKey } : {}),
        ...(legacyHostKeys.length > 0 ? { legacyHostKeys } : {}),
      });
    }, retry);
    const machineJson: MachineJson = {
      machineId: enrolled.machineId,
      token: enrolled.token,
      teamId: enrolled.teamId,
      serverUrl: enrolled.serverUrl,
      ...(enrolled.fallbackServerUrls !== undefined && enrolled.fallbackServerUrls.length > 0
        ? { fallbackServerUrls: enrolled.fallbackServerUrls }
        : {}),
      ...(hostKey !== undefined ? { hostKey } : {}),
    };
    saveMachineJson(options.paths, machineJson);
    options.logger.raw(`Enrolled in team ${machineJson.teamId} (machine ${machineJson.machineId})`);
    return machineJson;
  }
  if (options.config.apiKey !== undefined) {
    options.logger.machine(
      'the API key is not used without --team <id>; approve this computer in the browser instead',
    );
  }
  const enrolled = await retryEnrollment(
    () =>
      enrollThroughBrowser(
        options.client,
        options.paths,
        options.config.serverUrl,
        options.config.name,
        {
          now: () => Date.now(),
          sleep: (ms) => interruptibleSleep(ms, options.signal),
          log: (line) => options.logger.raw(line),
          stop: options.signal,
        },
        hostKey,
        legacyHostKeys,
      ),
    retry,
  );
  const machineJson: MachineJson = {
    machineId: enrolled.machineId,
    token: enrolled.token,
    teamId: enrolled.teamId,
    serverUrl: enrolled.serverUrl,
    ...(enrolled.fallbackServerUrls !== undefined && enrolled.fallbackServerUrls.length > 0
      ? { fallbackServerUrls: enrolled.fallbackServerUrls }
      : {}),
    ...(hostKey !== undefined ? { hostKey } : {}),
  };
  options.logger.raw(`Enrolled in team ${machineJson.teamId} (machine ${machineJson.machineId})`);
  return machineJson;
}

export async function authenticatedMachineClient(options: {
  readonly config: DaemonConfig;
  readonly paths: StatePaths;
  readonly logger: DaemonLogger;
  readonly signal: AbortSignal;
  readonly fetchImpl?: typeof fetch;
}): Promise<AuthenticatedMachineClient> {
  const saved = loadMachineJson(options.paths);
  const initialFallbacks = saved?.fallbackServerUrls ?? options.config.fallbackServerUrls;
  const credential = new RunnerCredential({
    paths: options.paths,
    fetchImpl: options.fetchImpl ?? fetch,
    log: (line) => options.logger.machine(line),
  });
  let switchedServerUrl: string | undefined;
  const client = new MachineClient({
    serverUrl: options.config.serverUrl,
    ...(initialFallbacks !== undefined && initialFallbacks.length > 0
      ? { fallbackServerUrls: initialFallbacks }
      : {}),
    onServerUrlChange: (nextUrl) => {
      switchedServerUrl = nextUrl;
      credential.setOrigin(nextUrl);
      options.logger.machine(`switched server route to ${nextUrl}`);
    },
    getToken: () => credential.bearer(),
    fetchImpl: credential.fetch,
    onUnauthorized: () => credential.refresh(),
  });
  const machineJson = await credential.start(await enrollMachineIfNeeded({ ...options, client }));
  client.setFallbackServerUrls(machineJson.fallbackServerUrls ?? options.config.fallbackServerUrls);
  return {
    machineId: machineJson.machineId,
    serverUrl: switchedServerUrl ?? machineJson.serverUrl,
    authHeader: () => credential.authorization(),
    client,
    stop: () => credential.stop(),
  };
}
