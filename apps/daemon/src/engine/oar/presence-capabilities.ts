import { readdirSync, rmSync, statSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  type AvailableInstallation,
  antigravityRuntime,
  codexRuntime,
  defaultRuntimeProbeTimeoutMs,
  devinRuntime,
  discoverRuntimeSkills,
  ensureStandardCliPathsInEnv,
  type InstallationSnapshot,
  isCoreStartupCatalogRuntime,
  OAR_HARNESS_RUNTIME_IDS,
  probeEnvScopeKeyFromEnv,
  probeSafeEnv,
  type Runtime,
  resolveOarHarnessRuntime,
  singleFlightRuntimeProbe,
} from '@cairn/oar-runtime';
import { type AcpAgentCatalogEntry, acpPresenceReport } from '@cairn/oar-runtime/acp';
import {
  type AcpReport,
  type AntigravityReport,
  type DevinReport,
  isAccountVendor,
  isFreeModel,
  isRunnerOnlyAccountVendor,
  type MachineCapabilities,
  type ManagedInstallRuntime,
  normalizeModelDisplayName,
  type OarRuntimeInventoryEntry,
  reportedThinking,
} from '@cairn/shared';
import { computeBinaryFingerprint, type ProviderCatalogCache } from './provider-catalog-cache.js';
import {
  createProviderDiscoveryState,
  formatProbeError as formatError,
  withAbortableProbeTimeout as withAbortableTimeout,
} from './provider-refresh-schedule.js';
import {
  type AgySessionlessInventorySnapshot,
  type AuthStatusSummary,
  type InstallationSummary,
  type ModelSummary,
  type SessionlessOperation,
  type SessionlessResult,
  type SessionlessRuntime,
  summarizeInstallation,
} from './sessionless.js';

export const DEFAULT_CAPABILITIES_CACHE_TTL_MS = Number.POSITIVE_INFINITY;
export const OAR_PRESENCE_PROBE_GRACE_MS = 1_500;
const DEFAULT_INCOMPLETE_PROBE_RETRY_DELAYS_MS = [15_000, 60_000, 300_000, 900_000];
const PROBE_SPAWN_WINDOW_MS = 3_600_000;
const OVERLAY_DIR_PREFIX = 'cairn-overlay-';
const DEFAULT_STALE_OVERLAY_MAX_AGE_MS = 10 * 60_000;

const MAX_VERSION_LENGTH = 64;
const MAX_MODEL_TEXT_LENGTH = 256;
const MAX_ACCOUNT_NAME_LENGTH = 200;
const MAX_ANTIGRAVITY_MODELS = 500;
const MAX_DEVIN_MODELS = 500;
export type OarPresenceCapabilities = Pick<
  MachineCapabilities,
  'antigravity' | 'codexLogin' | 'devin' | 'acp' | 'runtimes' | 'probeSpawnsLastHour'
> & {
  readonly skills?: MachineCapabilities['skills'];
};

export interface OarPresenceCapabilitiesOptions {
  readonly antigravity?: SessionlessRuntime;
  readonly codex?: SessionlessRuntime;
  readonly devin?: SessionlessRuntime;
  readonly skillRuntimes?: readonly Pick<Runtime, 'id' | 'installation' | 'skills'>[];
  /** The machine's configured ACP agents; absent or empty reports no `acp` capability. */
  readonly acp?: {
    catalog(): Promise<{ readonly agents: readonly AcpAgentCatalogEntry[] }>;
    invalidate?(agentId?: string): void;
  };
  readonly probeRuntimes?: () => Promise<OarRuntimeInventoryEntry[]>;
  readonly probeOneRuntime?: (runtimeId: string) => Promise<OarRuntimeInventoryEntry | undefined>;
  readonly catalogCache?: ProviderCatalogCache;
  readonly resolveRuntimeBinary?: (runtimeId: string) => string | undefined;
  readonly refreshIntervalMs?: number;
  readonly envForRuntime?: (runtimeId: string) => Record<string, string> | undefined;
  readonly cacheTtlMs?: number;
  readonly probeTimeoutMs?: number;
  readonly runtimesProbeTimeoutMs?: number;
  readonly incompleteProbeRetryDelaysMs?: readonly number[];
  readonly onRuntimesUpdate?: () => void;
  readonly now?: () => number;
  readonly signal?: AbortSignal;
  readonly log?: (line: string) => void;
}

