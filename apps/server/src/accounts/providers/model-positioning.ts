import { createHash } from 'node:crypto';
import {
  devinSweVariant,
  isDeprecatedPresetModel,
  type ModelCostRates,
  type SecretBox,
  type TopModel,
  type WebToolOutput,
} from '@cairn/shared';
import { eq } from 'drizzle-orm';
import type { Logger } from 'pino';
import type { Db } from '../../db/client.js';
import { modelFactCache } from '../../db/schema.js';
import { executeWebSearch } from '../../integrations/web-search.js';
import { catalogModelMetadata } from './provider-catalog.js';

export type OrganizerQuotaHealth = 'healthy' | 'low' | 'unknown';

export interface OrganizerCandidateModel {
  provider: string;
  modelId: string;
  label: string;
  providerLabel: string;
  quotaHealth: OrganizerQuotaHealth;
  vendorDefault?: true;
  runtimeDescription?: string;
  free?: true;
  thinkingLevels?: readonly string[];
  supportsFastMode?: true;
  providerCost?: ModelCostRates;
  providerContextWindow?: number;
  providerMaxTokens?: number;
  providerInput?: readonly ('text' | 'image')[];
}

export type PositioningSourceLayer = 'runtime' | 'catalog' | 'web' | 'unknown';

export interface ModelPositioningFact {
  provider: string;
  modelId: string;
  key: string;
  source: PositioningSourceLayer;
  verified: boolean;
  vendorDefault: boolean;
  runtimeDescription: string | null;
  contextWindow: number | null;
  maxTokens: number | null;
  reasoning: boolean | null;
  input: readonly ('text' | 'image')[] | null;
  cost: ModelCostRates | null;
  free: boolean;
  deprecated: boolean;
  olderGeneration: boolean;
  newerSiblingId: string | null;
  webSummary: string | null;
  webSourceUrl: string | null;
  fromCache: boolean;
}

export type WebFactSearchFn = (
  teamId: string,
  query: string,
  signal: AbortSignal,
) => Promise<Pick<WebToolOutput, 'results'> | null>;

export interface ResolvePositioningDeps {
  db: Db;
  box?: SecretBox;
  logger?: Logger;
  webSearch?: WebFactSearchFn;
}

export interface ResolvePositioningResult {
  facts: Map<string, ModelPositioningFact>;
  cacheHits: number;
  webLookups: number;
  unverifiedCount: number;
}

const WEB_HIT_TTL_MS = 7 * 24 * 60 * 60 * 1000;
const WEB_MISS_TTL_MS = 24 * 60 * 60 * 1000;
const MAX_WEB_LOOKUPS_PER_RUN = 8;
const WEB_CONCURRENCY = 3;
const WEB_LOOKUP_TIMEOUT_MS = 6_000;
const MAX_WEB_SUMMARY_CHARS = 240;

export function canonicalPositioningModelId(providerId: string, modelId: string): string {
  return providerId === 'devin' ? (devinSweVariant(modelId)?.baseId ?? modelId) : modelId;
}

export function positioningModelKey(provider: string, modelId: string): string {
  return `${provider}\0${canonicalPositioningModelId(provider, modelId)}`;
}

interface ParsedModelVersion {
  family: string;
  version: number[];
}

const TRAILING_DATE_RE = /-(?:20\d{6}|\d{4})$/;
const VERSIONED_MODEL_RE = /^([a-z][a-z0-9]*(?:-[a-z]+)*?)-(\d+(?:[.-]\d+){0,2})(?:-(.+))?$/i;

function parseModelVersion(modelId: string): ParsedModelVersion | null {
  const cleaned = modelId.trim().toLowerCase().replace(TRAILING_DATE_RE, '');
  const match = cleaned.match(VERSIONED_MODEL_RE);
  if (!match) return null;
  const prefix = match[1];
  const verRaw = match[2];
  const suffix = match[3] ?? '';
  if (!prefix || !verRaw) return null;
  // Normalize separators and drop transient preview/latest markers from family identity.
  const suffixTokens = suffix
    .split('-')
    .filter((tok) => tok !== '' && tok !== 'preview' && tok !== 'latest' && tok !== 'it');
  const family = suffixTokens.length > 0 ? `${prefix}:${suffixTokens.join('-')}` : prefix;
  const version = verRaw.split(/[.-]/).map((n) => Number.parseInt(n, 10));
  if (version.some((n) => !Number.isFinite(n))) return null;
  return { family, version };
}

