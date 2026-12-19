import { createHash } from 'node:crypto';
import type { ClaudeSubscriptionQuotaWindow, SubscriptionQuotaBalance } from '@cairn/shared';
import { z } from 'zod';
import type { FetchLike } from '../../lib/github.js';

const PROBE_TIMEOUT_MS = 6000;
export const PROVIDER_USAGE_CACHE_TTL_MS = 60_000;
export const PROVIDER_USAGE_ERROR_TTL_MS = 10_000;
const MAX_CACHE_ENTRIES = 128;

const meterSchema = z.object({
  status: z.string().optional(),
  percent: z.number().min(0),
  resetsAt: z.string().optional(),
});

const openCodeGoSchema = z.object({
  usage: z.record(z.string(), meterSchema),
});

const openRouterSchema = z.object({
  data: z.object({
    limit: z.number().nullable().optional(),
    usage: z.number().min(0),
    limit_remaining: z.number().nullable().optional(),
  }),
});

const deepSeekSchema = z.object({
  balance_infos: z.array(
    z.object({
      currency: z.string().min(1).max(8),
      total_balance: z.string(),
    }),
  ),
});

const moonshotSchema = z.object({
  data: z.object({ available_balance: z.number() }),
});

export interface ProviderUsage {
  windows: ClaudeSubscriptionQuotaWindow[];
  balances: SubscriptionQuotaBalance[];
}

const EMPTY: ProviderUsage = { windows: [], balances: [] };

const OPENCODE_GO_METERS: Readonly<Record<string, string>> = {
  rolling: 'five_hour',
  weekly: 'seven_day',
  monthly: 'billing_period',
};

function clamp01(value: number): number {
  return Math.min(1, Math.max(0, value));
}

function originOf(baseUrl: string): string | null {
  try {
    return new URL(baseUrl).origin;
  } catch {
    return null;
  }
}

export function parseOpenCodeGoUsage(body: unknown, observedAt: number): ProviderUsage {
  const parsed = openCodeGoSchema.safeParse(body);
  if (!parsed.success) return EMPTY;
  const windows: ClaudeSubscriptionQuotaWindow[] = [];
  for (const [meter, name] of Object.entries(OPENCODE_GO_METERS)) {
    const value = parsed.data.usage[meter];
    if (value === undefined) continue;
    const resetsAt = value.resetsAt === undefined ? null : Date.parse(value.resetsAt);
    windows.push({
      name,
      utilization: clamp01(value.percent / 100),
      resetsAt: resetsAt === null || Number.isNaN(resetsAt) ? null : resetsAt,
      observedAt,
    });
  }
  return { windows, balances: [] };
}

export function parseOpenRouterKey(body: unknown, observedAt: number): ProviderUsage {
  const parsed = openRouterSchema.safeParse(body);
  if (!parsed.success) return EMPTY;
  const { limit, usage, limit_remaining: remaining } = parsed.data.data;
  if (limit !== null && limit !== undefined && limit > 0) {
    return {
      windows: [
        {
          name: 'credit',
          utilization: clamp01(usage / limit),
          resetsAt: null,
          observedAt,
        },
      ],
      balances: [],
    };
  }
  if (remaining !== null && remaining !== undefined)
    return { windows: [], balances: [{ currency: 'USD', total: remaining }] };
  return EMPTY;
}

export function parseDeepSeekBalance(body: unknown): ProviderUsage {
  const parsed = deepSeekSchema.safeParse(body);
  if (!parsed.success) return EMPTY;
  const balances: SubscriptionQuotaBalance[] = [];
  for (const info of parsed.data.balance_infos) {
    const total = Number(info.total_balance);
    if (!Number.isFinite(total)) continue;
    balances.push({ currency: info.currency.toUpperCase(), total });
  }
  return { windows: [], balances };
}

export function parseMoonshotBalance(body: unknown): ProviderUsage {
  const parsed = moonshotSchema.safeParse(body);
  if (!parsed.success) return EMPTY;
  return {
    windows: [],
    balances: [{ currency: 'USD', total: parsed.data.data.available_balance }],
  };
}

interface UsageEndpoint {
  url(baseUrl: string): string | null;
  parse(body: unknown, observedAt: number): ProviderUsage;
}

const ENDPOINTS: Readonly<Record<string, UsageEndpoint>> = {
  'opencode-go': {
    url: (baseUrl) => {
      const origin = originOf(baseUrl);
      return origin === null ? null : `${origin}/inference/go/v1/usage`;
    },
    parse: parseOpenCodeGoUsage,
  },
  openrouter: {
    url: (baseUrl) => {
      const origin = originOf(baseUrl);
      return origin === null ? null : `${origin}/api/v1/key`;
    },
    parse: parseOpenRouterKey,
  },
  deepseek: {
    url: (baseUrl) => {
      const origin = originOf(baseUrl);
      return origin === null ? null : `${origin}/user/balance`;
    },
    parse: (body) => parseDeepSeekBalance(body),
  },
  moonshotai: {
    url: (baseUrl) => {
      const origin = originOf(baseUrl);
      return origin === null ? null : `${origin}/v1/users/me/balance`;
    },
    parse: (body) => parseMoonshotBalance(body),
  },
  'moonshotai-cn': {
    url: (baseUrl) => {
      const origin = originOf(baseUrl);
      return origin === null ? null : `${origin}/v1/users/me/balance`;
    },
    parse: (body) => parseMoonshotBalance(body),
  },
};

export function hasProviderUsageEndpoint(providerId: string): boolean {
  return Object.hasOwn(ENDPOINTS, providerId);
}

