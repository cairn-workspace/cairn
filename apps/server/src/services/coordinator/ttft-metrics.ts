import { and, eq, gte, isNotNull } from 'drizzle-orm';
import type { Db } from '../../db/client.js';
import { chiefTurnUsage } from '../../db/schema.js';

export type TtftBucket = 'hot' | 'cold' | 'compacting';

export interface TtftSample {
  readonly bucket: TtftBucket;
  readonly ttftMs: number;
}

export interface TtftBucketStats {
  readonly count: number;
  readonly p50Ms: number | null;
  readonly p95Ms: number | null;
  readonly minMs: number | null;
  readonly maxMs: number | null;
}

export interface TtftMetricsSummary {
  readonly overall: TtftBucketStats;
  readonly hot: TtftBucketStats;
  readonly cold: TtftBucketStats;
  readonly compacting: TtftBucketStats;
}

export interface TtftMetricsTracker {
  record(sample: TtftSample): void;
  snapshot(): TtftMetricsSummary;
  clear(): void;
}

const DEFAULT_MAX_SAMPLES_PER_BUCKET = 512;

export function classifyTtftBucket(input: {
  readonly coldOpen: boolean;
  readonly compacting: boolean;
}): TtftBucket {
  if (input.compacting) return 'compacting';
  if (input.coldOpen) return 'cold';
  return 'hot';
}

export function computePercentile(values: readonly number[], percentile: number): number | null {
  if (values.length === 0) return null;
  const sorted = [...values].sort((a, b) => a - b);
  const clamped = Math.min(100, Math.max(0, percentile));
  const rank = Math.ceil((clamped / 100) * sorted.length) - 1;
  const index = Math.min(sorted.length - 1, Math.max(0, rank));
  return sorted[index] ?? null;
}

function summarizeValues(values: readonly number[]): TtftBucketStats {
  if (values.length === 0) {
    return {
      count: 0,
      p50Ms: null,
      p95Ms: null,
      minMs: null,
      maxMs: null,
    };
  }
  const sorted = [...values].sort((a, b) => a - b);
  return {
    count: sorted.length,
    p50Ms: computePercentile(sorted, 50),
    p95Ms: computePercentile(sorted, 95),
    minMs: sorted[0] ?? null,
    maxMs: sorted[sorted.length - 1] ?? null,
  };
}

export function summarizeTtftSamples(samples: readonly TtftSample[]): TtftMetricsSummary {
  const hot: number[] = [];
  const cold: number[] = [];
  const compacting: number[] = [];
  const all: number[] = [];

  for (const sample of samples) {
    if (!Number.isFinite(sample.ttftMs) || sample.ttftMs < 0) continue;
    all.push(sample.ttftMs);
    if (sample.bucket === 'hot') hot.push(sample.ttftMs);
    else if (sample.bucket === 'cold') cold.push(sample.ttftMs);
    else compacting.push(sample.ttftMs);
  }

  return {
    overall: summarizeValues(all),
    hot: summarizeValues(hot),
    cold: summarizeValues(cold),
    compacting: summarizeValues(compacting),
  };
}

export function createTtftMetricsTracker(options?: {
  readonly maxSamplesPerBucket?: number;
}): TtftMetricsTracker {
  const cap = Math.max(1, options?.maxSamplesPerBucket ?? DEFAULT_MAX_SAMPLES_PER_BUCKET);
  const buckets: Record<TtftBucket, number[]> = {
    hot: [],
    cold: [],
    compacting: [],
  };

  return {
    record(sample) {
      if (!Number.isFinite(sample.ttftMs) || sample.ttftMs < 0) return;
      const list = buckets[sample.bucket];
      list.push(sample.ttftMs);
      if (list.length > cap) {
        list.splice(0, list.length - cap);
      }
    },
    snapshot() {
      const all = [...buckets.hot, ...buckets.cold, ...buckets.compacting];
      return {
        overall: summarizeValues(all),
        hot: summarizeValues(buckets.hot),
        cold: summarizeValues(buckets.cold),
        compacting: summarizeValues(buckets.compacting),
      };
    },
    clear() {
      buckets.hot.length = 0;
      buckets.cold.length = 0;
      buckets.compacting.length = 0;
    },
  };
}

export function summarizeChiefTurnUsageTtft(
  db: Db,
  options?: {
    readonly threadId?: string;
    readonly sinceMs?: number;
    readonly coldStepIds?: ReadonlySet<string>;
  },
): TtftMetricsSummary {
  const conditions = [isNotNull(chiefTurnUsage.ttftMs)];
  if (options?.threadId !== undefined) {
    conditions.push(eq(chiefTurnUsage.threadId, options.threadId));
  }
  if (options?.sinceMs !== undefined) {
    conditions.push(gte(chiefTurnUsage.createdAt, options.sinceMs));
  }
  const rows = db
    .select({
      stepId: chiefTurnUsage.stepId,
      ttftMs: chiefTurnUsage.ttftMs,
      compactAt: chiefTurnUsage.compactAt,
    })
    .from(chiefTurnUsage)
    .where(and(...conditions))
    .all();

  const samples: TtftSample[] = [];
  for (const row of rows) {
    if (row.ttftMs === null) continue;
    const bucket = classifyTtftBucket({
      coldOpen: options?.coldStepIds?.has(row.stepId) ?? false,
      compacting: row.compactAt !== null,
    });
    samples.push({ bucket, ttftMs: row.ttftMs });
  }
  return summarizeTtftSamples(samples);
}
