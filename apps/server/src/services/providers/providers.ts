import { hostname } from 'node:os';
import {
  type AccountVendor,
  accountVendorOfHarnessRuntime,
  acpProviderId,
  canonicalClaudeModels,
  claudeCodeThinkingDefault,
  claudeCodeThinkingLevels,
  claudeCodeUpdateRequired,
  DEFAULT_ANTIGRAVITY_MODELS,
  DEFAULT_DEVIN_MODELS,
  devinCatalogFamilies,
  devinInferredThinking,
  type HarnessRuntime,
  isAccountVendor,
  isDeprecatedPresetModel,
  isRunnerOnlyAccountVendor,
  MODEL_SOURCE_RUNTIME_LABELS,
  type ModelSourceModel,
  type ModelSourceRuntime,
  type ModelSourcesEnvelope,
  modelSourceVendor,
  normalizeModelDisplayName,
  OAR_MANAGED_HARNESSES,
  OAR_RUNNER_ACCOUNT_VENDORS,
  type OarRuntimeInventoryEntry,
  orderByKeys,
  PROVIDER_OAUTH_PRESET_IDS,
  PROVIDER_PRESET_IDS,
  PROVIDER_XAI_PRESET,
  type ProviderModel,
  type ProviderPreset,
  type ProviderRecord,
  type StoredSubscriptionModels,
  storedSubscriptionModelsSchema,
  topModelsSchema,
} from '@cairn/shared';
import { and, asc, eq, inArray, isNull, sql } from 'drizzle-orm';
import type { Db } from '../../db/client.js';
import {
  build,
  chiefThread,
  chiefTurnUsage,
  machine,
  project,
  provider,
  routingRule,
  session,
  team,
  teamTopModels,
  todo,
  tokenUsage,
} from '../../db/schema.js';
import { notFound } from '../../lib/errors.js';
import { nowMs } from '../../lib/ids.js';
import { safeParseJson } from '../../lib/safe-json.js';
import { runnerHasUsableVendorAccount } from '../machines/runner-account-eligibility.js';
import { activeServerPiProviders } from '../machines/server-host-accounts.js';
import {
  runnerVendorSignedIn,
  stepRuntimeFor,
  workerToolsRefusal,
} from '../tasks/dispatch-eligibility.js';
import { isTeamAutomaticAccountSwitchingEnabled } from './account-switch-effects.js';
import { getModelLiveness, invalidateRelayCatalogCache } from './model-liveness.js';
import {
  builtinModelIds,
  inServerThinking,
  piThinking,
  type ThinkingChoice,
} from './provider-catalog.js';
import {
  nextProviderVersion,
  providerCredentialId,
  replaceProviderCredential,
  withProviderCredentialId,
} from './provider-configuration.js';
import { providerHealth } from './provider-health.js';
import {
  assertProviderIdFree,
  getProviderRow,
  normalizeProviderModels,
  type ProviderBody,
  type ProviderDeps,
  toProviderRecord,
} from './provider-store.js';
import { clearProviderUsageCache } from './provider-usage.js';

export {
  createProvider,
  openProviderKey,
  type ProviderBody,
  type ProviderDeps,
  toProviderRecord,
} from './provider-store.js';

type CatalogDeps = Pick<ProviderDeps, 'db'> & Partial<Pick<ProviderDeps, 'box'>>;

export function providerPresets(): ProviderPreset[] {
  const oauthIds: readonly string[] = PROVIDER_OAUTH_PRESET_IDS;
  return PROVIDER_PRESET_IDS.map((id) => ({
    id,
    auth: oauthIds.includes(id) ? ('oauth' as const) : ('api_key' as const),
    ...(id === PROVIDER_XAI_PRESET.id ? { oauthLabel: PROVIDER_XAI_PRESET.oauthLabel } : {}),
  }));
}

export function listProviders(deps: CatalogDeps, teamId: string): ProviderRecord[] {
  return deps.db
    .select()
    .from(provider)
    .where(eq(provider.teamId, teamId))
    .orderBy(asc(provider.createdAt), sql`rowid`)
    .all()
    .map(toProviderRecord);
}

type ProviderRow = typeof provider.$inferSelect;
type MachineRow = typeof machine.$inferSelect;

export function getProvidersEnvelope(
  deps: ProviderDeps,
  teamId: string,
  snapshot?: {
    readonly providers?: readonly ProviderRow[];
    readonly providerOrder?: string[] | null;
  },
): { presets: ProviderPreset[]; providers: ProviderRecord[]; order: string[] | null } {
  return {
    presets: providerPresets(),
    providers:
      snapshot?.providers !== undefined
        ? snapshot.providers.map(toProviderRecord)
        : listProviders(deps, teamId),
    order:
      snapshot?.providerOrder !== undefined
        ? snapshot.providerOrder
        : readProviderOrder(deps.db, teamId),
  };
}