interface UsageCacheEntry {
  readonly usage: ProviderUsage;
  readonly cachedAt: number;
  readonly ttlMs: number;
}

interface UsageCacheBucket {
  readonly entries: Map<string, UsageCacheEntry>;
  readonly inFlight: Map<string, Promise<ProviderUsage>>;
  generation: number;
}

let bucketsByFetch = new WeakMap<FetchLike, UsageCacheBucket>();
let globalCacheGeneration = 0;

function usageBucketOf(fetchFn: FetchLike): UsageCacheBucket {
  let bucket = bucketsByFetch.get(fetchFn);
  if (bucket === undefined) {
    bucket = {
      entries: new Map(),
      inFlight: new Map(),
      generation: 0,
    };
    bucketsByFetch.set(fetchFn, bucket);
  }
  return bucket;
}

export function clearProviderUsageCache(fetchFn?: FetchLike): void {
  if (fetchFn !== undefined) {
    const bucket = bucketsByFetch.get(fetchFn);
    if (bucket !== undefined) {
      bucket.generation += 1;
      bucket.entries.clear();
      bucket.inFlight.clear();
    }
    return;
  }
  globalCacheGeneration += 1;
  bucketsByFetch = new WeakMap<FetchLike, UsageCacheBucket>();
}

function cloneUsage(usage: ProviderUsage): ProviderUsage {
  return {
    windows: usage.windows.map((w) => ({ ...w })),
    balances: usage.balances.map((b) => ({ ...b })),
  };
}

function awaitWithAbort<T>(promise: Promise<T>, signal: AbortSignal, fallback: T): Promise<T> {
  if (signal.aborted) return Promise.resolve(fallback);
  return new Promise<T>((resolve) => {
    let settled = false;
    const onAbort = () => {
      if (settled) return;
      settled = true;
      resolve(fallback);
    };
    signal.addEventListener('abort', onAbort, { once: true });
    promise.then(
      (value) => {
        signal.removeEventListener('abort', onAbort);
        if (settled) return;
        settled = true;
        resolve(value);
      },
      () => {
        signal.removeEventListener('abort', onAbort);
        if (settled) return;
        settled = true;
        resolve(fallback);
      },
    );
  });
}

function storeCacheEntry(bucket: UsageCacheBucket, cacheKey: string, entry: UsageCacheEntry): void {
  if (!bucket.entries.has(cacheKey) && bucket.entries.size >= MAX_CACHE_ENTRIES) {
    const oldestKey = bucket.entries.keys().next().value;
    if (oldestKey !== undefined) {
      bucket.entries.delete(oldestKey);
    }
  }
  bucket.entries.set(cacheKey, entry);
}

export async function readProviderUsage(
  deps: { fetch: FetchLike; signal: AbortSignal; now: number },
  provider: { providerId: string; baseUrl: string; apiKey: string },
): Promise<ProviderUsage> {
  const endpoint = ENDPOINTS[provider.providerId];
  if (endpoint === undefined) return cloneUsage(EMPTY);
  const url = endpoint.url(provider.baseUrl);
  if (url === null || deps.signal.aborted) return cloneUsage(EMPTY);

  const keyHash = createHash('sha256').update(provider.apiKey).digest('hex');
  const cacheKey = `${provider.providerId}\0${url}\0${keyHash}`;
  const bucket = usageBucketOf(deps.fetch);
  const cached = bucket.entries.get(cacheKey);
  if (
    cached !== undefined &&
    deps.now >= cached.cachedAt &&
    deps.now - cached.cachedAt < cached.ttlMs
  ) {
    return cloneUsage(cached.usage);
  }

  const existing = bucket.inFlight.get(cacheKey);
  if (existing !== undefined) {
    return cloneUsage(await awaitWithAbort(existing, deps.signal, EMPTY));
  }

  const runGlobalGen = globalCacheGeneration;
  const runBucketGen = bucket.generation;
  const run = (async (): Promise<ProviderUsage> => {
    try {
      const response = await deps.fetch(url, {
        redirect: 'error',
        signal: AbortSignal.timeout(PROBE_TIMEOUT_MS),
        headers: { authorization: `Bearer ${provider.apiKey}` },
      });
      if (!response.ok) {
        if (response instanceof Response) await response.body?.cancel();
        if (globalCacheGeneration === runGlobalGen && bucket.generation === runBucketGen) {
          storeCacheEntry(bucket, cacheKey, {
            usage: EMPTY,
            cachedAt: deps.now,
            ttlMs: PROVIDER_USAGE_ERROR_TTL_MS,
          });
        }
        return EMPTY;
      }
      const usage = endpoint.parse(await response.json(), deps.now);
      if (globalCacheGeneration === runGlobalGen && bucket.generation === runBucketGen) {
        storeCacheEntry(bucket, cacheKey, {
          usage,
          cachedAt: deps.now,
          ttlMs: PROVIDER_USAGE_CACHE_TTL_MS,
        });
      }
      return usage;
    } catch {
      if (globalCacheGeneration === runGlobalGen && bucket.generation === runBucketGen) {
        storeCacheEntry(bucket, cacheKey, {
          usage: EMPTY,
          cachedAt: deps.now,
          ttlMs: PROVIDER_USAGE_ERROR_TTL_MS,
        });
      }
      return EMPTY;
    }
  })().finally(() => {
    if (bucket.inFlight.get(cacheKey) === run) {
      bucket.inFlight.delete(cacheKey);
    }
  });

  bucket.inFlight.set(cacheKey, run);
  return cloneUsage(await awaitWithAbort(run, deps.signal, EMPTY));
}
