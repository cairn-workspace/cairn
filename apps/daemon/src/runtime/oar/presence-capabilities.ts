import { antigravityRuntime, codexRuntime, devinRuntime } from '@botiverse/oar';
import {
  type AntigravityReport,
  type DevinReport,
  type MachineCapabilities,
  THINKING_LEVELS,
  type ThinkingLevel,
} from '@cairn/shared';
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
export type OarPresenceCapabilities = Pick<
  MachineCapabilities,
  'antigravity' | 'codexLogin' | 'devin'
>;

export interface OarPresenceCapabilitiesOptions {
  readonly antigravity?: SessionlessRuntime;
  readonly codex?: SessionlessRuntime;
  readonly devin?: SessionlessRuntime;
  readonly cacheTtlMs?: number;
  readonly probeTimeoutMs?: number;
  readonly now?: () => number;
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
  const mapped = effortLevels.filter((level): level is ThinkingLevel =>
    (THINKING_LEVELS as readonly string[]).includes(level),
  );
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
        const trimmed = rawAccount.trim().slice(0, MAX_ACCOUNT_NAME_LENGTH);
        if (trimmed !== '') accountName = trimmed;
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
  const mappedModels = models.kind === 'ok' ? mapModels(models.value) : undefined;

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
  const { installation, auth, models } = await probeGenericRuntime(runtime, timeoutMs);
  return mapAntigravityInventory({ installation, auth, models });
}

async function probeGenericRuntime(runtime: SessionlessRuntime, timeoutMs: number) {
  const ops = createAgySessionlessOperations(runtime);
  const [installation, auth, models] = await Promise.all([
    withTimeout(ops.installation(), timeoutMs, timedOutResult('installation')),
    withTimeout(ops.authStatus(), timeoutMs, timedOutResult('authStatus')),
    withTimeout(ops.listModels(), timeoutMs, timedOutResult('listModels')),
  ]);
  return { installation, auth, models };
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

  let cached: { value: OarPresenceCapabilities; expiresAt: number } | undefined;
  let inFlight: Promise<OarPresenceCapabilities> | undefined;
  let refreshTimer: ReturnType<typeof setTimeout> | undefined;

  const probeAll = async (): Promise<OarPresenceCapabilities> => {
    const [antigravity, codexSnap, devinSnap] = await Promise.all([
      probeAntigravity(antigravityRt, probeTimeoutMs),
      probeGenericRuntime(codexRt, probeTimeoutMs),
      probeGenericRuntime(devinRt, probeTimeoutMs),
    ]);
    return {
      antigravity,
      codexLogin: mapCodexLogin(codexSnap.installation, codexSnap.auth, now()),
      devin: mapDevinReport(devinSnap.installation, devinSnap.models),
    };
  };

  const scheduleRefresh = (): void => {
    if (cacheTtlMs <= 0) return;
    if (refreshTimer !== undefined) clearTimeout(refreshTimer);
    refreshTimer = setTimeout(() => {
      refreshTimer = undefined;
      void startProbe();
    }, cacheTtlMs);
    refreshTimer.unref?.();
  };

  const startProbe = (): Promise<OarPresenceCapabilities> => {
    if (inFlight !== undefined) return inFlight;
    const probe = probeAll().then(
      (value) => {
        cached = { value, expiresAt: now() + cacheTtlMs };
        return value;
      },
      () => {
        cached = { value: {}, expiresAt: now() + cacheTtlMs };
        return {};
      },
    );
    inFlight = probe.finally(() => {
      inFlight = undefined;
      scheduleRefresh();
    });
    return inFlight;
  };

  void startProbe();

  return async () => {
    if (cached !== undefined) {
      if (now() >= cached.expiresAt) void startProbe();
      return cached.value;
    }
    const probed = await withOarPresenceProbeGrace(startProbe());
    return probed ?? {};
  };
}