export function listActiveTeamMachines(db: Db, teamId: string): MachineRow[] {
  return db
    .select()
    .from(machine)
    .where(and(eq(machine.teamId, teamId), isNull(machine.retiredAt)))
    .orderBy(asc(machine.name))
    .all();
}

export function listClaudeCodeSources(
  db: Db,
  teamId: string,
  machines?: readonly MachineRow[],
): ModelSourcesEnvelope['sources'] {
  return (machines ?? listActiveTeamMachines(db, teamId)).flatMap((row) => {
    const report = row.claudeCodeReport;
    if (report === null) return [];
    if (row.capabilities?.runtimes?.some((entry) => entry.runtime === 'claude') === true) return [];
    return [
      {
        runtime: 'claude-code' as const,
        installed: report.installed,
        hostname: report.hostname,
        machineId: row.id,
        models: canonicalClaudeModels(report.models).map((model) => {
          const updateRequired = claudeCodeUpdateRequired(model.id, report.bin?.version);
          const thinking = {
            customBackend: report.customBackend === true,
          };
          return {
            ...model,
            ...asTask({
              levels: claudeCodeThinkingLevels(model.id, thinking),
              resolvesTo: claudeCodeThinkingDefault(model.id, thinking),
            }),
            ...(updateRequired !== null ? { updateRequired } : {}),
          };
        }),
        ...(report.bin !== undefined ? { bin: report.bin } : {}),
        ...(report.bin?.version != null ? { version: report.bin.version } : {}),
        ...(report.update !== undefined ? { runtimeUpdate: report.update } : {}),
      },
    ];
  });
}

function uniqueModels<T extends { id: string }>(models: readonly T[]): T[] {
  const seen = new Set<string>();
  return models.filter((model) => {
    if (model.id === '' || seen.has(model.id)) return false;
    seen.add(model.id);
    return true;
  });
}

function asTask({ levels, resolvesTo }: ThinkingChoice) {
  return resolvesTo === undefined
    ? { thinkingLevels: levels }
    : { thinkingLevels: levels, thinkingDefault: resolvesTo };
}

function asInServer({ levels, resolvesTo }: ThinkingChoice) {
  return resolvesTo === undefined
    ? { inServerThinkingLevels: levels }
    : { inServerThinkingLevels: levels, inServerThinkingDefault: resolvesTo };
}

function withKnownThinkingLevels(
  models: readonly ModelSourceModel[],
  known: readonly ModelSourceModel[],
): ModelSourceModel[] {
  return models.map((model) => {
    const unsettable = known.some(
      (entry) => entry.id === model.id && entry.thinkingUnsettable === true,
    )
      ? { thinkingUnsettable: true as const }
      : {};
    const learned = known.find(
      (entry) => entry.id === model.id && entry.thinkingLevels !== undefined,
    );
    if (learned?.thinkingLevels === undefined) return { ...model, ...unsettable };
    const { thinkingUnknown: _unread, ...read } = model;
    return {
      ...read,
      ...asTask({ levels: learned.thinkingLevels, resolvesTo: learned.thinkingDefault }),
      ...unsettable,
    };
  });
}

export function listDevinSources(
  db: Db,
  teamId: string,
  opts?: { machines?: readonly MachineRow[] },
): ModelSourcesEnvelope['sources'] {
  const machines = (opts?.machines ?? listActiveTeamMachines(db, teamId)).filter(
    (row) => row.capabilities?.devin?.installed === true,
  );
  const allReported = machines.flatMap((row) => row.capabilities?.devin?.models ?? []);
  const catalogOf = (own: readonly ProviderModel[]) =>
    devinCatalogFamilies(
      withKnownThinkingLevels(uniqueModels(own), [...allReported, ...DEFAULT_DEVIN_MODELS]).map(
        (model) => {
          if (model.thinkingLevels !== undefined) return model;
          const inferred = devinInferredThinking(model.id);
          return inferred.thinkingLevels === undefined ? model : { ...model, ...inferred };
        },
      ),
    );
  return machines.map((row) => ({
    runtime: 'devin' as const,
    installed: row.capabilities?.devin?.installed === true,
    hostname: row.name,
    machineId: row.id,
    models: catalogOf(row.capabilities?.devin?.models ?? []).map((model) => ({
      ...model,
      name: normalizeModelDisplayName(model.id, model.name),
    })),
    ...(row.capabilities?.devin?.version !== undefined
      ? { version: row.capabilities.devin.version }
      : {}),
    ...(row.capabilities?.devin?.update !== undefined
      ? { runtimeUpdate: row.capabilities.devin.update }
      : {}),
  }));
}