function compareVersions(a: readonly number[], b: readonly number[]): number {
  const len = Math.max(a.length, b.length);
  for (let i = 0; i < len; i += 1) {
    const va = a[i] ?? 0;
    const vb = b[i] ?? 0;
    if (va !== vb) return va - vb;
  }
  return 0;
}

function annotateOlderGenerations(
  candidates: readonly OrganizerCandidateModel[],
  facts: Map<string, ModelPositioningFact>,
): void {
  const byProviderFamily = new Map<
    string,
    Array<{ key: string; modelId: string; version: number[]; deprecated: boolean }>
  >();
  const byProviderBrand = new Map<
    string,
    Array<{ key: string; modelId: string; major: number; version: number[]; deprecated: boolean }>
  >();
  for (const c of candidates) {
    const key = positioningModelKey(c.provider, c.modelId);
    const parsed = parseModelVersion(canonicalPositioningModelId(c.provider, c.modelId));
    if (!parsed) continue;
    const fact = facts.get(key);
    const deprecated = fact?.deprecated === true;
    const groupKey = `${c.provider}\0${parsed.family}`;
    const list = byProviderFamily.get(groupKey) ?? [];
    list.push({ key, modelId: c.modelId, version: parsed.version, deprecated });
    byProviderFamily.set(groupKey, list);

    const baseBrand = parsed.family.split(/[:-]/)[0];
    const major = parsed.version[0];
    if (baseBrand && typeof major === 'number' && Number.isFinite(major)) {
      const brandKey = `${c.provider}\0${baseBrand}`;
      const brandList = byProviderBrand.get(brandKey) ?? [];
      brandList.push({ key, modelId: c.modelId, major, version: parsed.version, deprecated });
      byProviderBrand.set(brandKey, brandList);
    }
  }
  for (const list of byProviderFamily.values()) {
    if (list.length < 2) continue;
    const activeList = list.filter((item) => !item.deprecated);
    const pool = activeList.length > 0 ? activeList : list;
    let best = pool[0];
    if (!best) continue;
    for (const item of pool.slice(1)) {
      if (compareVersions(item.version, best.version) > 0) {
        best = item;
      }
    }
    for (const item of list) {
      if (compareVersions(item.version, best.version) < 0) {
        const fact = facts.get(item.key);
        if (fact) {
          fact.olderGeneration = true;
          fact.newerSiblingId = best.modelId;
        }
      }
    }
  }
  for (const list of byProviderBrand.values()) {
    if (list.length < 2) continue;
    const activeList = list.filter((item) => !item.deprecated);
    if (activeList.length < 2) continue;
    let best = activeList[0];
    if (!best) continue;
    for (const item of activeList.slice(1)) {
      if (compareVersions(item.version, best.version) > 0) {
        best = item;
      }
    }
    for (const item of list) {
      if (item.major < best.major) {
        const fact = facts.get(item.key);
        if (fact && !fact.olderGeneration) {
          fact.olderGeneration = true;
          fact.newerSiblingId = best.modelId;
        }
      }
    }
  }
}

function buildWebFactQuery(c: OrganizerCandidateModel): string {
  const vendorHint =
    c.providerLabel && c.providerLabel !== c.provider ? c.providerLabel : c.provider;
  return `${vendorHint} ${c.modelId} official model overview strengths use cases`;
}

function summarizeWebResults(results: readonly { title: string; text: string; url: string }[]): {
  summary: string | null;
  url: string | null;
} {
  for (const row of results) {
    const raw = (row.text || row.title || '').replace(/\s+/g, ' ').trim();
    if (raw === '') continue;
    const summary = Array.from(raw).slice(0, MAX_WEB_SUMMARY_CHARS).join('');
    const url = typeof row.url === 'string' && /^https?:\/\//i.test(row.url) ? row.url : null;
    return { summary, url };
  }
  return { summary: null, url: null };
}

function defaultWebFactSearch(deps: ResolvePositioningDeps): WebFactSearchFn | null {
  if (deps.webSearch) return deps.webSearch;
  if (!deps.box) return null;
  const box = deps.box;
  return async (teamId, query, signal) => {
    try {
      return await executeWebSearch({ db: deps.db, box }, teamId, { query, maxResults: 3 }, signal);
    } catch {
      return null;
    }
  };
}

function readCachedFact(db: Db, cacheKey: string, now: number) {
  const row = db.select().from(modelFactCache).where(eq(modelFactCache.cacheKey, cacheKey)).get();
  if (!row || row.expiresAt <= now) return null;
  return row;
}

