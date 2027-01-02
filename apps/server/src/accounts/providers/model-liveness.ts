import { classifyRetryFailure, HTTP_PROBE_TIMEOUT_MS, type SecretBox } from '@cairn/shared';
import { and, eq } from 'drizzle-orm';
import type { Db } from '../../db/client.js';
import { provider } from '../../db/schema.js';
import { harnessRuntimeForTeamProvider } from '../../runtime/tasks/dispatch-eligibility.js';
import { openProviderKey } from './provider-store.js';

interface CachedModel {
  at: number;
  liveness: 'alive' | 'dead' | 'unknown';
}

interface ProviderLivenessCache {
  teamId: string;
  fetchedAt: number;
  models: Map<string, CachedModel>;
}

const catalogCache = new Map<string, ProviderLivenessCache>();
const catalogAttemptAt = new Map<string, number>();
const inFlightCatalogRefreshes = new Map<string, Promise<void>>();
const cacheKeyGenerations = new Map<string, number>();
const teamGenerations = new Map<string, number>();
const minProbeCache = new Map<string, CachedModel>();

export const CATALOG_CACHE_TTL_MS = 60_000;
const MIN_PROBE_TTL_MS = 10 * 60_000;
const DEAD_TTL_MS = MIN_PROBE_TTL_MS;

function generationToken(teamId: string, cacheKey: string): string {
  return `${teamGenerations.get(teamId) ?? 0}:${cacheKeyGenerations.get(cacheKey) ?? 0}`;
}

export function invalidateRelayCatalogCache(teamId: string, providerId?: string): void {
  if (providerId !== undefined) {
    const key = `${teamId}/${providerId}`;
    cacheKeyGenerations.set(key, (cacheKeyGenerations.get(key) ?? 0) + 1);
    catalogCache.delete(key);
    catalogAttemptAt.delete(key);
    inFlightCatalogRefreshes.delete(key);
    return;
  }
  teamGenerations.set(teamId, (teamGenerations.get(teamId) ?? 0) + 1);
  const prefix = `${teamId}/`;
  for (const key of catalogCache.keys()) {
    if (key.startsWith(prefix)) catalogCache.delete(key);
  }
  for (const key of catalogAttemptAt.keys()) {
    if (key.startsWith(prefix)) catalogAttemptAt.delete(key);
  }
  for (const key of inFlightCatalogRefreshes.keys()) {
    if (key.startsWith(prefix)) inFlightCatalogRefreshes.delete(key);
  }
}

