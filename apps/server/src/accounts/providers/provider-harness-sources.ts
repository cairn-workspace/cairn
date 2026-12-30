import {
  accountVendorOfHarnessRuntime,
  acpProviderId,
  canonicalClaudeModels,
  claudeCodeThinkingDefault,
  claudeCodeThinkingLevels,
  claudeCodeUpdateRequired,
  DEFAULT_ANTIGRAVITY_MODELS,
  DEFAULT_DEVIN_MODELS,
  DOUBAO_ACP_AGENT_ID,
  devinCatalogFamilies,
  devinInferredThinking,
  isFreeModel,
  type MachineVendorAccounts,
  type ModelSourceModel,
  type ModelSourceRuntime,
  type ModelSourcesEnvelope,
  modelSupportsFastMode,
  normalizeModelDisplayName,
  OAR_MANAGED_HARNESSES,
  type OarRuntimeInventoryEntry,
  type OarRuntimeModel,
  PROVIDER_OAUTH_PRESET_IDS,
  PROVIDER_PRESET_IDS,
  PROVIDER_XAI_PRESET,
  type ProviderModel,
  type ProviderPreset,
  type ProviderRecord,
} from '@cairn/shared';
import { and, asc, eq, isNull, sql } from 'drizzle-orm';
import type { Db } from '../../db/client.js';
import { machine, provider, team } from '../../db/schema.js';
import { workerToolsRefusal } from '../../services/tasks/dispatch-eligibility.js';
import { getModelLiveness } from './model-liveness.js';
import type { ThinkingChoice } from './provider-catalog.js';
import { type ProviderDeps, toProviderRecord } from './provider-store.js';

export type CatalogDeps = Pick<ProviderDeps, 'db'> & Partial<Pick<ProviderDeps, 'box'>>;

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
    .map((row) => toProviderRecord(row, deps.box));
}

export type ProviderRow = typeof provider.$inferSelect;
export type MachineRow = typeof machine.$inferSelect;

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
        ? snapshot.providers.map((row) => toProviderRecord(row, deps.box))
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

export function asTask({ levels, resolvesTo }: ThinkingChoice) {
  return resolvesTo === undefined
    ? { thinkingLevels: levels }
    : { thinkingLevels: levels, thinkingDefault: resolvesTo };
}

export function asInServer({ levels, resolvesTo }: ThinkingChoice) {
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
      name: normalizeModelDisplayName(model.id, model.name, model),
      ...(isFreeModel(model.id, model.name, model) ? { free: true as const } : {}),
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
          name: normalizeModelDisplayName(model.id, model.name, model),
          ...(isFreeModel(model.id, model.name, model) ? { free: true as const } : {}),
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
    const doubaoRuntimeEntry = row.capabilities?.runtimes?.find(
      (entry) => entry.runtime === DOUBAO_ACP_AGENT_ID,
    );
    for (const agent of row.capabilities?.acp?.agents ?? []) {
      const fallbackModels =
        agent.status !== 'available' &&
        agent.id === DOUBAO_ACP_AGENT_ID &&
        agent.authState !== 'not_logged_in' &&
        agent.authState !== 'keychain_locked' &&
        (doubaoRuntimeEntry?.models?.length ?? 0) > 0
          ? doubaoRuntimeEntry?.models
          : undefined;
      if (agent.status !== 'available' && fallbackModels === undefined) continue;
      const reportedModels = agent.status === 'available' ? agent.models : fallbackModels;
      sources.push({
        runtime: 'acp',
        installed: true,
        provider: acpProviderId(agent.id),
        providerLabel: agent.name,
        hostname: row.name,
        machineId: row.id,
        models: reportedModels?.length
          ? uniqueModels(reportedModels).map((m) => ({
              ...m,
              name: normalizeModelDisplayName(m.id, m.name, m),
              ...(isFreeModel(m.id, m.name, m) ? { free: true as const } : {}),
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

export type ModelSource = ModelSourcesEnvelope['sources'][number];

function mapInventoryAuthState(
  state: OarRuntimeInventoryEntry['authState'],
): 'logged-in' | 'not-logged-in' | 'unknown' {
  if (state === 'logged_in') return 'logged-in';
  if (state === 'logged_out') return 'not-logged-in';
  return 'unknown';
}

/**
 * Models reported by the account `sourceAccount` will select for a harness source, or an empty list
 * when that account is not signed in / limited or has not reported models.
 */
export function pickAccountModels(slot: MachineVendorAccounts | undefined): OarRuntimeModel[] {
  if (slot === undefined || slot.accounts.length === 0) return [];
  const acct =
    (slot.activeAccountId != null
      ? slot.accounts.find((entry) => entry.id === slot.activeAccountId)
      : undefined) ??
    slot.accounts.find((entry) => entry.state === 'signed-in' || entry.state === 'limited') ??
    slot.accounts[0];
  if (
    acct === undefined ||
    (acct.state !== 'signed-in' && acct.state !== 'limited') ||
    acct.models === undefined ||
    acct.models.length === 0
  ) {
    return [];
  }
  return acct.models;
}

export function mapHarnessSourceModels(
  reportedModels: readonly OarRuntimeModel[],
  harnessId: string,
  teamId: string,
): ModelSourceModel[] {
  return reportedModels.map((m) => {
    const supportsFastMode =
      m.supportsFastMode === true ||
      modelSupportsFastMode(m.id, { runtime: harnessId, provider: harnessId });
    const free = isFreeModel(m.id, m.name, m);
    const description =
      typeof m.description === 'string' && m.description.trim() !== ''
        ? m.description.trim().slice(0, 512)
        : undefined;
    return {
      id: m.id,
      name: normalizeModelDisplayName(m.id, m.name, m),
      ...(m.default === true ? { default: true as const } : {}),
      ...(description !== undefined ? { description } : {}),
      liveness: getModelLiveness(teamId, harnessId, m.id),
      ...(m.thinkingLevels !== undefined ? { thinkingLevels: [...m.thinkingLevels] } : {}),
      ...(m.thinkingDefault !== undefined ? { thinkingDefault: m.thinkingDefault } : {}),
      ...(m.thinkingDetails !== undefined ? { thinkingDetails: m.thinkingDetails } : {}),
      ...(m.thinkingUnknown === true ? { thinkingUnknown: true as const } : {}),
      ...(supportsFastMode ? { supportsFastMode: true as const } : {}),
      ...(free ? { free: true as const } : {}),
      ...(m.serviceTierDetails !== undefined ? { serviceTierDetails: m.serviceTierDetails } : {}),
    };
  });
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
      const entryModels = entry.models ?? [];
      const vendor = accountVendorOfHarnessRuntime(harness.id);
      const accountModels =
        harness.id !== 'claude' && entryModels.length === 0 && vendor !== null
          ? pickAccountModels(row.capabilities?.accounts?.[vendor])
          : [];
      const reportedModels: readonly OarRuntimeModel[] =
        harness.id === 'claude'
          ? canonicalClaudeModels(entryModels)
          : entryModels.length > 0
            ? entryModels
            : accountModels;
      if (entry.installState !== 'available' && reportedModels.length === 0) continue;
      const models = mapHarnessSourceModels(reportedModels, harness.id, teamId);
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
