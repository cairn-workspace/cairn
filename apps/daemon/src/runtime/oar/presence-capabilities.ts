import { antigravityRuntime, codexRuntime, devinRuntime } from '@botiverse/oar';
import {
  type AcpReport,
  type AntigravityReport,
  type DevinReport,
  type MachineCapabilities,
  type OarRuntimeInventoryEntry,
  THINKING_LEVELS,
  type ThinkingLevel,
} from '@cairn/shared';
import type { AcpAgentCatalogEntry } from '../acp/catalog.js';
import { acpPresenceReport } from '../acp/oar-client.js';
import {
  type AgySessionlessInventorySnapshot,
  type AuthStatusSummary,
  createAgySessionlessOperations,
  type InstallationSummary,
  type ModelSummary,
  type SessionlessOperation,
  type SessionlessResult,
  type SessionlessRuntime,
} from './sessionless.js';

export const DEFAULT_CAPABILITIES_CACHE_TTL_MS = 60_000;
export const OAR_PRESENCE_PROBE_GRACE_MS = 1_500;
const DEFAULT_PROBE_TIMEOUT_MS = 10_000;

const MAX_VERSION_LENGTH = 64;
const MAX_MODEL_TEXT_LENGTH = 256;
const MAX_ACCOUNT_NAME_LENGTH = 200;
const MAX_ANTIGRAVITY_MODELS = 500;
const MAX_DEVIN_MODELS = 500;
export type OarPresenceCapabilities = Pick<
  MachineCapabilities,
  'antigravity' | 'codexLogin' | 'devin' | 'acp' | 'runtimes'
>;

export interface OarPresenceCapabilitiesOptions {
  readonly antigravity?: SessionlessRuntime;
  readonly codex?: SessionlessRuntime;
  readonly devin?: SessionlessRuntime;
  /** The machine's configured ACP agents; absent or empty reports no `acp` capability. */
  readonly acp?: { catalog(): Promise<{ readonly agents: readonly AcpAgentCatalogEntry[] }> };
  /** Override for probing all 18 managed OAR runtimes; defaults to `probeAllManagedRuntimes`. */
  readonly probeRuntimes?: () => Promise<OarRuntimeInventoryEntry[]>;
  readonly cacheTtlMs?: number;
  readonly probeTimeoutMs?: number;
  readonly now?: () => number;
  readonly signal?: AbortSignal;
}

async function withTimeout<T>(promise: Promise<T>, timeoutMs: number, fallback: T): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([
      promise.catch(() => fallback),
      new Promise<T>((resolve) => {
        timer = setTimeout(() => resolve(fallback), timeoutMs);
        timer.unref?.();
      }),
    ]);
  } finally {
    if (timer !== undefined) clearTimeout(timer);
  }
}

function mapThinkingLevels(
  effortLevels: readonly string[] | undefined,
): ThinkingLevel[] | undefined {
  if (effortLevels === undefined || effortLevels.length === 0) return undefined;
  const seen = new Set<ThinkingLevel>();
  const mapped: ThinkingLevel[] = [];
  for (const level of effortLevels) {
    if ((THINKING_LEVELS as readonly string[]).includes(level)) {
      const thinkingLevel = level as ThinkingLevel;
      if (!seen.has(thinkingLevel)) {
        seen.add(thinkingLevel);
        mapped.push(thinkingLevel);
      }
    }
  }
  return mapped.length > 0 ? mapped : undefined;
}

function mapModels(
  models: readonly ModelSummary[],
  limit?: number,
): NonNullable<AntigravityReport['models']> {
  const mapped: NonNullable<AntigravityReport['models']> = [];
  const cap = limit ?? models.length;
  for (const model of models) {
    if (mapped.length >= cap) break;
    const id = model.id.trim().slice(0, MAX_MODEL_TEXT_LENGTH);
    if (id === '') continue;
    const rawName = (model.displayName ?? model.id).trim().slice(0, MAX_MODEL_TEXT_LENGTH);
    const name = rawName === '' ? id : rawName;
    const thinkingLevels = mapThinkingLevels(model.effortLevels);
    mapped.push({
      id,
      name,
      ...(thinkingLevels !== undefined ? { thinkingLevels } : {}),
    });
  }
  return mapped;
}

function boundedVersion(version: string | undefined): string | undefined {
  if (version === undefined) return undefined;
  const trimmed = version.trim().slice(0, MAX_VERSION_LENGTH);
  return trimmed === '' ? undefined : trimmed;
}

