import {
  AGENT_FAVORITE_LIST_CORRUPT,
  accountVendorOfHarnessRuntime,
  devinSweVariant,
  devinWireModelAtEffort,
  roleNoteSchema,
  roleTagsSchema,
  type TopModel,
  type TopModelsEnvelope,
  topModelsSchema,
} from '@cairn/shared';
import { and, eq, isNull } from 'drizzle-orm';
import type { Logger } from 'pino';
import type { Db } from '../../db/client.js';
import { machine, provider, teamTopModels } from '../../db/schema.js';
import { nowMs } from '../../lib/ids.js';
import { machineRowDisplayName } from '../machines/machine-display.js';
import { runnerHasUsableVendorAccount } from '../machines/runner-account-eligibility.js';
import { harnessRuntimeForTeamProvider } from '../tasks/dispatch-eligibility.js';
import { isTeamAutomaticAccountSwitchingEnabled } from './account-switch-effects.js';
import { getModelLiveness } from './model-liveness.js';
import { getModelSources, listActiveTeamMachines } from './providers.js';
import { providerRefusal } from './routing-rules.js';

type FavoriteStore = Pick<Db, 'select' | 'insert'>;

type StoredFavorites =
  | { state: 'absent' }
  | { state: 'invalid'; updatedAt: number }
  | { state: 'ok'; models: TopModel[]; updatedAt: number };

function parseStored(raw: string): TopModel[] | null {
  try {
    const parsed = topModelsSchema.safeParse(JSON.parse(raw));
    return parsed.success ? parsed.data : null;
  } catch {
    return null;
  }
}

function canonicalModelId(providerId: string, modelId: string): string {
  return providerId === 'devin' ? (devinSweVariant(modelId)?.baseId ?? modelId) : modelId;
}

function hydrated(model: TopModel): TopModel {
  const legacy = model.provider === 'devin' ? devinSweVariant(model.modelId) : null;
  const base =
    legacy === null
      ? model
      : { ...model, modelId: legacy.baseId, thinkingLevel: model.thinkingLevel ?? legacy.level };
  const roleNote = roleNoteSchema.nullable().optional().parse(base.roleNote);
  const tags = roleTagsSchema.optional().parse(base.tags);
  return {
    ...base,
    ...(roleNote !== undefined ? { roleNote } : {}),
    ...(tags !== undefined ? { tags } : {}),
  };
}

function storedFavorites(db: FavoriteStore, teamId: string, logger?: Logger): StoredFavorites {
  const row = db
    .select({ models: teamTopModels.models, updatedAt: teamTopModels.updatedAt })
    .from(teamTopModels)
    .where(eq(teamTopModels.teamId, teamId))
    .get();
  if (row === undefined) return { state: 'absent' };
  const models = parseStored(row.models);
  if (models === null) {
    logger?.warn({ teamId }, 'stored top models are invalid; serving none');
    return { state: 'invalid', updatedAt: row.updatedAt };
  }
  return { state: 'ok', models, updatedAt: row.updatedAt };
}

export function readTopModels(
  db: FavoriteStore,
  teamId: string,
  logger?: Logger,
): TopModelsEnvelope {
  const stored = storedFavorites(db, teamId, logger);
  return stored.state === 'ok'
    ? { models: stored.models.map(hydrated), updatedAt: stored.updatedAt }
    : { models: null, updatedAt: stored.state === 'invalid' ? stored.updatedAt : null };
}