export function listAntigravitySources(
  db: Db,
  teamId: string,
  machines?: readonly MachineRow[],
): ModelSourcesEnvelope['sources'] {
  return (machines ?? listActiveTeamMachines(db, teamId)).flatMap((row) => {
    const report = row.capabilities?.antigravity;
    if (report === undefined || !report.installed) return [];
    const models = withKnownThinkingLevels(uniqueModels(report.models ?? []), [
      ...(report.models ?? []),
      ...DEFAULT_ANTIGRAVITY_MODELS,
    ]);
    return [
      {
        runtime: 'antigravity' as const,
        installed: report.installed,
        hostname: row.name,
        machineId: row.id,
        models: models.map((model) => ({
          ...model,
          name: normalizeModelDisplayName(model.id, model.name),
          slot: 'builtin' as const,
        })),
      },
    ];
  });
}

export function listAcpSources(
  db: Db,
  teamId: string,
  machines?: readonly MachineRow[],
): ModelSourcesEnvelope['sources'] {
  const sources: ModelSourcesEnvelope['sources'] = [];
  for (const row of machines ?? listActiveTeamMachines(db, teamId)) {
    for (const agent of row.capabilities?.acp?.agents ?? []) {
      if (agent.status !== 'available') continue;
      sources.push({
        runtime: 'acp',
        installed: true,
        provider: acpProviderId(agent.id),
        providerLabel: agent.name,
        hostname: row.name,
        machineId: row.id,
        models: agent.models?.length
          ? uniqueModels(agent.models).map((m) => ({
              ...m,
              name: normalizeModelDisplayName(m.id, m.name),
            }))
          : [{ id: 'default', name: agent.name }],
      });
    }
  }
  return sources;
}

export function readProviderOrder(db: Db, teamId: string): string[] | null {
  const stored = db
    .select({ order: team.providerOrder })
    .from(team)
    .where(eq(team.id, teamId))
    .get()?.order;
  return Array.isArray(stored) && stored.every((key) => typeof key === 'string') ? stored : null;
}

export function writeProviderOrder(db: Db, teamId: string, order: string[]): string[] {
  db.update(team).set({ providerOrder: order }).where(eq(team.id, teamId)).run();
  return order;
}

type ModelSource = ModelSourcesEnvelope['sources'][number];

function mapInventoryAuthState(
  state: OarRuntimeInventoryEntry['authState'],
): 'logged-in' | 'not-logged-in' | 'unknown' {
  if (state === 'logged_in') return 'logged-in';
  if (state === 'logged_out') return 'not-logged-in';
  return 'unknown';
}

export function listCatalogOarHarnessSources(
  db: Db,
  teamId: string,
  alreadyEmitted: ReadonlySet<string>,
  machines?: readonly MachineRow[],
): ModelSourcesEnvelope['sources'] {
  const rows = machines ?? listActiveTeamMachines(db, teamId);
  const out: ModelSource[] = [];
  for (const row of rows) {
    const runtimes = row.capabilities?.runtimes ?? [];
    if (runtimes.length === 0) continue;
    const byId = new Map(runtimes.map((entry) => [entry.runtime, entry]));
    for (const harness of OAR_MANAGED_HARNESSES) {
      if (harness.id === 'pi' || workerToolsRefusal(harness.id) !== null) continue;
      const sourceRuntime: ModelSourceRuntime =
        harness.id === 'claude' ? 'claude-code' : (harness.id as ModelSourceRuntime);
      const dedupKey = `${row.id}:${sourceRuntime}`;
      if (alreadyEmitted.has(dedupKey)) continue;
      const entry = byId.get(harness.id);
      if (entry === undefined) continue;
      if (entry.installState !== 'available' && (entry.models?.length ?? 0) === 0) continue;
      const reportedModels =
        harness.id === 'claude' ? canonicalClaudeModels(entry.models ?? []) : (entry.models ?? []);
      const models: ModelSourceModel[] = reportedModels.map((m) => ({
        id: m.id,
        name: normalizeModelDisplayName(m.id, m.name),
        liveness: getModelLiveness(teamId, harness.id, m.id),
        ...(m.thinkingLevels !== undefined ? { thinkingLevels: [...m.thinkingLevels] } : {}),
        ...(m.thinkingUnknown === true ? { thinkingUnknown: true as const } : {}),
      }));
      out.push({
        runtime: sourceRuntime,
        provider: harness.id,
        providerLabel: harness.label,
        installed: entry.installState === 'available',
        hostname: row.name,
        machineId: row.id,
        version: entry.version ?? null,
        auth: {
          state: mapInventoryAuthState(entry.authState),
          ...(entry.reason !== undefined ? { reason: entry.reason } : {}),
        },
        models,
      });
    }
  }
  return out;
}

interface ModelSourcesSnapshot {
  readonly machines?: readonly MachineRow[];
  readonly providers?: readonly ProviderRow[];
  readonly providerOrder?: string[] | null;
  readonly subscriptionModels?: StoredSubscriptionModels;
}

export function getModelSources(
  deps: CatalogDeps,
  teamId: string,
  snapshot?: ModelSourcesSnapshot,
): ModelSourcesEnvelope {
  return { sources: listVendorModelSources(deps, teamId, snapshot).map(({ source }) => source) };
}