function isOnDemandWithoutModels(entry: OarRuntimeInventoryEntry): boolean {
  if (isAccountVendor(entry.runtime) && isRunnerOnlyAccountVendor(entry.runtime)) return true;
  return !isCoreStartupCatalogRuntime(entry.runtime as ManagedInstallRuntime);
}

function isUnsupportedAuthUnknown(entry: OarRuntimeInventoryEntry): boolean {
  return (
    entry.authState === 'unknown' &&
    typeof entry.reason === 'string' &&
    entry.reason.toLowerCase().includes('unsupported')
  );
}

export function incompleteRuntimeIds(value: OarPresenceCapabilities): string[] {
  const ids = new Set<string>();
  for (const e of value.runtimes ?? []) {
    const incomplete =
      e.installState === 'failed' ||
      (e.installState === 'available' &&
        ((e.authState === 'unknown' && !isUnsupportedAuthUnknown(e)) ||
          (e.authState === 'logged_in' && e.models === undefined && !isOnDemandWithoutModels(e))));
    if (incomplete) ids.add(e.runtime);
  }
  return [...ids].sort();
}

export function presenceProbeIncomplete(value: OarPresenceCapabilities): boolean {
  const agy = value.antigravity;
  if (agy?.installed === true && agy.authenticated === undefined) return true;
  return incompleteRuntimeIds(value).length > 0;
}

function deriveAntigravityFromInventory(
  entry: OarRuntimeInventoryEntry | undefined,
): AntigravityReport {
  if (entry === undefined || entry.installState !== 'available') {
    return { installed: false };
  }
  const version = boundedVersion(entry.version);
  const authenticated =
    entry.authState === 'logged_in' ? true : entry.authState === 'logged_out' ? false : undefined;
  return {
    installed: true,
    ...(version !== undefined ? { version } : {}),
    ...(authenticated !== undefined ? { authenticated } : {}),
    source: 'local',
    ...(entry.models !== undefined
      ? { models: entry.models.slice(0, MAX_ANTIGRAVITY_MODELS) }
      : {}),
  };
}

function deriveCodexLoginFromInventory(
  entry: OarRuntimeInventoryEntry | undefined,
): NonNullable<MachineCapabilities['codexLogin']> {
  if (entry === undefined || entry.installState === 'not_found') {
    return { state: 'absent' };
  }
  if (entry.authState === 'logged_in') return { state: 'ok' };
  if (entry.authState === 'logged_out') return { state: 'absent' };
  return { state: 'unknown' };
}

function deriveDevinFromInventory(entry: OarRuntimeInventoryEntry | undefined): DevinReport {
  if (entry === undefined || entry.installState !== 'available') {
    return { installed: false };
  }
  const version = boundedVersion(entry.version);
  return {
    installed: true,
    ...(version !== undefined ? { version } : {}),
    ...(entry.models !== undefined ? { models: entry.models.slice(0, MAX_DEVIN_MODELS) } : {}),
  };
}

function hasHydratedCoreEntries(
  runtimes: readonly OarRuntimeInventoryEntry[] | undefined,
): boolean {
  if (runtimes === undefined || runtimes.length === 0) return false;
  const ids = new Set(runtimes.map((e) => e.runtime));
  return ids.has('antigravity') && ids.has('codex') && ids.has('devin');
}

export type OarPresenceCapabilitiesCollector = (() => Promise<OarPresenceCapabilities>) & {
  readonly refresh: () => Promise<OarPresenceCapabilities>;
  readonly probeSpawnsLastHour: () => number;
};

export function cleanupStaleOverlayDirs(
  baseDir: string = tmpdir(),
  maxAgeMs: number = DEFAULT_STALE_OVERLAY_MAX_AGE_MS,
  nowMs: number = Date.now(),
): number {
  let removed = 0;
  try {
    for (const entry of readdirSync(baseDir)) {
      if (!entry.startsWith(OVERLAY_DIR_PREFIX)) continue;
      const fullPath = join(baseDir, entry);
      try {
        const st = statSync(fullPath);
        if (!st.isDirectory()) continue;
        if (maxAgeMs <= 0 || nowMs - st.mtimeMs >= maxAgeMs) {
          rmSync(fullPath, { recursive: true, force: true });
          removed += 1;
        }
      } catch {}
    }
  } catch {
    return removed;
  }
  return removed;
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
    const free = isFreeModel(id, model.displayName, model);
    const name =
      normalizeModelDisplayName(id, model.displayName, model).slice(0, MAX_MODEL_TEXT_LENGTH) || id;
    mapped.push({
      id,
      name,
      ...(free ? { free: true as const } : {}),
      ...reportedThinking(model),
    });
  }
  return mapped;
}

