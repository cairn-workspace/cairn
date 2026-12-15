import { ANTHROPIC_LONG_TTL_MS, compactAtForModel } from '@cairn/shared';

export const COMPACTION_RESERVE_TOKENS = 16_384;
export const MIN_COMPACTION_MARGIN_TOKENS = 32_768;
export const PRE_TTL_IDLE_COMPACT_MIN_CONTEXT_TOKENS = 200_000;
export const PRE_TTL_IDLE_COMPACT_MIN_TTL_MS = ANTHROPIC_LONG_TTL_MS;
export const PRE_TTL_IDLE_COMPACT_LEAD_MS = 6 * 60_000;

export interface CompactionWindow {
  blockingAt: number;
  backgroundAt: number;
}

export interface PreTtlIdleCompactionDecision {
  readonly eligible: boolean;
  readonly delayMs: number | null;
  readonly reason: 'eligible' | 'ttl_not_1h' | 'below_context_floor' | 'no_warm_cache_hit';
}

export function compactionWindow(contextWindow: number, modelId?: string | null): CompactionWindow {
  const blockingAt = contextWindow - COMPACTION_RESERVE_TOKENS;
  const target = compactAtForModel({ kind: 'coordinator', contextWindow, modelId });
  return {
    blockingAt,
    backgroundAt: Math.min(
      target,
      Math.max(blockingAt - MIN_COMPACTION_MARGIN_TOKENS, Math.floor(blockingAt / 2)),
    ),
  };
}

export function evaluatePreTtlIdleCompaction(input: {
  readonly ttlMs: number | null;
  readonly contextTokens: number | null | undefined;
  readonly cacheRead: number | null | undefined;
  readonly leadMs?: number;
}): PreTtlIdleCompactionDecision {
  if (input.ttlMs === null || input.ttlMs < PRE_TTL_IDLE_COMPACT_MIN_TTL_MS) {
    return { eligible: false, delayMs: null, reason: 'ttl_not_1h' };
  }
  if (
    typeof input.contextTokens !== 'number' ||
    input.contextTokens < PRE_TTL_IDLE_COMPACT_MIN_CONTEXT_TOKENS
  ) {
    return { eligible: false, delayMs: null, reason: 'below_context_floor' };
  }
  if (typeof input.cacheRead !== 'number' || input.cacheRead <= 0) {
    return { eligible: false, delayMs: null, reason: 'no_warm_cache_hit' };
  }
  const leadMs = input.leadMs ?? PRE_TTL_IDLE_COMPACT_LEAD_MS;
  return {
    eligible: true,
    delayMs: Math.max(0, input.ttlMs - leadMs),
    reason: 'eligible',
  };
}