export function listVendorModelSources(
  deps: CatalogDeps,
  teamId: string,
  snapshot?: ModelSourcesSnapshot,
): { source: ModelSource; vendor: AccountVendor | null }[] {
  const providerRows =
    snapshot?.providers ??
    deps.db
      .select()
      .from(provider)
      .where(eq(provider.teamId, teamId))
      .orderBy(asc(provider.createdAt), sql`rowid`)
      .all();
  const allProviders = providerRows.map(toProviderRecord);
  const piProviders = allProviders.filter((p) => stepRuntimeFor(p.providerId) === 'pi');
  const configuredPiProviderIds = new Set(piProviders.map((p) => p.providerId));
  const piSources = [
    ...piProviders.map((p): { key: string; source: ModelSource } => {
      const stored = p.models.filter(
        (m) => m.id !== '' && !isDeprecatedPresetModel(p.providerId, m.id),
      );
      const models =
        stored.length > 0
          ? stored.map((m) => ({ id: m.id, name: normalizeModelDisplayName(m.id, m.name) }))
          : [...builtinModelIds(p.providerId)].map((id) => ({ id, name: id }));
      return {
        key: `provider:${p.id}`,
        source: {
          runtime: 'pi' as const,
          provider: p.providerId,
          providerLabel: p.label,
          installed: true,
          hostname: hostname(),
          models: models.map((m) => ({
            ...m,
            liveness: getModelLiveness(teamId, p.providerId, m.id),
            ...asTask(piThinking(p, m.id)),
            ...asInServer(inServerThinking(p, m.id)),
          })),
        },
      };
    }),
    ...activeServerPiProviders(deps.db)
      .filter((srv) => !configuredPiProviderIds.has(srv.providerId))
      .map((srv): { key: string; source: ModelSource } => {
        const cfg = {
          providerId: srv.providerId,
          baseUrl: srv.baseUrl,
          api: srv.api,
        };
        return {
          key: `server-account:${srv.vendor}`,
          source: {
            runtime: 'pi' as const,
            provider: srv.providerId,
            providerLabel: srv.providerLabel,
            installed: true,
            hostname: hostname(),
            models: srv.models.map((m) => ({
              id: m.id,
              name: normalizeModelDisplayName(m.id, m.name),
              liveness: getModelLiveness(teamId, srv.providerId, m.id),
              ...asTask(piThinking(cfg, m.id)),
              ...asInServer(inServerThinking(cfg, m.id)),
            })),
          },
        };
      }),
  ];
  const serverAccountVendors = new Map<ModelSource, AccountVendor>();
  for (const { key, source } of piSources) {
    const vendor = key.startsWith('server-account:') ? key.slice('server-account:'.length) : null;
    if (isAccountVendor(vendor)) serverAccountVendors.set(source, vendor);
  }
  const chosenModels = snapshot?.subscriptionModels ?? readSubscriptionModels(deps.db, teamId);
  const offerChosenModels = (source: ModelSource, vendor: AccountVendor | null): ModelSource => {
    const chosen = vendor === null ? undefined : chosenModels[vendor];
    if (chosen === undefined) return source;
    const offered = new Set(chosen.models);
    return { ...source, models: source.models.filter((model) => offered.has(model.id)) };
  };
  const machines = snapshot?.machines ?? listActiveTeamMachines(deps.db, teamId);
  const machinesById = new Map(machines.map((row) => [row.id, row]));
  const providerKeys = new Map(piSources.map(({ key, source }) => [source, key]));
  const keysOf = (source: ModelSource): readonly string[] => {
    const key = providerKeys.get(source);
    if (key !== undefined) return [key];
    if (source.runtime === 'acp' && source.provider !== undefined) return [source.provider];
    return [];
  };
  const now = nowMs();
  const switchesAccounts = isTeamAutomaticAccountSwitchingEnabled({ db: deps.db }, teamId);
  const sourceHasUsableQuota = (
    row: MachineRow,
    runtimeOrVendor: HarnessRuntime | ModelSourceRuntime | AccountVendor,
    models: readonly ModelSourceModel[],
  ): boolean | null => {
    const vendor = accountVendorOfHarnessRuntime(runtimeOrVendor);
    if (vendor === null) return null;
    if (models.length === 0) {
      return runnerHasUsableVendorAccount(row.capabilities?.accounts, vendor, {
        switchesAccounts,
        now,
      });
    }
    let sawAccountInventory = false;
    for (const model of models) {
      const usable = runnerHasUsableVendorAccount(row.capabilities?.accounts, vendor, {
        switchesAccounts,
        model: model.id,
        now,
      });
      if (usable === true) return true;
      if (usable === false) sawAccountInventory = true;
    }
    return sawAccountInventory ? false : null;
  };
  const runnable = (source: ModelSource): boolean => {
    if (source.runtime === 'pi') {
      return source.provider === undefined || stepRuntimeFor(source.provider) === 'pi';
    }
    const row = source.machineId !== undefined ? machinesById.get(source.machineId) : undefined;
    if (row === undefined) return false;
    if (source.runtime === 'acp') return row.online;
    if (!source.installed) return false;
    if (source.runtime === 'devin') {
      if (sourceHasUsableQuota(row, 'devin', source.models) === false) return false;
      return runnerVendorSignedIn(row, 'devin');
    }
    const invRuntimeId = source.runtime === 'claude-code' ? 'claude' : source.runtime;
    if (sourceHasUsableQuota(row, invRuntimeId, source.models) === false) return false;
    const invEntry = row.capabilities?.runtimes?.find((entry) => entry.runtime === invRuntimeId);
    if (runnerVendorSignedIn(row, invRuntimeId)) {
      return true;
    }
    if (invEntry !== undefined) {
      return invEntry.installState === 'available' && invEntry.authState !== 'logged_out';
    }
    return false;
  };
  const claudeSources = listClaudeCodeSources(deps.db, teamId, machines);
  const devinSources = listDevinSources(deps.db, teamId, { machines });
  const antigravitySources = listAntigravitySources(deps.db, teamId, machines);
  const acpSources = listAcpSources(deps.db, teamId, machines);
  const emittedKeys = new Set<string>();
  for (const src of [...claudeSources, ...devinSources, ...antigravitySources]) {
    if (src.machineId !== undefined) emittedKeys.add(`${src.machineId}:${src.runtime}`);
  }
  const catalogOarSources = listCatalogOarHarnessSources(deps.db, teamId, emittedKeys, machines);
  for (const src of catalogOarSources) {
    if (src.machineId !== undefined) emittedKeys.add(`${src.machineId}:${src.runtime}`);
  }
  const accountFallbackSources: ModelSource[] = [];
  for (const row of machinesById.values()) {
    const caps = row.capabilities as Record<string, unknown> | null | undefined;
    const accountsMap = row.capabilities?.accounts;
    for (const vendor of OAR_RUNNER_ACCOUNT_VENDORS) {
      if (isRunnerOnlyAccountVendor(vendor)) continue;
      const runtime: ModelSourceRuntime =
        vendor === 'claude' ? 'claude-code' : (vendor as ModelSourceRuntime);
      const dedupKey = `${row.id}:${runtime}`;
      if (emittedKeys.has(dedupKey)) continue;
      const slot = accountsMap?.[vendor];
      const capObj = caps?.[vendor] as { installed?: boolean; version?: string | null } | undefined;
      if ((slot?.accounts.length ?? 0) === 0 && capObj?.installed !== true) continue;
      emittedKeys.add(dedupKey);
      const defaultModels: ModelSourceModel[] = [];
      accountFallbackSources.push({
        runtime,
        installed: capObj?.installed ?? true,
        hostname: row.name,
        machineId: row.id,
        models: defaultModels,
        ...(typeof capObj?.version === 'string' ? { version: capObj.version } : {}),
      });
    }
  }
  const sourceAccount = (source: ModelSource): ModelSource['account'] => {
    if (source.machineId === undefined) return undefined;
    const row = machinesById.get(source.machineId);
    if (row === undefined) return undefined;
    const vendor = accountVendorOfHarnessRuntime(source.runtime);
    if (vendor === null) return undefined;
    const slot = row.capabilities?.accounts?.[vendor];
    if (slot === undefined || slot.accounts.length === 0) return undefined;
    const acct =
      (slot.activeAccountId !== null
        ? slot.accounts.find((entry) => entry.id === slot.activeAccountId)
        : undefined) ??
      slot.accounts.find((entry) => entry.state === 'signed-in' || entry.state === 'limited') ??
      slot.accounts[0];
    if (acct === undefined) return undefined;
    const emailCandidate = [acct.identity, acct.label].find(
      (v): v is string => typeof v === 'string' && v.trim().includes('@'),
    );
    return {
      id: acct.id,
      ...(acct.label.trim() !== '' ? { label: acct.label.trim() } : {}),
      ...(emailCandidate !== undefined ? { email: emailCandidate.trim() } : {}),
      ...(typeof acct.identity === 'string' && acct.identity.trim() !== ''
        ? { identity: acct.identity.trim() }
        : {}),
      ...(typeof acct.plan === 'string' && acct.plan.trim() !== ''
        ? { plan: acct.plan.trim() }
        : {}),
      state: acct.state,
      quotaAvailable: sourceHasUsableQuota(row, vendor, source.models) === true,
    };
  };
  return orderByKeys(
    [
      ...(piSources.length > 0
        ? piSources.map(({ source }) => source)
        : [{ runtime: 'pi' as const, installed: true, hostname: hostname(), models: [] }]),
      ...claudeSources,
      ...devinSources,
      ...antigravitySources,
      ...catalogOarSources,
      ...acpSources,
      ...accountFallbackSources,
    ],
    keysOf,
    snapshot?.providerOrder !== undefined
      ? snapshot.providerOrder
      : readProviderOrder(deps.db, teamId),
  ).map((listed) => {
    const vendor = serverAccountVendors.get(listed) ?? modelSourceVendor(listed);
    const source = offerChosenModels(listed, vendor);
    const account = sourceAccount(source);
    return {
      vendor,
      source: {
        ...source,
        runnable: runnable(source),
        ...(account !== undefined ? { account } : {}),
      },
    };
  });
}

