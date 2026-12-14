import {
  AGENT_FAVORITE_LIST_CORRUPT,
  devinSweVariant,
  devinWireModelAtEffort,
  type TopModel,
  type TopModelsEnvelope,
  topModelsSchema,
} from '@cairn/shared';
import { eq } from 'drizzle-orm';
import type { Logger } from 'pino';
import type { Db } from '../db/client.js';
import { provider, teamTopModels } from '../db/schema.js';
import { HttpError } from '../lib/errors.js';
import { harnessRuntimeForTeamProvider } from './dispatch-eligibility.js';
import { getModelLiveness } from './model-liveness.js';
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
  return legacy === null
    ? model
    : { ...model, modelId: legacy.baseId, thinkingLevel: model.thinkingLevel ?? legacy.level };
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
  const normalized: TopModel[] = [];
  for (const raw of models) {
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
      return (
        old ?? {
          ...model,
          modelId:
            devinWireModelAtEffort(model.provider, model.modelId, model.thinkingLevel) ??
            model.modelId,
        }
      );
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

export function appendTopModel(
  db: FavoriteStore,
  teamId: string,
  model: TopModel,
): { added: boolean; models: TopModel[] } {
  const stored = storedFavorites(db, teamId);
  if (stored.state === 'invalid') {
    throw new HttpError(409, AGENT_FAVORITE_LIST_CORRUPT);
  }
  const current = stored.state === 'ok' ? stored.models.map(hydrated) : [];
  const next = hydrated(model);
  if (favoriteModelOf(current, next) !== undefined) return { added: false, models: current };
  const models = [...current, next];
  writeTopModels(db, teamId, models);
  return { added: true, models };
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

export function resolveTopModelRef(
  db: Db,
  teamId: string,
  rawModel: string,
): { provider: string; modelId: string } | null {
  const trimmed = rawModel.trim();
  if (!trimmed) return null;
  const slash = trimmed.indexOf('/');
  if (slash > 0) {
    const prov = trimmed.slice(0, slash).trim();
    const modelId = trimmed.slice(slash + 1).trim();
    return prov && modelId ? { provider: prov, modelId } : null;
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
  return null;
}

export function formatTopModelsPromptSection(db: Db, teamId: string): string {
  const models = listAvailableTopModels(db, teamId);
  if (models.length === 0) return '';
  const lines = models.map((m, idx) => `${idx + 1}. \`${m.provider}/${m.modelId}\``);
  return [
    '## 常用模型 (Team Top Models)',
    'Use this ordered pool for `dispatch_task` and `call_helper` (no role or privilege labels):',
    ...lines,
    '- Default: omit `model` on `dispatch_task` to select #1 (trying in list order if unavailable, falling back to Coordinator model only when empty).',
    '- Explicit preference: pass `model: "<provider>/<modelId>"` when the owner names a model in chat, Memory, or Project Instructions.',
  ].join('\n');
}