function boundedVersion(version: string | undefined): string | undefined {
  if (version === undefined) return undefined;
  const trimmed = version.trim().slice(0, MAX_VERSION_LENGTH);
  return trimmed === '' ? undefined : trimmed;
}

const EMAIL_RE = /[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}/u;
const PATH_RE = /(?<![A-Za-z0-9._-])(?:\/(?:Users|home|root)\/[^\s"'`)]*|[A-Za-z]:\\[^\s"'`)]*)/u;

function isSafeAccountDisplayName(value: string): boolean {
  return !value.includes('[REDACTED_') && !EMAIL_RE.test(value) && !PATH_RE.test(value);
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
        if (trimmed !== '' && isSafeAccountDisplayName(trimmed)) {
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

function unsupportedResult(operation: SessionlessOperation, code?: string) {
  return {
    kind: 'unsupported',
    operation,
    reason: 'unsupported',
    ...(code !== undefined ? { code } : {}),
  } as const;
}

interface ProbeCtx {
  readonly timeoutMs: number;
  readonly recordSpawn: () => void;
  readonly log: (line: string) => void;
  readonly signal?: AbortSignal;
  readonly forceRefresh?: boolean;
  readonly envForRuntime?: (runtimeId: string) => Record<string, string> | undefined;
  readonly catalogCache?: ProviderCatalogCache;
}

function probeEnvScopeKey(
  env: Record<string, string> | undefined,
  runtimeId?: string,
  platform: NodeJS.Platform = process.platform,
): string | undefined {
  return probeEnvScopeKeyFromEnv(env, runtimeId, platform);
}

async function resolveOnceInstallation(
  runtime: SessionlessRuntime,
  runtimeId: string,
  ctx: ProbeCtx,
): Promise<{
  readonly raw: InstallationSnapshot | undefined;
  readonly summary: SessionlessResult<InstallationSummary>;
}> {
  const installFn = runtime.installation;
  if (typeof installFn !== 'function') {
    return { raw: undefined, summary: unsupportedResult('installation') };
  }
  ctx.recordSpawn();
  const raw = await withAbortableTimeout<InstallationSnapshot>(
    async () =>
      await singleFlightRuntimeProbe(
        runtime,
        'installation',
        () => installFn({ timeoutMs: ctx.timeoutMs }),
        {
          forceRefresh: ctx.forceRefresh,
          maxInFlightMs: ctx.timeoutMs,
        },
      ),
    ctx.timeoutMs,
    ctx.signal,
    (error) => ctx.log(`presence ${runtimeId} installation probe failed: ${formatError(error)}`),
  );
  if (raw === undefined) {
    return { raw: undefined, summary: timedOutResult('installation') };
  }
  return {
    raw,
    summary: { kind: 'ok', value: summarizeInstallation(raw, runtimeId) },
  };
}

async function probeAuthWithInstallation(
  runtime: SessionlessRuntime,
  inst: AvailableInstallation,
  ctx: ProbeCtx,
  env?: Record<string, string>,
): Promise<SessionlessResult<AuthStatusSummary>> {
  if (typeof runtime.authStatus !== 'function') {
    return unsupportedResult('authStatus');
  }
  ctx.recordSpawn();
  const scopeKey = probeEnvScopeKey(env, runtime.id);
  const raw = await withAbortableTimeout(
    async (signal) =>
      await singleFlightRuntimeProbe(
        runtime,
        'authStatus',
        () =>
          (
            runtime.authStatus as (
              installation: AvailableInstallation,
              options?: { signal?: AbortSignal; env?: Record<string, string>; timeoutMs?: number },
            ) => Promise<unknown>
          )(inst, { signal, timeoutMs: ctx.timeoutMs, env: probeSafeEnv(runtime.id ?? '', env) }),
        {
          forceRefresh: ctx.forceRefresh,
          maxInFlightMs: ctx.timeoutMs,
          ...(scopeKey !== undefined ? { scopeKey } : {}),
        },
      ),
    ctx.timeoutMs,
    ctx.signal,
    (error) => ctx.log(`presence authStatus probe failed: ${formatError(error)}`),
  );
  if (raw === undefined || typeof raw !== 'object' || raw === null || !('kind' in raw)) {
    return timedOutResult('authStatus');
  }
  const status = raw as {
    kind: string;
    source?: string;
    account?: { email?: string; displayName?: string; expiresAt?: string };
  };
  if (status.kind === 'logged_in') {
    return {
      kind: 'ok',
      value: {
        kind: 'logged_in',
        source: status.source ?? 'cli',
        ...(status.account !== undefined ? { account: status.account } : {}),
      },
    };
  }
  if (status.kind === 'logged_out') {
    return {
      kind: 'ok',
      value: {
        kind: 'logged_out',
        source: status.source ?? 'cli',
      },
    };
  }
  return { kind: 'ok', value: { kind: 'unknown' } };
}

async function probeModelsWithInstallation(
  runtime: SessionlessRuntime,
  inst: AvailableInstallation,
  ctx: ProbeCtx,
  env?: Record<string, string>,
): Promise<SessionlessResult<readonly ModelSummary[]>> {
  if (typeof runtime.listModels !== 'function') {
    return unsupportedResult('listModels');
  }
  ctx.recordSpawn();
  const scopeKey = probeEnvScopeKey(env, runtime.id);
  const raw = await withAbortableTimeout(
    async (signal) =>
      await singleFlightRuntimeProbe(
        runtime,
        'listModels',
        () =>
          (
            runtime.listModels as (
              installation: AvailableInstallation,
              options?: { signal?: AbortSignal; env?: Record<string, string>; timeoutMs?: number },
            ) => Promise<unknown>
          )(inst, { signal, timeoutMs: ctx.timeoutMs, env: probeSafeEnv(runtime.id ?? '', env) }),
        {
          forceRefresh: ctx.forceRefresh,
          maxInFlightMs: ctx.timeoutMs,
          ...(scopeKey !== undefined ? { scopeKey } : {}),
        },
      ),
    ctx.timeoutMs,
    ctx.signal,
    (error) => ctx.log(`presence listModels probe failed: ${formatError(error)}`),
  );
  if (raw === undefined || typeof raw !== 'object' || raw === null) {
    return timedOutResult('listModels');
  }
  const list = raw as { kind?: string; models?: readonly ModelSummary[] };
  if (list.kind === 'ok' && Array.isArray(list.models)) {
    return { kind: 'ok', value: list.models };
  }
  return timedOutResult('listModels');
}

async function probeAntigravity(
  runtime: SessionlessRuntime,
  ctx: ProbeCtx,
  prev?: AntigravityReport,
): Promise<AntigravityReport> {
  const { raw, summary: installation } = await resolveOnceInstallation(runtime, 'antigravity', ctx);
  if (raw === undefined || raw.kind !== 'available') {
    return mapAntigravityInventory({
      installation,
      auth: unsupportedResult('authStatus', 'not_found'),
      models: unsupportedResult('listModels', 'not_found'),
    });
  }
  const env = ctx.envForRuntime?.('antigravity');
  const command = raw.via === 'executable' ? raw.command : undefined;
  const version = raw.via === 'executable' ? raw.version : undefined;
  const fingerprint =
    ctx.catalogCache !== undefined ? computeBinaryFingerprint(command, version) : undefined;
  const cachedEntry =
    fingerprint !== undefined ? ctx.catalogCache?.get('antigravity', fingerprint) : undefined;
  const diskCachedModels =
    cachedEntry?.models !== undefined && cachedEntry.models.length > 0
      ? cachedEntry.models
      : undefined;
  const toModelSummaries = (items: NonNullable<typeof diskCachedModels>): readonly ModelSummary[] =>
    items.map((m) => ({
      id: m.id,
      displayName: m.name,
      ...(m.thinkingLevels !== undefined ? { effortLevels: m.thinkingLevels } : {}),
      ...(m.thinkingDefault !== undefined ? { defaultEffort: m.thinkingDefault } : {}),
      ...(m.thinkingUnknown === true ? { effortUnavailableReason: 'cached' } : {}),
    }));
  const cachedModels = !ctx.forceRefresh ? diskCachedModels : undefined;
  const [auth, models] = await Promise.all([
    probeAuthWithInstallation(runtime, raw, ctx, env),
    cachedModels !== undefined
      ? Promise.resolve<SessionlessResult<readonly ModelSummary[]>>({
          kind: 'ok',
          value: toModelSummaries(cachedModels),
        })
      : probeModelsWithInstallation(runtime, raw, ctx, env),
  ]);
  const report = mapAntigravityInventory({ installation, auth, models });
  if (
    models.kind === 'unavailable' &&
    report.installed &&
    report.authenticated !== false &&
    report.models === undefined
  ) {
    if (
      prev?.models !== undefined &&
      prev.models.length > 0 &&
      (prev.accountName == null ||
        report.accountName == null ||
        prev.accountName === report.accountName)
    ) {
      return { ...report, models: prev.models };
    }
    if (diskCachedModels !== undefined) {
      return mapAntigravityInventory({
        installation,
        auth,
        models: { kind: 'ok', value: toModelSummaries(diskCachedModels) },
      });
    }
  }
  return report;
}

async function probeCodex(
  runtime: SessionlessRuntime,
  now: () => number,
  ctx: ProbeCtx,
): Promise<NonNullable<MachineCapabilities['codexLogin']>> {
  const { raw, summary: installation } = await resolveOnceInstallation(runtime, 'codex', ctx);
  if (raw === undefined || raw.kind !== 'available') {
    const authFallback =
      raw !== undefined && raw.kind === 'not_found'
        ? unsupportedResult('authStatus', 'not_found')
        : timedOutResult('authStatus');
    return mapCodexLogin(installation, authFallback, now());
  }
  const env = ctx.envForRuntime?.('codex');
  const auth = await probeAuthWithInstallation(runtime, raw, ctx, env);
  return mapCodexLogin(installation, auth, now());
}

async function probeDevin(
  runtime: SessionlessRuntime,
  ctx: ProbeCtx,
  prev?: DevinReport,
): Promise<DevinReport> {
  const { raw, summary: installation } = await resolveOnceInstallation(runtime, 'devin', ctx);
  if (raw === undefined || raw.kind !== 'available') {
    return mapDevinReport(installation, unsupportedResult('listModels', 'not_found'));
  }
  const env = ctx.envForRuntime?.('devin');
  const models = await probeModelsWithInstallation(runtime, raw, ctx, env);
  const report = mapDevinReport(installation, models);
  if (
    models.kind === 'unavailable' &&
    report.installed &&
    report.models === undefined &&
    prev?.models !== undefined &&
    prev.models.length > 0
  ) {
    return { ...report, models: prev.models };
  }
  return report;
}

export function mergeAcpReportPreservingLastGood(
  prev: AcpReport | undefined,
  next: AcpReport,
): AcpReport {
  if (!prev || prev.agents.length === 0) return next;
  const prevById = new Map(prev.agents.map((a) => [a.id, a]));
  return {
    agents: next.agents.map((agent) => {
      if (agent.status !== 'unavailable') return agent;
      if (agent.authState === 'not_logged_in' || agent.authState === 'keychain_locked') {
        return agent;
      }
      const prior = prevById.get(agent.id);
      if (prior && prior.status === 'available' && (prior.models?.length ?? 0) > 0) {
        return prior;
      }
      return agent;
    }),
  };
}

async function probeAcp(
  runtime: NonNullable<OarPresenceCapabilitiesOptions['acp']>,
  ctx: ProbeCtx,
  prev?: AcpReport,
): Promise<AcpReport | undefined> {
  ctx.recordSpawn();
  if (ctx.forceRefresh) runtime.invalidate?.();
  const snapshot = await withAbortableTimeout(
    () => runtime.catalog(),
    ctx.timeoutMs,
    ctx.signal,
    (error) => ctx.log(`presence acp catalog probe failed: ${formatError(error)}`),
  );
  if (!snapshot) return prev;
  if (snapshot.agents.length === 0) return undefined;
  return mergeAcpReportPreservingLastGood(prev, acpPresenceReport(snapshot.agents));
}

async function probeInstalledSkills(
  runtimes: readonly Pick<Runtime, 'id' | 'installation' | 'skills'>[],
  ctx: ProbeCtx,
): Promise<string[] | undefined> {
  if (runtimes.length === 0) return undefined;
  const targets: Array<{
    readonly runtime: Pick<Runtime, 'id' | 'skills'>;
    readonly installation: AvailableInstallation;
  }> = [];
  await Promise.all(
    runtimes.map(async (runtime) => {
      const getInstall = runtime.installation;
      if (typeof runtime.skills !== 'function' || typeof getInstall !== 'function') return;
      const inst = await withAbortableTimeout(
        async () =>
          await singleFlightRuntimeProbe(runtime, 'installation', () => getInstall(), {
            forceRefresh: ctx.forceRefresh,
            maxInFlightMs: ctx.timeoutMs,
          }),
        ctx.timeoutMs,
        ctx.signal,
      );
      if (inst && typeof inst === 'object' && 'kind' in inst && inst.kind === 'available') {
        targets.push({ runtime, installation: inst as AvailableInstallation });
      }
    }),
  );
  if (targets.length === 0) return [];
  const discovered = await withAbortableTimeout(
    async () => await discoverRuntimeSkills(targets, { timeoutMs: ctx.timeoutMs }),
    ctx.timeoutMs,
    ctx.signal,
  );
  return discovered ? [...discovered.names] : undefined;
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
): OarPresenceCapabilitiesCollector {
  const antigravityRt = options.antigravity ?? antigravityRuntime;
  const codexRt = options.codex ?? codexRuntime;
  const devinRt = options.devin ?? devinRuntime;
  const skillRuntimes: readonly Pick<Runtime, 'id' | 'installation' | 'skills'>[] =
    options.skillRuntimes ??
    (options.antigravity === undefined && options.codex === undefined && options.devin === undefined
      ? OAR_HARNESS_RUNTIME_IDS.filter((id) => id !== 'pi')
          .map((id) => resolveOarHarnessRuntime(id))
          .filter((rt) => typeof rt.skills === 'function')
      : []);
  const cacheTtlMs = options.cacheTtlMs ?? DEFAULT_CAPABILITIES_CACHE_TTL_MS;
  const hasFiniteTtl = Number.isFinite(cacheTtlMs) && cacheTtlMs > 0;
  const probeTimeoutMs = options.probeTimeoutMs ?? defaultRuntimeProbeTimeoutMs();
  const runtimesProbeTimeoutMs = options.runtimesProbeTimeoutMs ?? probeTimeoutMs * 3;
  const now = options.now ?? (() => Date.now());
  const signal = options.signal;
  const log = options.log ?? (() => {});

  let cached: { value: OarPresenceCapabilities; expiresAt: number } | undefined;
  let inFlight: Promise<OarPresenceCapabilities> | undefined;
  const probeOneOpt = options.probeOneRuntime;
  const discovery = createProviderDiscoveryState({
    ...(options.catalogCache ? { catalogCache: options.catalogCache } : {}),
    ...(options.resolveRuntimeBinary ? { resolveRuntimeBinary: options.resolveRuntimeBinary } : {}),
    ...(options.refreshIntervalMs !== undefined
      ? { refreshIntervalMs: options.refreshIntervalMs }
      : {}),
    ...(probeOneOpt
      ? {
          probeOneRuntime: (id) =>
            withAbortableTimeout(
              () => probeOneOpt(id),
              probeTimeoutMs,
              signal,
              (e) => log(`presence ${id} refresh failed: ${formatError(e)}`),
            ),
        }
      : {}),
    now,
    ...(signal ? { signal } : {}),
    log,
    onUpdate: (runtimes) => {
      cachedRuntimes = runtimes;
      if (cached !== undefined) cached = { ...cached, value: { ...cached.value, runtimes } };
      options.onRuntimesUpdate?.();
    },
  });
  let cachedRuntimes: OarRuntimeInventoryEntry[] | undefined = discovery.getRuntimes();
  let runtimesInFlight: Promise<void> | undefined;
  let refreshTimer: ReturnType<typeof setTimeout> | undefined;
  let incompleteRetryTimer: ReturnType<typeof setTimeout> | undefined;
  let incompleteRetryAttempt = 0;
  const incompleteRetryDelaysMs =
    options.incompleteProbeRetryDelaysMs ?? DEFAULT_INCOMPLETE_PROBE_RETRY_DELAYS_MS;
  const probeSpawnTimestamps: number[] = [];

  const recordSpawn = (): void => {
    const current = now();
    probeSpawnTimestamps.push(current);
    const cutoff = current - PROBE_SPAWN_WINDOW_MS;
    while ((probeSpawnTimestamps[0] ?? cutoff) < cutoff) probeSpawnTimestamps.shift();
  };

  const countProbeSpawnsLastHour = (): number => {
    const cutoff = now() - PROBE_SPAWN_WINDOW_MS;
    while ((probeSpawnTimestamps[0] ?? cutoff) < cutoff) probeSpawnTimestamps.shift();
    return probeSpawnTimestamps.length;
  };

  const clearRefreshTimer = (): void => {
    if (refreshTimer !== undefined) {
      clearTimeout(refreshTimer);
      refreshTimer = undefined;
    }
  };

  if (signal !== undefined && !signal.aborted) {
    signal.addEventListener(
      'abort',
      () => {
        clearRefreshTimer();
        discovery.stop();
        if (incompleteRetryTimer !== undefined) clearTimeout(incompleteRetryTimer);
        cleanupStaleOverlayDirs();
      },
      { once: true },
    );
  }

  const startRuntimesProbe = (forceRefresh?: boolean): void => {
    if (runtimesInFlight !== undefined) return;
    const task = discovery.runInitialOrFullProbe({
      ...(forceRefresh !== undefined ? { forceRefresh } : {}),
      ...(options.probeRuntimes ? { probeRuntimes: options.probeRuntimes } : {}),
      ...(options.probeOneRuntime ? { probeOneRuntime: options.probeOneRuntime } : {}),
      timeoutMs: probeTimeoutMs,
      runtimesTimeoutMs: runtimesProbeTimeoutMs,
      ...(signal ? { signal } : {}),
      recordSpawn,
      withTimeout: withAbortableTimeout,
      formatError,
    });
    if (task === undefined) return;
    runtimesInFlight = task.finally(() => {
      runtimesInFlight = undefined;
    });
  };

  const hasExplicitRuntimeStubs =
    options.antigravity !== undefined || options.codex !== undefined || options.devin !== undefined;
  const singleOwnerFromRuntimes = !hasExplicitRuntimeStubs && options.probeRuntimes !== undefined;

  const probeAll = async (forceRefresh?: boolean): Promise<OarPresenceCapabilities> => {
    ensureStandardCliPathsInEnv();
    startRuntimesProbe(forceRefresh);
    const ctx: ProbeCtx = {
      timeoutMs: probeTimeoutMs,
      recordSpawn,
      log,
      ...(signal !== undefined ? { signal } : {}),
      ...(forceRefresh !== undefined ? { forceRefresh } : {}),
      ...(options.envForRuntime !== undefined ? { envForRuntime: options.envForRuntime } : {}),
      ...(options.catalogCache !== undefined ? { catalogCache: options.catalogCache } : {}),
    };
    const hydratedColdSkip = !forceRefresh && discovery.wasHydratedFromCache();
    if (singleOwnerFromRuntimes || (hydratedColdSkip && hasHydratedCoreEntries(cachedRuntimes))) {
      await runtimesInFlight;
      const byId = new Map((cachedRuntimes ?? []).map((entry) => [entry.runtime, entry]));
      const [acp, skills] = await Promise.all([
        options.acp === undefined ? undefined : probeAcp(options.acp, ctx, cached?.value.acp),
        hydratedColdSkip ? cached?.value.skills : probeInstalledSkills(skillRuntimes, ctx),
      ]);
      return {
        antigravity: deriveAntigravityFromInventory(byId.get('antigravity')),
        codexLogin: deriveCodexLoginFromInventory(byId.get('codex')),
        devin: deriveDevinFromInventory(byId.get('devin')),
        ...(acp !== undefined ? { acp } : {}),
        ...(skills !== undefined ? { skills } : {}),
        ...(cachedRuntimes !== undefined && cachedRuntimes.length > 0
          ? { runtimes: cachedRuntimes }
          : {}),
        probeSpawnsLastHour: countProbeSpawnsLastHour(),
      };
    }
    const [antigravity, codexLogin, devin, acp, skills] = await Promise.all([
      probeAntigravity(antigravityRt, ctx, cached?.value.antigravity),
      probeCodex(codexRt, now, ctx),
      probeDevin(devinRt, ctx, cached?.value.devin),
      options.acp === undefined ? undefined : probeAcp(options.acp, ctx, cached?.value.acp),
      hydratedColdSkip ? cached?.value.skills : probeInstalledSkills(skillRuntimes, ctx),
    ]);
    return {
      antigravity,
      codexLogin,
      devin,
      ...(acp !== undefined ? { acp } : {}),
      ...(skills !== undefined ? { skills } : {}),
      ...(cachedRuntimes !== undefined && cachedRuntimes.length > 0
        ? { runtimes: cachedRuntimes }
        : {}),
      probeSpawnsLastHour: countProbeSpawnsLastHour(),
    };
  };

  const scheduleRefresh = (): void => {
    if (!hasFiniteTtl || signal?.aborted) return;
    clearRefreshTimer();
    refreshTimer = setTimeout(() => {
      refreshTimer = undefined;
      if (signal?.aborted) return;
      void startProbe();
    }, cacheTtlMs);
    refreshTimer.unref?.();
  };

  const scheduleIncompleteRetry = async (): Promise<void> => {
    await runtimesInFlight;
    if (signal?.aborted || cached === undefined) return;
    const latest: OarPresenceCapabilities = {
      ...cached.value,
      ...(cachedRuntimes !== undefined ? { runtimes: cachedRuntimes } : {}),
    };
    const ids = incompleteRuntimeIds(latest);
    if (ids.length === 0 && !presenceProbeIncomplete(latest)) {
      incompleteRetryAttempt = 0;
      return;
    }
    const delayMs = incompleteRetryDelaysMs[incompleteRetryAttempt];
    if (delayMs === undefined) return;
    incompleteRetryAttempt += 1;
    if (incompleteRetryTimer !== undefined) clearTimeout(incompleteRetryTimer);
    incompleteRetryTimer = setTimeout(() => {
      incompleteRetryTimer = undefined;
      if (signal?.aborted) return;
      const probeOne = options.probeOneRuntime;
      if (probeOne !== undefined && ids.length > 0) {
        const retryTask = discovery.retryIncomplete(ids, {
          probeOneRuntime: (id) => probeOne(id),
          timeoutMs: probeTimeoutMs,
          ...(signal ? { signal } : {}),
          recordSpawn,
          withTimeout: withAbortableTimeout,
          formatError,
        });
        if (retryTask !== undefined) {
          runtimesInFlight = retryTask.finally(() => {
            runtimesInFlight = undefined;
            void scheduleIncompleteRetry();
          });
        }
        return;
      }
      if (probeOne === undefined && options.probeRuntimes !== undefined) {
        startRuntimesProbe(true);
        if (runtimesInFlight !== undefined) {
          void runtimesInFlight.finally(() => {
            void scheduleIncompleteRetry();
          });
        }
      }
    }, delayMs);
    incompleteRetryTimer.unref?.();
  };

  const nextExpiresAt = (): number =>
    hasFiniteTtl ? now() + cacheTtlMs : Number.POSITIVE_INFINITY;

  const startProbe = (forceRefresh = cached !== undefined): Promise<OarPresenceCapabilities> => {
    if (signal?.aborted) return Promise.resolve(cached?.value ?? {});
    if (inFlight !== undefined && !forceRefresh) return inFlight;
    const probe = probeAll(forceRefresh).then(
      (value) => {
        cached = { value, expiresAt: nextExpiresAt() };
        return value;
      },
      (error: unknown) => {
        log(`presence capabilities probe failed: ${formatError(error)}`);
        const value = cached?.value ?? {};
        cached = { value, expiresAt: nextExpiresAt() };
        return value;
      },
    );
    inFlight = probe.finally(() => {
      inFlight = undefined;
      scheduleRefresh();
      void scheduleIncompleteRetry();
    });
    return inFlight;
  };

  if (!signal?.aborted) {
    cleanupStaleOverlayDirs();
    void startProbe();
  }

  const collect = (async () => {
    if (cached !== undefined) {
      if (!signal?.aborted && hasFiniteTtl && now() >= cached.expiresAt) void startProbe();
      return cached.value;
    }
    if (signal?.aborted) return {};
    const probed = await withOarPresenceProbeGrace(startProbe());
    return probed ?? {};
  }) as OarPresenceCapabilitiesCollector;

  Object.defineProperties(collect, {
    refresh: {
      value: () => startProbe(true),
      enumerable: false,
    },
    probeSpawnsLastHour: {
      value: () => countProbeSpawnsLastHour(),
      enumerable: false,
    },
  });

  return collect;
}