export function readSubscriptionModels(db: Db, teamId: string): StoredSubscriptionModels {
  const stored = db
    .select({ chosen: team.subscriptionModels })
    .from(team)
    .where(eq(team.id, teamId))
    .get()?.chosen;
  const parsed = storedSubscriptionModelsSchema.safeParse(stored ?? {});
  return parsed.success ? parsed.data : {};
}

export function writeSubscriptionModels(
  db: Db,
  teamId: string,
  vendor: AccountVendor,
  models: readonly string[],
): void {
  const next = {
    ...readSubscriptionModels(db, teamId),
    [vendor]: { models: [...models], updatedAt: nowMs() },
  };
  db.update(team).set({ subscriptionModels: next }).where(eq(team.id, teamId)).run();
}

export function taskRunnableSources(deps: CatalogDeps, teamId: string): ModelSource[] {
  const configuredPiProviders = new Set(
    listProviders(deps, teamId)
      .filter((p) => stepRuntimeFor(p.providerId) === 'pi')
      .map((p) => p.providerId),
  );
  return getModelSources(deps, teamId).sources.filter(
    (source) =>
      source.runnable &&
      (source.runtime !== 'pi' ||
        source.provider === undefined ||
        configuredPiProviders.has(source.provider)),
  );
}

export function taskModelCandidates(deps: CatalogDeps, teamId: string) {
  const seen = new Set<string>();
  const rows: { provider: string; providerLabel: string; modelId: string; modelName: string }[] =
    [];
  for (const source of taskRunnableSources(deps, teamId)) {
    const provider = source.provider ?? source.runtime;
    for (const model of source.models) {
      if (model.id === '') continue;
      const key = `${provider}/${model.id}`;
      if (seen.has(key)) continue;
      seen.add(key);
      rows.push({
        provider,
        providerLabel: source.providerLabel ?? MODEL_SOURCE_RUNTIME_LABELS[source.runtime],
        modelId: model.id,
        modelName: model.name,
      });
    }
  }
  return rows;
}