export async function refreshRelayCatalog(
  deps: {
    db: Db;
    box: SecretBox;
  },
  teamId: string,
  providerId: string,
  opts?: { force?: boolean },
): Promise<void> {
  const cacheKey = `${teamId}/${providerId}`;
  const force = opts?.force === true;
  if (!force) {
    const now = Date.now();
    const cached = catalogCache.get(cacheKey);
    if (
      cached !== undefined &&
      now >= cached.fetchedAt &&
      now - cached.fetchedAt < CATALOG_CACHE_TTL_MS
    ) {
      return;
    }
    const attemptedAt = catalogAttemptAt.get(cacheKey);
    if (
      attemptedAt !== undefined &&
      now >= attemptedAt &&
      now - attemptedAt < CATALOG_CACHE_TTL_MS
    ) {
      return;
    }
    const existing = inFlightCatalogRefreshes.get(cacheKey);
    if (existing !== undefined) {
      return existing;
    }
  }

  if (harnessRuntimeForTeamProvider(deps.db, teamId, providerId) !== 'pi') return;
  let apiKey: string | null = null;
  try {
    apiKey = openProviderKey(deps, teamId, providerId)?.apiKey ?? null;
  } catch {
    return;
  }
  if (apiKey === null) return;

  const providerRow = deps.db
    .select({ baseUrl: provider.baseUrl })
    .from(provider)
    .where(and(eq(provider.teamId, teamId), eq(provider.providerId, providerId)))
    .get();

  const baseUrl = providerRow?.baseUrl;
  if (!baseUrl) return;

  if (force) {
    cacheKeyGenerations.set(cacheKey, (cacheKeyGenerations.get(cacheKey) ?? 0) + 1);
  }
  const token = generationToken(teamId, cacheKey);
  const root = baseUrl.replace(/(?<!\/)\/+$/, '');
  const url = /\/(?:v\d+|openai)$/i.test(root) ? `${root}/models` : `${root}/v1/models`;
  const run = (async (): Promise<void> => {
    try {
      const res = await fetch(url, {
        headers: { Authorization: `Bearer ${apiKey}` },
        signal: AbortSignal.timeout(HTTP_PROBE_TIMEOUT_MS),
      });
      if (!res.ok) {
        await res.body?.cancel().catch(() => {});
        if (generationToken(teamId, cacheKey) === token) {
          catalogAttemptAt.set(cacheKey, Date.now());
        }
        return;
      }
      const raw = (await res.json()) as {
        data?: Array<{ id?: string }>;
      };
      if (generationToken(teamId, cacheKey) !== token) return;

      const models = new Map<string, CachedModel>();
      const fetchedAt = Date.now();
      for (const item of raw.data ?? []) {
        if (typeof item.id === 'string' && item.id !== '') {
          const prev = catalogCache.get(cacheKey)?.models.get(item.id);
          if (prev?.liveness === 'dead' && fetchedAt - prev.at < DEAD_TTL_MS) {
            models.set(item.id, prev);
          } else {
            models.set(item.id, { at: fetchedAt, liveness: 'alive' });
          }
        }
      }
      catalogCache.set(cacheKey, { teamId, fetchedAt, models });
      catalogAttemptAt.set(cacheKey, fetchedAt);
    } catch {
      if (generationToken(teamId, cacheKey) === token) {
        catalogAttemptAt.set(cacheKey, Date.now());
      }
    }
  })().finally(() => {
    if (inFlightCatalogRefreshes.get(cacheKey) === run) {
      inFlightCatalogRefreshes.delete(cacheKey);
    }
  });
  inFlightCatalogRefreshes.set(cacheKey, run);
  return run;
}

export function markModelDead(teamId: string, providerId: string, modelId: string): void {
  const now = Date.now();
  const cached = catalogCache.get(`${teamId}/${providerId}`);
  if (cached !== undefined) {
    cached.models.set(modelId, { at: now, liveness: 'dead' });
  }
  minProbeCache.set(`${teamId}/${providerId}/${modelId}`, { at: now, liveness: 'dead' });
}

export function noteModelFailure(
  model: { teamId: string; provider: string; modelId: string | null | undefined },
  evidence: { failure: string; reason?: string | null | undefined },
): void {
  const { teamId, provider: providerId } = model;
  const named = model.modelId?.trim() ?? '';
  const modelId = named.startsWith(`${providerId}/`) ? named.slice(providerId.length + 1) : named;
  if (modelId === '') return;
  const gone =
    evidence.failure === 'model_unavailable' ||
    classifyRetryFailure(evidence.reason ?? '').reasonCode === 'model_unavailable';
  if (!gone) return;
  markModelDead(teamId, providerId, modelId);
}

export function getModelLiveness(
  teamId: string,
  providerId: string,
  modelId: string,
): 'alive' | 'dead' | 'unknown' {
  const now = Date.now();
  const cacheKey = `${teamId}/${providerId}/${modelId}`;
  const mpCached = minProbeCache.get(cacheKey);
  if (mpCached !== undefined && now - mpCached.at < MIN_PROBE_TTL_MS) {
    return mpCached.liveness;
  }
  const catCached = catalogCache.get(`${teamId}/${providerId}`)?.models.get(modelId);
  if (catCached === undefined) return 'unknown';
  if (catCached.liveness === 'dead' && now - catCached.at >= DEAD_TTL_MS) {
    return 'unknown';
  }
  return catCached.liveness;
}

export async function refreshAllRelayCatalogs(
  deps: { db: Db; box: SecretBox },
  teamId: string,
  opts?: { force?: boolean },
): Promise<void> {
  const providerIds = [
    ...new Set(
      deps.db
        .select({ providerId: provider.providerId })
        .from(provider)
        .where(eq(provider.teamId, teamId))
        .all()
        .map((p) => p.providerId),
    ),
  ];
  await Promise.allSettled(
    providerIds.map((providerId) => refreshRelayCatalog(deps, teamId, providerId, opts)),
  );
}