export function writeTopModels(
  db: FavoriteStore,
  teamId: string,
  models: TopModel[],
): TopModelsEnvelope {
  const stored = storedFavorites(db, teamId);
  const previous = stored.state === 'ok' ? stored.models : [];
  const parsedInput = topModelsSchema.parse(models);
  const normalized: TopModel[] = [];
  for (const raw of parsedInput) {
    const item = hydrated(raw);
    if (favoriteModelOf(normalized, item) === undefined) {
      normalized.push(item);
    }
  }
  const serialized = JSON.stringify(
    normalized.map((model) => {
      const old = previous.find((candidate) => {
        const view = hydrated(candidate);
        return (
          view.provider === 'devin' &&
          view.provider === model.provider &&
          view.modelId === model.modelId &&
          view.thinkingLevel === model.thinkingLevel
        );
      });
      const base = old ?? {
        ...model,
        modelId:
          devinWireModelAtEffort(model.provider, model.modelId, model.thinkingLevel) ??
          model.modelId,
      };
      return {
        ...base,
        ...(model.roleNote !== undefined ? { roleNote: model.roleNote } : {}),
        ...(model.tags !== undefined ? { tags: model.tags } : {}),
      };
    }),
  );
  const previousVersion = stored.state === 'absent' ? 0 : stored.updatedAt;
  const updatedAt = Math.max(Date.now(), previousVersion + 1);
  db.insert(teamTopModels)
    .values({ teamId, models: serialized, updatedAt })
    .onConflictDoUpdate({ target: teamTopModels.teamId, set: { models: serialized, updatedAt } })
    .run();
  return { models: normalized, updatedAt };
}

function favoriteModelOf(
  models: readonly TopModel[] | null,
  ref: { provider: string; modelId: string },
): TopModel | undefined {
  const targetId = canonicalModelId(ref.provider, ref.modelId);
  return (models ?? []).find(
    (model) =>
      model.provider === ref.provider &&
      canonicalModelId(model.provider, model.modelId) === targetId,
  );
}

export function isTopModelMember(
  db: FavoriteStore,
  teamId: string,
  modelRef: string | undefined,
): boolean {
  if (!modelRef) return false;
  const trimmed = modelRef.trim();
  if (!trimmed) return false;
  const models = readTopModels(db, teamId).models ?? [];
  const slash = trimmed.indexOf('/');
  if (slash > 0) {
    const provider = trimmed.slice(0, slash);
    const modelId = trimmed.slice(slash + 1);
    return favoriteModelOf(models, { provider, modelId }) !== undefined;
  }
  return models.some(
    (m) => canonicalModelId(m.provider, m.modelId) === canonicalModelId(m.provider, trimmed),
  );
}

export function isTopModelAvailable(
  db: Pick<Db, 'select'>,
  teamId: string,
  model: TopModel,
): boolean {
  if (getModelLiveness(teamId, model.provider, model.modelId) === 'dead') return false;
  if (harnessRuntimeForTeamProvider(db, teamId, model.provider) === 'pi') {
    return providerRefusal(db, teamId, model.provider) === null;
  }
  return true;
}

export function listAvailableTopModels(db: Db, teamId: string): TopModel[] {
  const models = readTopModels(db, teamId).models ?? [];
  return models.filter((m) => isTopModelAvailable(db, teamId, m));
}

function normalizeProviderAlias(value: string): string {
  const trimmed = value.trim();
  if (trimmed === 'claude') return 'claude-code';
  return trimmed;
}

function resolveMachineFilterId(db: Db, teamId: string, rawMachine?: string): string | undefined {
  const trimmed = rawMachine?.trim();
  if (!trimmed) return undefined;
  const rows = db
    .select({ id: machine.id, name: machine.name, capabilities: machine.capabilities })
    .from(machine)
    .where(and(eq(machine.teamId, teamId), isNull(machine.retiredAt)))
    .all();
  const byId = rows.find((r) => r.id === trimmed);
  if (byId) return byId.id;
  const byName =
    rows.find((r) => r.name.toLowerCase() === trimmed.toLowerCase()) ??
    rows.find((r) => machineRowDisplayName(r).toLowerCase() === trimmed.toLowerCase());
  return byName?.id ?? trimmed;
}

export interface LiveModelCatalogSource {
  provider: string;
  runtime: string;
  providerLabel?: string;
  machineId?: string;
  hostname?: string;
  runnable: boolean;
  models: Array<{ ref: string; id: string; name: string }>;
}

export interface LiveModelCatalogResult {
  topModels: Array<{
    ref: string;
    provider: string;
    modelId: string;
    thinkingLevel: string | null;
    roleNote?: string | null;
    tags?: string[];
  }>;
  sources: LiveModelCatalogSource[];
  models: string[];
}

