import { hostname } from 'node:os';
import {
  type AccountVendor,
  accountVendorOfHarnessRuntime,
  acpAgentIdFromProvider,
  type HarnessRuntime,
  isAccountVendor,
  isDeprecatedPresetModel,
  isFreeModel,
  isRunnerOnlyAccountVendor,
  type ModelSourceModel,
  type ModelSourceRuntime,
  type ModelSourcesEnvelope,
  modelSourceVendor,
  modelSupportsFastMode,
  normalizeModelDisplayName,
  OAR_RUNNER_ACCOUNT_VENDORS,
  orderByKeys,
  type StoredSubscriptionModels,
  storedSubscriptionModelsSchema,
} from '@cairn/shared';
import { asc, eq, sql } from 'drizzle-orm';
import type { Db } from '../../db/client.js';
import { provider, team } from '../../db/schema.js';
import { nowMs } from '../../lib/ids.js';
import { runnerHasUsableVendorAccount } from '../../machines/runner-account-eligibility.js';
import { activeServerPiProviders } from '../../machines/server-host-accounts.js';
import { acpAgentAccountReady, stepRuntimeFor } from '../../runtime/tasks/dispatch-eligibility.js';
import { isKeylessEndpoint } from '../../state/projects/source-tiers.js';
import { isTeamAutomaticAccountSwitchingEnabled } from './account-switch-effects.js';
import { getModelLiveness } from './model-liveness.js';
import { builtinModelIds, inServerThinking, piThinking } from './provider-catalog.js';
import {
  asInServer,
  asTask,
  type CatalogDeps,
  listAcpSources,
  listActiveTeamMachines,
  listAntigravitySources,
  listCatalogOarHarnessSources,
  listClaudeCodeSources,
  listDevinSources,
  listProviders,
  type MachineRow,
  type ModelSource,
  mapHarnessSourceModels,
  type ProviderRow,
  pickAccountModels,
  readProviderOrder,
} from './provider-harness-sources.js';
import { toProviderRecord } from './provider-store.js';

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