function writeCachedFact(
  db: Db,
  input: {
    cacheKey: string;
    provider: string;
    modelId: string;
    source: 'web' | 'unknown';
    summary: string | null;
    sourceUrl: string | null;
    now: number;
  },
): void {
  const ttl = input.source === 'web' ? WEB_HIT_TTL_MS : WEB_MISS_TTL_MS;
  db.insert(modelFactCache)
    .values({
      cacheKey: input.cacheKey,
      provider: input.provider,
      modelId: input.modelId,
      source: input.source,
      summary: input.summary,
      sourceUrl: input.sourceUrl,
      fetchedAt: input.now,
      expiresAt: input.now + ttl,
    })
    .onConflictDoUpdate({
      target: modelFactCache.cacheKey,
      set: {
        source: input.source,
        summary: input.summary,
        sourceUrl: input.sourceUrl,
        fetchedAt: input.now,
        expiresAt: input.now + ttl,
      },
    })
    .run();
}

async function runWithConcurrency<T>(
  items: readonly T[],
  limit: number,
  worker: (item: T) => Promise<void>,
): Promise<void> {
  let cursor = 0;
  const runners = Array.from({ length: Math.min(limit, items.length) }, async () => {
    while (cursor < items.length) {
      const idx = cursor++;
      const item = items[idx];
      if (item !== undefined) await worker(item);
    }
  });
  await Promise.all(runners);
}

export async function resolveCandidatePositioningFacts(
  deps: ResolvePositioningDeps,
  teamId: string,
  candidates: readonly OrganizerCandidateModel[],
  now: number,
): Promise<ResolvePositioningResult> {
  const facts = new Map<string, ModelPositioningFact>();
  const needsWebLookup: Array<{ candidate: OrganizerCandidateModel; fact: ModelPositioningFact }> =
    [];
  let cacheHits = 0;

  for (const c of candidates) {
    const key = positioningModelKey(c.provider, c.modelId);
    const catalogMeta = catalogModelMetadata(c.provider, c.modelId);
    const runtimeDesc =
      typeof c.runtimeDescription === 'string' && c.runtimeDescription.trim() !== ''
        ? c.runtimeDescription.trim().slice(0, 512)
        : null;
    const vendorDefault = c.vendorDefault === true;
    const hasRuntimeFact = vendorDefault || runtimeDesc !== null;
    const hasProviderMeta =
      c.providerContextWindow !== undefined ||
      c.providerCost !== undefined ||
      c.providerMaxTokens !== undefined;
    const hasCatalogFact = catalogMeta !== null || hasProviderMeta;
    const deprecated =
      catalogMeta?.deprecated === true || isDeprecatedPresetModel(c.provider, c.modelId);
    const source: PositioningSourceLayer = hasRuntimeFact
      ? 'runtime'
      : hasCatalogFact
        ? 'catalog'
        : 'unknown';

    const fact: ModelPositioningFact = {
      provider: c.provider,
      modelId: c.modelId,
      key,
      source,
      verified: hasRuntimeFact || hasCatalogFact,
      vendorDefault,
      runtimeDescription: runtimeDesc,
      contextWindow: c.providerContextWindow ?? catalogMeta?.contextWindow ?? null,
      maxTokens: c.providerMaxTokens ?? catalogMeta?.maxTokens ?? null,
      reasoning:
        catalogMeta !== null
          ? catalogMeta.reasoning
          : c.thinkingLevels !== undefined
            ? c.thinkingLevels.length > 0
            : null,
      input: c.providerInput ?? catalogMeta?.input ?? null,
      cost: c.providerCost ?? catalogMeta?.cost ?? null,
      free: c.free === true,
      deprecated,
      olderGeneration: false,
      newerSiblingId: null,
      webSummary: null,
      webSourceUrl: null,
      fromCache: false,
    };
    facts.set(key, fact);

    if (!hasRuntimeFact && !hasCatalogFact) {
      const cached = readCachedFact(deps.db, key, now);
      if (cached !== null) {
        cacheHits += 1;
        fact.fromCache = true;
        if (cached.source === 'web' && cached.summary) {
          fact.source = 'web';
          fact.verified = true;
          fact.webSummary = cached.summary;
          fact.webSourceUrl = cached.sourceUrl ?? null;
        }
      } else {
        needsWebLookup.push({ candidate: c, fact });
      }
    }
  }

  let webLookups = 0;
  const searchFn = needsWebLookup.length > 0 ? defaultWebFactSearch(deps) : null;
  if (searchFn !== null && needsWebLookup.length > 0) {
    const batch = needsWebLookup.slice(0, MAX_WEB_LOOKUPS_PER_RUN);
    await runWithConcurrency(batch, WEB_CONCURRENCY, async ({ candidate, fact }) => {
      webLookups += 1;
      const controller = new AbortController();
      const timer = setTimeout(() => controller.abort(), WEB_LOOKUP_TIMEOUT_MS);
      try {
        const out = await searchFn(teamId, buildWebFactQuery(candidate), controller.signal);
        const picked = out?.results
          ? summarizeWebResults(out.results)
          : { summary: null, url: null };
        if (picked.summary !== null) {
          fact.source = 'web';
          fact.verified = true;
          fact.webSummary = picked.summary;
          fact.webSourceUrl = picked.url;
          writeCachedFact(deps.db, {
            cacheKey: fact.key,
            provider: fact.provider,
            modelId: fact.modelId,
            source: 'web',
            summary: picked.summary,
            sourceUrl: picked.url,
            now,
          });
        } else {
          writeCachedFact(deps.db, {
            cacheKey: fact.key,
            provider: fact.provider,
            modelId: fact.modelId,
            source: 'unknown',
            summary: null,
            sourceUrl: null,
            now,
          });
        }
      } catch {
        // Leave unverified without fabricating facts.
      } finally {
        clearTimeout(timer);
      }
    });
  }

  annotateOlderGenerations(candidates, facts);

  let unverifiedCount = 0;
  for (const fact of facts.values()) {
    if (!fact.verified) unverifiedCount += 1;
  }

  return { facts, cacheHits, webLookups, unverifiedCount };
}