function mapAntigravityInventory(
  inventory: Pick<AgySessionlessInventorySnapshot, 'installation' | 'auth' | 'models'>,
): AntigravityReport {
  const installed =
    inventory.installation.kind === 'ok' && inventory.installation.value.kind === 'available';
  const version =
    installed && inventory.installation.kind === 'ok'
      ? boundedVersion(inventory.installation.value.version)
      : undefined;

  let authenticated: boolean | undefined;
  let accountName: string | undefined;
  if (inventory.auth.kind === 'ok') {
    if (inventory.auth.value.kind === 'logged_in') {
      authenticated = true;
      const rawAccount =
        inventory.auth.value.account?.displayName ?? inventory.auth.value.account?.email;
      if (rawAccount !== undefined) {
        const trimmed = rawAccount.trim();
        if (trimmed !== '' && !trimmed.includes('[REDACTED_')) {
          accountName = trimmed.slice(0, MAX_ACCOUNT_NAME_LENGTH);
        }
      }
    } else if (inventory.auth.value.kind === 'logged_out') {
      authenticated = false;
    }
  }

  const models =
    inventory.models.kind === 'ok'
      ? mapModels(inventory.models.value, MAX_ANTIGRAVITY_MODELS)
      : undefined;

  return {
    installed,
    ...(version !== undefined ? { version } : {}),
    ...(authenticated !== undefined ? { authenticated } : {}),
    ...(installed ? { source: 'local' as const } : {}),
    ...(accountName !== undefined ? { accountName } : {}),
    ...(models !== undefined ? { models } : {}),
  };
}

function mapCodexLogin(
  installation: SessionlessResult<InstallationSummary>,
  auth: SessionlessResult<AuthStatusSummary>,
  nowMs: number,
): NonNullable<MachineCapabilities['codexLogin']> {
  if (installation.kind === 'ok' && installation.value.kind === 'not_found') {
    return { state: 'absent' };
  }
  if (auth.kind === 'ok') {
    switch (auth.value.kind) {
      case 'logged_in': {
        const rawExpires = auth.value.account?.expiresAt;
        if (rawExpires !== undefined) {
          const parsedMs = Date.parse(rawExpires);
          if (Number.isFinite(parsedMs) && parsedMs >= 0) {
            const expiresAt = Math.trunc(parsedMs);
            return { state: expiresAt <= nowMs ? 'expired' : 'ok', expiresAt };
          }
        }
        return { state: 'ok' };
      }
      case 'logged_out':
        return { state: 'absent' };
      case 'unknown':
        return { state: 'unknown' };
    }
  }
  if (auth.kind === 'unsupported' && auth.code === 'not_found') {
    return { state: 'absent' };
  }
  return { state: 'unknown' };
}

function mapDevinReport(
  installation: SessionlessResult<InstallationSummary>,
  models: SessionlessResult<readonly ModelSummary[]>,
): DevinReport {
  const installed = installation.kind === 'ok' && installation.value.kind === 'available';
  const version =
    installed && installation.kind === 'ok'
      ? boundedVersion(installation.value.version)
      : undefined;
  const mappedModels = models.kind === 'ok' ? mapModels(models.value, MAX_DEVIN_MODELS) : undefined;

  return {
    installed,
    ...(version !== undefined ? { version } : {}),
    ...(mappedModels !== undefined ? { models: mappedModels } : {}),
  };
}

function timedOutResult(operation: SessionlessOperation) {
  return {
    kind: 'unavailable',
    operation,
    reason: 'probe timed out',
  } as const;
}

async function probeAntigravity(
  runtime: SessionlessRuntime,
  timeoutMs: number,
): Promise<AntigravityReport> {
  const ops = createAgySessionlessOperations(runtime);
  const [installation, auth, models] = await Promise.all([
    withTimeout(ops.installation(), timeoutMs, timedOutResult('installation')),
    withTimeout(ops.authStatus(), timeoutMs, timedOutResult('authStatus')),
    withTimeout(ops.listModels(), timeoutMs, timedOutResult('listModels')),
  ]);
  return mapAntigravityInventory({ installation, auth, models });
}

async function probeCodex(
  runtime: SessionlessRuntime,
  timeoutMs: number,
  now: () => number,
): Promise<NonNullable<MachineCapabilities['codexLogin']>> {
  const ops = createAgySessionlessOperations(runtime);
  const [installation, auth] = await Promise.all([
    withTimeout(ops.installation(), timeoutMs, timedOutResult('installation')),
    withTimeout(ops.authStatus(), timeoutMs, timedOutResult('authStatus')),
  ]);
  return mapCodexLogin(installation, auth, now());
}

async function probeDevin(runtime: SessionlessRuntime, timeoutMs: number): Promise<DevinReport> {
  const ops = createAgySessionlessOperations(runtime);
  const [installation, models] = await Promise.all([
    withTimeout(ops.installation(), timeoutMs, timedOutResult('installation')),
    withTimeout(ops.listModels(), timeoutMs, timedOutResult('listModels')),
  ]);
  return mapDevinReport(installation, models);
}