function listVendorModelSources(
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
  const allProviders = providerRows.map((row) => toProviderRecord(row));
  const piProviders = allProviders.filter((p) => stepRuntimeFor(p.providerId) === 'pi');
  const configuredPiProviderIds = new Set(piProviders.map((p) => p.providerId));
  const piSources = [
    ...piProviders.map((p): { key: string; source: ModelSource } => {
      const stored = p.models.filter(
        (m) => m.id !== '' && !isDeprecatedPresetModel(p.providerId, m.id),
      );
      const models =
        stored.length > 0
          ? stored.map((m) => ({
              id: m.id,
              name: normalizeModelDisplayName(m.id, m.name, m),
              ...(isFreeModel(m.id, m.name, m) ? { free: true as const } : {}),
            }))
          : [...builtinModelIds(p.providerId)].map((id) => ({
              id,
              name: normalizeModelDisplayName(id, id),
              ...(isFreeModel(id, id) ? { free: true as const } : {}),
            }));
      return {
        key: `provider:${p.id}`,
        source: {
          runtime: 'pi' as const,
          provider: p.providerId,
          providerLabel: p.label,
          installed: true,
          hostname: hostname(),
          models: models.map((m) => {
            const supportsFastMode = modelSupportsFastMode(m.id, {
              runtime: 'pi',
              provider: p.providerId,
            });
            return {
              ...m,
              liveness: getModelLiveness(teamId, p.providerId, m.id),
              ...asTask(piThinking(p, m.id)),
              ...asInServer(inServerThinking(p, m.id)),
              ...(supportsFastMode ? { supportsFastMode: true as const } : {}),
            };
          }),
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
            models: srv.models.map((m) => {
              const supportsFastMode = modelSupportsFastMode(m.id, {
                runtime: 'pi',
                provider: srv.providerId,
              });
              return {
                id: m.id,
                name: normalizeModelDisplayName(m.id, m.name, m),
                liveness: getModelLiveness(teamId, srv.providerId, m.id),
                ...asTask(piThinking(cfg, m.id)),
                ...asInServer(inServerThinking(cfg, m.id)),
                ...(supportsFastMode ? { supportsFastMode: true as const } : {}),
                ...(isFreeModel(m.id, m.name, m) ? { free: true as const } : {}),
              };
            }),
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
    const vendor = isAccountVendor(runtimeOrVendor)
      ? runtimeOrVendor
      : accountVendorOfHarnessRuntime(runtimeOrVendor);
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
  const configuredHarnessProviderIds = new Set(
    providerRows
      .filter((row) => row.apiKeyCipher !== null || isKeylessEndpoint(row.providerId))
      .map((row) => row.providerId),
  );
  const runnable = (source: ModelSource): boolean => {
    if (source.runtime === 'pi') {
      return source.provider !== undefined && stepRuntimeFor(source.provider) === 'pi';
    }
    const row = source.machineId !== undefined ? machinesById.get(source.machineId) : undefined;
    if (row === undefined) return false;
    if (source.runtime === 'acp') {
      if (!row.online) return false;
      const acpAgentId = acpAgentIdFromProvider(source.provider);
      if (acpAgentId === null) return false;
      const agent = row.capabilities?.acp?.agents.find(
        (entry) => entry.id === acpAgentId && entry.status === 'available',
      );
      if (agent === undefined) return false;
      if (!acpAgentAccountReady(row, acpAgentId, agent.source)) return false;
      const acpVendor = modelSourceVendor(source);
      if (acpVendor !== null && sourceHasUsableQuota(row, acpVendor, source.models) !== true) {
        return false;
      }
      return true;
    }
    if (!source.installed) return false;
    const invRuntimeId = source.runtime === 'claude-code' ? 'claude' : source.runtime;
    const vendor = modelSourceVendor(source);
    const hasConfiguredProvider =
      (source.provider !== undefined && configuredHarnessProviderIds.has(source.provider)) ||
      configuredHarnessProviderIds.has(source.runtime) ||
      configuredHarnessProviderIds.has(invRuntimeId);
    if (vendor !== null) {
      return sourceHasUsableQuota(row, vendor, source.models) === true || hasConfiguredProvider;
    }
    return hasConfiguredProvider;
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
      const fallbackModels = mapHarnessSourceModels(pickAccountModels(slot), vendor, teamId);
      accountFallbackSources.push({
        runtime,
        installed: capObj?.installed ?? true,
        hostname: row.name,
        machineId: row.id,
        models: fallbackModels,
        ...(typeof capObj?.version === 'string' ? { version: capObj.version } : {}),
      });
    }
  }
  const sourceAccount = (source: ModelSource): ModelSource['account'] => {
    if (source.machineId === undefined) return undefined;
    const row = machinesById.get(source.machineId);
    if (row === undefined) return undefined;
    const vendor = modelSourceVendor(source);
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
  const evaluateSource = (
    listed: ModelSource,
    vendor: AccountVendor | null,
  ): { vendor: AccountVendor | null; source: ModelSource } => {
    const source = offerChosenModels(listed, vendor);
    const account = sourceAccount(source);
    const baseRunnable = (() => {
      if (source.runtime === 'pi') {
        return source.provider !== undefined && stepRuntimeFor(source.provider) === 'pi';
      }
      const row = source.machineId !== undefined ? machinesById.get(source.machineId) : undefined;
      if (row === undefined) return false;
      if (source.runtime === 'acp') {
        if (!row.online) return false;
        const acpAgentId = acpAgentIdFromProvider(source.provider);
        if (acpAgentId === null) return false;
        const agent = row.capabilities?.acp?.agents.find(
          (entry) => entry.id === acpAgentId && entry.status === 'available',
        );
        if (agent === undefined) return false;
        return acpAgentAccountReady(row, acpAgentId, agent.source);
      }
      if (!source.installed) return false;
      return true;
    })();
    const row = source.machineId !== undefined ? machinesById.get(source.machineId) : undefined;
    const invRuntimeId = source.runtime === 'claude-code' ? 'claude' : source.runtime;
    const hasConfiguredProvider =
      (source.provider !== undefined && configuredHarnessProviderIds.has(source.provider)) ||
      configuredHarnessProviderIds.has(source.runtime) ||
      configuredHarnessProviderIds.has(invRuntimeId);
    const isVendorModelScoped = source.runtime !== 'pi' && vendor !== null;
    const models = source.models.map((m) => {
      if (m.liveness === 'dead' || m.updateRequired !== undefined) {
        return { ...m, runnable: false };
      }
      if (!baseRunnable) {
        return { ...m, runnable: false };
      }
      if (!isVendorModelScoped) {
        return source.runtime === 'pi' || hasConfiguredProvider
          ? { ...m, runnable: true }
          : { ...m, runnable: false };
      }
      if (hasConfiguredProvider) {
        return { ...m, runnable: true };
      }
      if (row === undefined) {
        return { ...m, runnable: false };
      }
      const usable = runnerHasUsableVendorAccount(row.capabilities?.accounts, vendor, {
        switchesAccounts,
        model: m.id,
        now,
      });
      return { ...m, runnable: usable === true };
    });
    const sourceRunnable =
      models.length > 0 ? models.some((m) => m.runnable === true) : runnable(source);
    return {
      vendor,
      source: {
        ...source,
        models,
        runnable: sourceRunnable,
        ...(account !== undefined ? { account } : {}),
      },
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
    return evaluateSource(listed, vendor);
  });
}

function readSubscriptionModels(db: Db, teamId: string): StoredSubscriptionModels {
  const stored = db
    .select({ chosen: team.subscriptionModels })
    .from(team)
    .where(eq(team.id, teamId))
    .get()?.chosen;
  const parsed = storedSubscriptionModelsSchema.safeParse(stored ?? {});
  return parsed.success ? parsed.data : {};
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