function renamedModelKey(model: string, from: string, to: string): string | null {
  const prefix = `${from}/`;
  return model.startsWith(prefix) ? `${to}/${model.slice(prefix.length)}` : null;
}

function sumCost(a: number | null, b: number | null): number | null {
  return a === null && b === null ? null : (a ?? 0) + (b ?? 0);
}

function renameTokenUsageKeys(db: Db, scopeIds: readonly string[], from: string, to: string): void {
  if (scopeIds.length === 0) return;
  const rows = db
    .select()
    .from(tokenUsage)
    .where(inArray(tokenUsage.buildId, [...scopeIds]))
    .all()
    .filter((row) => renamedModelKey(row.model, from, to) !== null);
  for (const row of rows) {
    const model = renamedModelKey(row.model, from, to);
    if (model === null) continue;
    const existing = db
      .select()
      .from(tokenUsage)
      .where(and(eq(tokenUsage.buildId, row.buildId), eq(tokenUsage.model, model)))
      .get();
    if (existing === undefined) {
      db.update(tokenUsage)
        .set({ model })
        .where(and(eq(tokenUsage.buildId, row.buildId), eq(tokenUsage.model, row.model)))
        .run();
      continue;
    }
    db.update(tokenUsage)
      .set({
        input: existing.input + row.input,
        output: existing.output + row.output,
        cacheRead: existing.cacheRead + row.cacheRead,
        cacheWrite: existing.cacheWrite + row.cacheWrite,
        costInput: sumCost(existing.costInput, row.costInput),
        costOutput: sumCost(existing.costOutput, row.costOutput),
        costCacheRead: sumCost(existing.costCacheRead, row.costCacheRead),
        costCacheWrite: sumCost(existing.costCacheWrite, row.costCacheWrite),
        costTotal: sumCost(existing.costTotal, row.costTotal),
      })
      .where(and(eq(tokenUsage.buildId, row.buildId), eq(tokenUsage.model, model)))
      .run();
    db.delete(tokenUsage)
      .where(and(eq(tokenUsage.buildId, row.buildId), eq(tokenUsage.model, row.model)))
      .run();
  }
}