function reportedDevinIds(db: Db, machineId: string | undefined): readonly string[] {
  if (machineId === undefined) return [];
  const row = db
    .select({ capabilities: machine.capabilities })
    .from(machine)
    .where(eq(machine.id, machineId))
    .get();
  return row?.capabilities?.devin?.models?.map((m) => m.id) ?? [];
}

function launchableDevinWireId(familyId: string, reported: readonly string[]): string | null {
  const canonical = devinWireModelAtEffort('devin', familyId, null) ?? familyId;
  if (reported.length === 0) return canonical;
  if (reported.includes(canonical)) return canonical;
  return reported.find((id) => (devinSweVariant(id)?.baseId ?? id) === familyId) ?? null;
}

export function listLiveModelCatalog(
  db: Db,
  teamId: string,
  opts: { provider?: string; machineId?: string; runnableOnly?: boolean } = {},
): LiveModelCatalogResult {
  const filterProv = opts.provider ? normalizeProviderAlias(opts.provider) : undefined;
  const filterMachineId = resolveMachineFilterId(db, teamId, opts.machineId);
  const runnableOnly = opts.runnableOnly ?? false;
  const envelope = getModelSources({ db }, teamId);
  const machinesById = new Map(listActiveTeamMachines(db, teamId).map((row) => [row.id, row]));
  const switchesAccounts = isTeamAutomaticAccountSwitchingEnabled({ db }, teamId);
  const now = nowMs();
  const seenRefs = new Set<string>();
  const flatModels: string[] = [];
  const sources: LiveModelCatalogSource[] = [];

  for (const src of envelope.sources) {
    const srcProvider = normalizeProviderAlias(src.provider ?? src.runtime);
    const srcRuntime = normalizeProviderAlias(src.runtime);
    if (
      filterProv !== undefined &&
      srcProvider !== filterProv &&
      srcRuntime !== filterProv &&
      src.provider !== opts.provider?.trim() &&
      src.runtime !== opts.provider?.trim()
    ) {
      continue;
    }
    if (
      filterMachineId !== undefined &&
      src.machineId !== undefined &&
      src.machineId !== filterMachineId
    ) {
      continue;
    }
    const machineRow = src.machineId !== undefined ? machinesById.get(src.machineId) : undefined;
    const isMachineDispatchable =
      machineRow === undefined || (machineRow.online && machineRow.acceptsAutoDispatch);
    if (runnableOnly && (!src.runnable || !isMachineDispatchable)) continue;

    const vendor = accountVendorOfHarnessRuntime(src.runtime);
    const isModelQuotaUsable = (wireId: string): boolean =>
      vendor === null ||
      machineRow === undefined ||
      runnerHasUsableVendorAccount(machineRow.capabilities?.accounts, vendor, {
        switchesAccounts,
        model: wireId,
        now,
      }) !== false;

    const allModels: Array<{ ref: string; id: string; name: string }> = [];
    const usableModels: Array<{ ref: string; id: string; name: string }> = [];
    const reportedIds = srcRuntime === 'devin' ? reportedDevinIds(db, src.machineId) : [];
    for (const m of src.models) {
      if (!m.id) continue;
      const wireId = srcRuntime === 'devin' ? launchableDevinWireId(m.id, reportedIds) : m.id;
      if (wireId === null) continue;
      const ref = `${srcProvider}/${wireId}`;
      const entry = { ref, id: wireId, name: m.name || wireId };
      allModels.push(entry);
      if (isModelQuotaUsable(wireId)) {
        usableModels.push(entry);
      }
    }
    const models =
      runnableOnly ||
      (usableModels.length > 0 &&
        vendor !== null &&
        machineRow?.capabilities?.accounts?.[vendor] !== undefined)
        ? usableModels
        : allModels;
    const sourceRunnable =
      src.runnable === true &&
      isMachineDispatchable &&
      (allModels.length === 0 ? isModelQuotaUsable('') : usableModels.length > 0);
    if (runnableOnly && (!sourceRunnable || (allModels.length > 0 && models.length === 0))) {
      continue;
    }
    for (const m of models) {
      if (!seenRefs.has(m.ref)) {
        seenRefs.add(m.ref);
        flatModels.push(m.ref);
      }
    }
    sources.push({
      provider: srcProvider,
      runtime: src.runtime,
      ...(src.providerLabel !== undefined ? { providerLabel: src.providerLabel } : {}),
      ...(src.machineId !== undefined ? { machineId: src.machineId } : {}),
      ...(src.hostname !== undefined ? { hostname: src.hostname } : {}),
      runnable: sourceRunnable,
      models,
    });
  }

  const devinSources = sources.filter((src) => src.runtime === 'devin');
  const liveDevinIds = devinSources.flatMap((src) => src.models.map((m) => m.id));
  const topModels = listAvailableTopModels(db, teamId)
    .filter((m) => filterProv === undefined || normalizeProviderAlias(m.provider) === filterProv)
    .filter(
      (m) =>
        m.provider !== 'devin' ||
        devinSources.length === 0 ||
        (liveDevinIds.length > 0 &&
          selectLiveDevinWireModel(liveDevinIds, m.modelId, m.thinkingLevel) !== null),
    )
    .map((m) => ({
      ref: `${m.provider}/${m.modelId}`,
      provider: m.provider,
      modelId: m.modelId,
      thinkingLevel: m.thinkingLevel ?? null,
      ...(m.roleNote != null && m.roleNote !== '' ? { roleNote: m.roleNote } : {}),
      ...(Array.isArray(m.tags) && m.tags.length > 0 ? { tags: m.tags } : {}),
    }));

  return { topModels, sources, models: flatModels };
}