async function probeAcp(
  runtime: NonNullable<OarPresenceCapabilitiesOptions['acp']>,
  timeoutMs: number,
): Promise<AcpReport | undefined> {
  const snapshot = await withTimeout(runtime.catalog(), timeoutMs, undefined);
  if (snapshot === undefined || snapshot.agents.length === 0) return undefined;
  return acpPresenceReport(snapshot.agents);
}

export function withOarPresenceProbeGrace<T>(probe: Promise<T>): Promise<T | undefined> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const raced = Promise.race([
    probe,
    new Promise<undefined>((resolve) => {
      timer = setTimeout(() => resolve(undefined), OAR_PRESENCE_PROBE_GRACE_MS);
      timer.unref?.();
    }),
  ]);
  return raced.finally(() => {
    if (timer !== undefined) clearTimeout(timer);
  });
}

export function createOarPresenceCapabilitiesCollector(
  options: OarPresenceCapabilitiesOptions = {},
): () => Promise<OarPresenceCapabilities> {
  const antigravityRt = options.antigravity ?? antigravityRuntime;
  const codexRt = options.codex ?? codexRuntime;
  const devinRt = options.devin ?? devinRuntime;
  const cacheTtlMs = options.cacheTtlMs ?? DEFAULT_CAPABILITIES_CACHE_TTL_MS;
  const probeTimeoutMs = options.probeTimeoutMs ?? DEFAULT_PROBE_TIMEOUT_MS;
  const now = options.now ?? (() => Date.now());
  const signal = options.signal;

  let cached: { value: OarPresenceCapabilities; expiresAt: number } | undefined;
  let inFlight: Promise<OarPresenceCapabilities> | undefined;
  let cachedRuntimes: OarRuntimeInventoryEntry[] | undefined;
  let runtimesInFlight: Promise<void> | undefined;
  let refreshTimer: ReturnType<typeof setTimeout> | undefined;

  const clearRefreshTimer = (): void => {
    if (refreshTimer !== undefined) {
      clearTimeout(refreshTimer);
      refreshTimer = undefined;
    }
  };

  if (signal !== undefined && !signal.aborted) {
    signal.addEventListener('abort', clearRefreshTimer, { once: true });
  }

  const startRuntimesProbe = (): void => {
    if (options.probeRuntimes === undefined || signal?.aborted || runtimesInFlight !== undefined) {
      return;
    }
    const probeFn = options.probeRuntimes;
    runtimesInFlight = withTimeout<OarRuntimeInventoryEntry[] | undefined>(
      probeFn(),
      probeTimeoutMs,
      undefined,
    )
      .then((runtimes) => {
        if (runtimes !== undefined && runtimes.length > 0) {
          cachedRuntimes = runtimes;
          if (cached !== undefined) {
            cached = { ...cached, value: { ...cached.value, runtimes } };
          }
        }
      })
      .finally(() => {
        runtimesInFlight = undefined;
      });
  };

  const probeAll = async (): Promise<OarPresenceCapabilities> => {
    startRuntimesProbe();
    const [antigravity, codexLogin, devin, acp] = await Promise.all([
      probeAntigravity(antigravityRt, probeTimeoutMs),
      probeCodex(codexRt, probeTimeoutMs, now),
      probeDevin(devinRt, probeTimeoutMs),
      options.acp === undefined ? undefined : probeAcp(options.acp, probeTimeoutMs),
    ]);
    return {
      antigravity,
      codexLogin,
      devin,
      ...(acp !== undefined ? { acp } : {}),
      ...(cachedRuntimes !== undefined && cachedRuntimes.length > 0
        ? { runtimes: cachedRuntimes }
        : {}),
    };
  };

  const scheduleRefresh = (): void => {
    if (cacheTtlMs <= 0 || signal?.aborted) return;
    clearRefreshTimer();
    refreshTimer = setTimeout(() => {
      refreshTimer = undefined;
      if (signal?.aborted) return;
      void startProbe();
    }, cacheTtlMs);
    refreshTimer.unref?.();
  };

  const startProbe = (): Promise<OarPresenceCapabilities> => {
    if (signal?.aborted) return Promise.resolve(cached?.value ?? {});
    if (inFlight !== undefined) return inFlight;
    const probe = probeAll().then(
      (value) => {
        cached = { value, expiresAt: now() + cacheTtlMs };
        return value;
      },
      () => {
        const value = cached?.value ?? {};
        cached = { value, expiresAt: now() + cacheTtlMs };
        return value;
      },
    );
    inFlight = probe.finally(() => {
      inFlight = undefined;
      scheduleRefresh();
    });
    return inFlight;
  };

  if (!signal?.aborted) void startProbe();

  return async () => {
    if (cached !== undefined) {
      if (!signal?.aborted && now() >= cached.expiresAt) void startProbe();
      return cached.value;
    }
    if (signal?.aborted) return {};
    const probed = await withOarPresenceProbeGrace(startProbe());
    return probed ?? {};
  };
}