function renameChiefTurnUsageKeys(
  db: Db,
  threadIds: readonly string[],
  from: string,
  to: string,
): void {
  if (threadIds.length === 0) return;
  const rows = db
    .select()
    .from(chiefTurnUsage)
    .where(inArray(chiefTurnUsage.threadId, [...threadIds]))
    .all()
    .filter((row) => renamedModelKey(row.model, from, to) !== null);
  for (const row of rows) {
    const model = renamedModelKey(row.model, from, to);
    if (model === null) continue;
    const existing = db
      .select()
      .from(chiefTurnUsage)
      .where(and(eq(chiefTurnUsage.threadId, row.threadId), eq(chiefTurnUsage.model, model)))
      .get();
    if (existing === undefined) {
      db.update(chiefTurnUsage)
        .set({ model })
        .where(and(eq(chiefTurnUsage.threadId, row.threadId), eq(chiefTurnUsage.model, row.model)))
        .run();
      continue;
    }
    db.update(chiefTurnUsage)
      .set({
        input: existing.input + row.input,
        output: existing.output + row.output,
        cacheRead: existing.cacheRead + row.cacheRead,
        cacheWrite: existing.cacheWrite + row.cacheWrite,
        cacheWrite1h: existing.cacheWrite1h + row.cacheWrite1h,
        ttftMs: existing.ttftMs ?? row.ttftMs,
        contextTokens: existing.contextTokens ?? row.contextTokens,
        contextWindow: existing.contextWindow ?? row.contextWindow,
        compactAt: existing.compactAt ?? row.compactAt,
      })
      .where(and(eq(chiefTurnUsage.threadId, row.threadId), eq(chiefTurnUsage.model, model)))
      .run();
    db.delete(chiefTurnUsage)
      .where(and(eq(chiefTurnUsage.threadId, row.threadId), eq(chiefTurnUsage.model, row.model)))
      .run();
  }
}

function renameProviderReferences(db: Db, teamId: string, from: string, to: string): void {
  for (const rule of db.select().from(routingRule).where(eq(routingRule.teamId, teamId)).all()) {
    if (rule.provider === from) {
      db.update(routingRule)
        .set({ provider: to, updatedAt: nowMs() })
        .where(eq(routingRule.id, rule.id))
        .run();
    }
  }

  for (const row of db
    .select({ id: project.id, modelOverrides: project.modelOverrides })
    .from(project)
    .where(eq(project.teamId, teamId))
    .all()) {
    const overrides = row.modelOverrides;
    if (overrides === null || overrides === undefined) continue;
    const coordinator =
      overrides.coordinator?.provider === from
        ? { ...overrides.coordinator, provider: to }
        : overrides.coordinator;
    if (coordinator === overrides.coordinator) continue;
    db.update(project)
      .set({ modelOverrides: { ...overrides, coordinator } })
      .where(eq(project.id, row.id))
      .run();
  }

  const buildIds = db
    .select({ id: build.id })
    .from(build)
    .innerJoin(todo, eq(build.todoId, todo.id))
    .where(eq(todo.teamId, teamId))
    .all()
    .map((row) => row.id);
  const workerSessionIds = db
    .select({ id: session.id })
    .from(session)
    .where(and(eq(session.teamId, teamId), eq(session.kind, 'worker')))
    .all()
    .map((row) => row.id);
  const threadIds = db
    .select({ id: chiefThread.id })
    .from(chiefThread)
    .where(eq(chiefThread.teamId, teamId))
    .all()
    .map((row) => row.id);
  const scopeIds = [...new Set([...buildIds, ...workerSessionIds]), ...threadIds];
  if (scopeIds.length > 0) {
    renameTokenUsageKeys(db, scopeIds, from, to);
    renameChiefTurnUsageKeys(db, threadIds, from, to);
  }

  const topModelsRow = db
    .select({ models: teamTopModels.models })
    .from(teamTopModels)
    .where(eq(teamTopModels.teamId, teamId))
    .get();
  if (topModelsRow !== undefined) {
    const rawModels = safeParseJson(topModelsRow.models);
    const parsed = rawModels.ok ? topModelsSchema.safeParse(rawModels.value) : null;
    if (parsed?.success && parsed.data.some((m) => m.provider === from)) {
      db.update(teamTopModels)
        .set({
          models: JSON.stringify(
            parsed.data.map((m) => (m.provider === from ? { ...m, provider: to } : m)),
          ),
        })
        .where(eq(teamTopModels.teamId, teamId))
        .run();
    }
  }
}