export function selectLiveDevinWireModel(
  liveModelIds: readonly string[],
  modelId: string,
  thinkingLevel?: string | null,
): string | null {
  if (liveModelIds.includes(modelId)) {
    return modelId;
  }
  const canonical = devinWireModelAtEffort('devin', modelId, thinkingLevel) ?? modelId;
  if (liveModelIds.length === 0 || liveModelIds.includes(canonical)) {
    return canonical;
  }
  return null;
}

export function resolveLiveDevinWireModel(
  db: Db,
  teamId: string,
  modelId: string,
  thinkingLevel?: string | null,
  opts: { machineId?: string } = {},
): string | null {
  const scopedCatalog =
    opts.machineId !== undefined
      ? listLiveModelCatalog(db, teamId, { provider: 'devin', machineId: opts.machineId })
      : null;
  const scopedIds = scopedCatalog?.sources.flatMap((src) => src.models.map((m) => m.id)) ?? [];
  const liveIds =
    scopedIds.length > 0
      ? scopedIds
      : listLiveModelCatalog(db, teamId, { provider: 'devin' }).sources.flatMap((src) =>
          src.models.map((m) => m.id),
        );
  return selectLiveDevinWireModel(liveIds, modelId, thinkingLevel);
}

export interface LiveModelValidationResult {
  ok: boolean;
  canonical?: { provider: string; modelId: string };
  validModels: string[];
  reason?: string;
}

export function validateLiveModelRef(
  db: Db,
  teamId: string,
  ref: { provider: string; modelId: string },
  opts: { machineId?: string } = {},
): LiveModelValidationResult {
  const normProv = normalizeProviderAlias(ref.provider);
  const modelId = ref.modelId.trim();
  const catalogForProvider = listLiveModelCatalog(db, teamId, {
    provider: normProv,
    ...(opts.machineId !== undefined ? { machineId: opts.machineId } : {}),
  });
  const providerModels = catalogForProvider.models;

  if (
    providerModels.length > 0 ||
    (normProv === 'devin' && catalogForProvider.sources.length > 0)
  ) {
    const exactRef = `${normProv}/${modelId}`;
    if (providerModels.includes(exactRef)) {
      return {
        ok: true,
        canonical: { provider: ref.provider.trim(), modelId },
        validModels: providerModels,
      };
    }
    if (normProv === 'devin') {
      const defaultWire = devinWireModelAtEffort('devin', modelId, null);
      if (defaultWire !== null && providerModels.includes(`devin/${defaultWire}`)) {
        return {
          ok: true,
          canonical: { provider: 'devin', modelId: defaultWire },
          validModels: providerModels,
        };
      }
    }
    return {
      ok: false,
      validModels: providerModels,
      reason: `Model "${ref.provider}/${modelId}" is not in the live catalog for "${normProv}".`,
    };
  }

  const top = readTopModels(db, teamId).models ?? [];
  const inTop = favoriteModelOf(top, { provider: ref.provider, modelId });
  if (inTop !== undefined) {
    return {
      ok: true,
      canonical: { provider: inTop.provider, modelId: inTop.modelId },
      validModels: [`${inTop.provider}/${inTop.modelId}`],
    };
  }
  const provRow = db
    .select({ providerId: provider.providerId, models: provider.models })
    .from(provider)
    .where(and(eq(provider.teamId, teamId), eq(provider.providerId, ref.provider)))
    .get();
  if (provRow?.models.some((m) => m.id === modelId)) {
    return {
      ok: true,
      canonical: { provider: provRow.providerId, modelId },
      validModels: provRow.models.map((m) => `${provRow.providerId}/${m.id}`),
    };
  }

  const fullCatalog = listLiveModelCatalog(db, teamId, {
    ...(opts.machineId !== undefined ? { machineId: opts.machineId } : {}),
  });
  return {
    ok: false,
    validModels: fullCatalog.models,
    reason: `Unknown or unavailable model "${ref.provider}/${modelId}".`,
  };
}