export function promoteCurrentGenPrimary(
  models: readonly TopModel[],
  facts: ReadonlyMap<string, ModelPositioningFact>,
  quotaByKey: ReadonlyMap<string, OrganizerQuotaHealth>,
): TopModel[] {
  if (models.length <= 1) return [...models];
  const first = models[0];
  if (!first) return [...models];
  const firstKey = positioningModelKey(first.provider, first.modelId);
  const firstFact = facts.get(firstKey);
  const firstWeak =
    firstFact?.deprecated === true ||
    firstFact?.olderGeneration === true ||
    firstFact?.verified === false;
  if (!firstWeak) return [...models];

  const isBetterPrimary = (m: TopModel) => {
    const key = positioningModelKey(m.provider, m.modelId);
    const fact = facts.get(key);
    const quota = quotaByKey.get(key) ?? 'unknown';
    return Boolean(fact?.verified && !fact.deprecated && !fact.olderGeneration && quota !== 'low');
  };

  let bestIdx = models.findIndex(
    (m, idx) =>
      idx > 0 &&
      isBetterPrimary(m) &&
      facts.get(positioningModelKey(m.provider, m.modelId))?.vendorDefault === true,
  );
  if (bestIdx === -1) {
    bestIdx = models.findIndex((m, idx) => idx > 0 && isBetterPrimary(m));
  }
  if (bestIdx === -1) {
    // Relax low-quota constraint if every current-gen verified model happens to be low.
    bestIdx = models.findIndex((m, idx) => {
      if (idx === 0) return false;
      const fact = facts.get(positioningModelKey(m.provider, m.modelId));
      return Boolean(fact?.verified && !fact.deprecated && !fact.olderGeneration);
    });
  }
  if (bestIdx <= 0) return [...models];
  const promoted = models[bestIdx];
  if (!promoted) return [...models];
  return [promoted, ...models.slice(0, bestIdx), ...models.slice(bestIdx + 1)];
}

export function computeOrganizeInputFingerprint(input: {
  candidates: readonly OrganizerCandidateModel[];
  manualNotes: readonly { provider: string; modelId: string; roleNote: string }[];
  memoryExcerpt: string;
  projectNames: readonly string[];
  locale: string;
}): string {
  const payload = {
    locale: input.locale.trim().toLowerCase(),
    candidates: [...input.candidates]
      .map((c) => ({
        p: c.provider,
        m: canonicalPositioningModelId(c.provider, c.modelId),
        d: c.vendorDefault === true,
        q: c.quotaHealth,
        f: c.free === true,
      }))
      .sort((a, b) => `${a.p}/${a.m}`.localeCompare(`${b.p}/${b.m}`)),
    manualNotes: [...input.manualNotes]
      .map((n) => ({
        p: n.provider,
        m: canonicalPositioningModelId(n.provider, n.modelId),
        r: n.roleNote.trim(),
      }))
      .sort((a, b) => `${a.p}/${a.m}`.localeCompare(`${b.p}/${b.m}`)),
    memory: input.memoryExcerpt,
    projects: [...input.projectNames].sort(),
  };
  return createHash('sha256').update(JSON.stringify(payload)).digest('hex');
}