export function updateProvider(
  deps: ProviderDeps,
  teamId: string,
  id: string,
  patch: Partial<ProviderBody>,
): ProviderRecord {
  const row = getProviderRow(deps, teamId, id);
  if (!row) throw notFound(`provider ${id}`);
  const renameTo =
    patch.providerId !== undefined && patch.providerId !== row.providerId ? patch.providerId : null;
  if (renameTo !== null) assertProviderIdFree(deps, teamId, renameTo, id);
  deps.db.transaction(() => {
    deps.db
      .update(provider)
      .set({
        ...(patch.providerId !== undefined ? { providerId: patch.providerId } : {}),
        ...(patch.label !== undefined ? { label: patch.label } : {}),
        ...(patch.baseUrl !== undefined ? { baseUrl: patch.baseUrl } : {}),
        ...(patch.api !== undefined ? { api: patch.api } : {}),
        ...(patch.authHeader !== undefined ? { authHeader: patch.authHeader } : {}),
        ...(patch.models !== undefined ? { models: normalizeProviderModels(patch.models) } : {}),
        ...(patch.apiKey !== undefined
          ? replaceProviderCredential(
              patch.compat ?? row.compat,
              patch.apiKey === null ? null : deps.box.seal(patch.apiKey),
            )
          : patch.compat === undefined
            ? {}
            : { compat: withProviderCredentialId(patch.compat, providerCredentialId(row)) }),
        updatedAt: nextProviderVersion(),
      })
      .where(eq(provider.id, id))
      .run();
    if (renameTo !== null) renameProviderReferences(deps.db, teamId, row.providerId, renameTo);
  });
  const updated = getProviderRow(deps, teamId, id);
  if (!updated) throw new Error('provider missing after update');
  if (
    renameTo !== null ||
    patch.apiKey !== undefined ||
    patch.baseUrl !== undefined ||
    patch.authHeader !== undefined
  ) {
    providerHealth.recordSuccess(`${teamId}/${row.providerId}`);
    invalidateRelayCatalogCache(teamId, row.providerId);
    if (renameTo !== null) {
      providerHealth.recordSuccess(`${teamId}/${renameTo}`);
      invalidateRelayCatalogCache(teamId, renameTo);
    }
    clearProviderUsageCache();
  }
  return toProviderRecord(updated);
}

export function markProviderModelTextOnly(
  deps: ProviderDeps,
  teamId: string,
  providerId: string,
  modelId: string,
): void {
  const row = deps.db
    .select()
    .from(provider)
    .where(and(eq(provider.teamId, teamId), eq(provider.providerId, providerId)))
    .get();
  if (!row?.models.some((m) => m.id === modelId)) return;
  deps.db
    .update(provider)
    .set({
      models: row.models.map((m) => (m.id === modelId ? { ...m, input: ['text' as const] } : m)),
      updatedAt: nextProviderVersion(),
    })
    .where(eq(provider.id, row.id))
    .run();
}

function cleanupProviderReferences(
  db: Db,
  teamId: string,
  recordId: string,
  providerId: string,
): void {
  db.delete(routingRule)
    .where(and(eq(routingRule.teamId, teamId), eq(routingRule.provider, providerId)))
    .run();

  for (const row of db
    .select({ id: project.id, modelOverrides: project.modelOverrides })
    .from(project)
    .where(eq(project.teamId, teamId))
    .all()) {
    const overrides = row.modelOverrides;
    if (overrides?.coordinator?.provider !== providerId) continue;
    const { coordinator: _removed, ...rest } = overrides;
    const nextOverrides = Object.keys(rest).length === 0 ? null : rest;
    db.update(project).set({ modelOverrides: nextOverrides }).where(eq(project.id, row.id)).run();
  }

  const topModelsRow = db
    .select({ models: teamTopModels.models, updatedAt: teamTopModels.updatedAt })
    .from(teamTopModels)
    .where(eq(teamTopModels.teamId, teamId))
    .get();
  if (topModelsRow !== undefined) {
    const rawModels = safeParseJson(topModelsRow.models);
    const parsed = rawModels.ok ? topModelsSchema.safeParse(rawModels.value) : null;
    if (parsed?.success && parsed.data.some((m) => m.provider === providerId)) {
      const remaining = parsed.data.filter((m) => m.provider !== providerId);
      if (remaining.length === 0) {
        db.delete(teamTopModels).where(eq(teamTopModels.teamId, teamId)).run();
      } else {
        db.update(teamTopModels)
          .set({
            models: JSON.stringify(remaining),
            updatedAt: Math.max(nowMs(), topModelsRow.updatedAt + 1),
          })
          .where(eq(teamTopModels.teamId, teamId))
          .run();
      }
    }
  }

  const order = readProviderOrder(db, teamId);
  const orderKey = `provider:${recordId}`;
  if (order?.includes(orderKey)) {
    writeProviderOrder(
      db,
      teamId,
      order.filter((key) => key !== orderKey),
    );
  }
}

export function deleteProvider(deps: ProviderDeps, teamId: string, id: string): boolean {
  const row = getProviderRow(deps, teamId, id);
  if (!row) return false;
  deps.db.transaction(() => {
    deps.db.delete(provider).where(eq(provider.id, id)).run();
    cleanupProviderReferences(deps.db, teamId, id, row.providerId);
  });
  providerHealth.recordSuccess(`${teamId}/${row.providerId}`);
  invalidateRelayCatalogCache(teamId, row.providerId);
  clearProviderUsageCache();
  return true;
}