export function resolveTopModelRef(
  db: Db,
  teamId: string,
  rawModel: string,
  opts: { machineId?: string } = {},
): { provider: string; modelId: string } | null {
  const trimmed = rawModel.trim();
  if (!trimmed) return null;
  const slash = trimmed.indexOf('/');
  if (slash > 0) {
    const prov = trimmed.slice(0, slash).trim();
    const modelId = trimmed.slice(slash + 1).trim();
    if (!prov || !modelId) return null;
    const checked = validateLiveModelRef(db, teamId, { provider: prov, modelId }, opts);
    return checked.ok ? (checked.canonical ?? { provider: prov, modelId }) : null;
  }
  const top = readTopModels(db, teamId).models ?? [];
  const inTop = top.find((m) => m.modelId === trimmed);
  if (inTop) return { provider: inTop.provider, modelId: inTop.modelId };
  const provRows = db
    .select({ providerId: provider.providerId, models: provider.models })
    .from(provider)
    .where(eq(provider.teamId, teamId))
    .all();
  for (const row of provRows) {
    if (row.models.some((m) => m.id === trimmed)) {
      return { provider: row.providerId, modelId: trimmed };
    }
  }
  const catalog = listLiveModelCatalog(db, teamId, opts);
  for (const src of catalog.sources) {
    if (src.models.some((m) => m.id === trimmed)) {
      return { provider: src.provider, modelId: trimmed };
    }
    if (src.provider === 'devin') {
      const wireId = devinWireModelAtEffort('devin', trimmed, null);
      if (wireId !== null && src.models.some((m) => m.id === wireId)) {
        return { provider: src.provider, modelId: wireId };
      }
    }
  }
  return null;
}

export function formatTopModelsPromptSection(
  db: Db,
  teamId: string,
  opts: { includeRoleMetadata?: boolean } = {},
): string {
  const models = listAvailableTopModels(db, teamId);
  if (models.length === 0) return '';
  const includeMeta = opts.includeRoleMetadata === true;
  const lines = models.map((m, idx) => {
    const base = `${idx + 1}. \`${m.provider}/${m.modelId}\``;
    if (!includeMeta) return base;
    const tagPart = Array.isArray(m.tags) && m.tags.length > 0 ? ` [${m.tags.join(', ')}]` : '';
    const notePart = m.roleNote != null && m.roleNote !== '' ? ` — ${m.roleNote}` : '';
    return `${base}${tagPart}${notePart}`;
  });
  return [
    '## 常用模型 (Team Top Models)',
    'Use this ordered pool for `dispatch_task` and `call_helper` (use structured role notes/tags when matching owner intent):',
    ...lines,
    '- Default: omit `model` on `dispatch_task` to select #1 (trying in list order if unavailable, falling back to Coordinator model only when empty).',
    '- Explicit preference: pass `model: "<provider>/<modelId>"` when the owner names a model in chat, Memory, or Project Instructions.',
  ].join('\n');
}
