import {
  ANTHROPIC_LONG_TTL_MS,
  ANTHROPIC_SHORT_TTL_MS,
  OPENAI_DEFAULT_TTL_MS,
} from '@cairn/shared';
import { describe, expect, test } from 'vitest';
import {
  compactionWindow,
  evaluatePreTtlIdleCompaction,
  PRE_TTL_IDLE_COMPACT_LEAD_MS,
  PRE_TTL_IDLE_COMPACT_MIN_CONTEXT_TOKENS,
  PRE_TTL_IDLE_COMPACT_MIN_TTL_MS,
} from '../src/services/conversations/compaction-window.js';

describe('compaction-window', () => {
  test('compactionWindow scales uniformly by context window without per-model Haiku hardcoding', () => {
    expect(compactionWindow(200_000, 'anthropic/claude-haiku-5-5').backgroundAt).toBe(150_000);
    expect(compactionWindow(272_000, 'anthropic/claude-sonnet-5-5').backgroundAt).toBe(222_848);
    expect(compactionWindow(400_000, 'openai/gpt-5.4').backgroundAt).toBe(300_000);
    expect(compactionWindow(1_000_000, 'anthropic/claude-haiku-5-5').backgroundAt).toBe(367_000);
    expect(compactionWindow(1_000_000, 'anthropic/claude-opus-5-5').backgroundAt).toBe(367_000);
  });

  test('evaluatePreTtlIdleCompaction covers all eligibility gates and boundary values', () => {
    expect(PRE_TTL_IDLE_COMPACT_MIN_CONTEXT_TOKENS).toBe(200_000);
    expect(PRE_TTL_IDLE_COMPACT_MIN_TTL_MS).toBe(ANTHROPIC_LONG_TTL_MS);
    expect(PRE_TTL_IDLE_COMPACT_LEAD_MS).toBe(6 * 60_000);

    expect(
      evaluatePreTtlIdleCompaction({
        ttlMs: null,
        contextTokens: 250_000,
        cacheRead: 100_000,
      }),
    ).toEqual({ eligible: false, delayMs: null, reason: 'ttl_not_1h' });

    expect(
      evaluatePreTtlIdleCompaction({
        ttlMs: ANTHROPIC_SHORT_TTL_MS,
        contextTokens: 250_000,
        cacheRead: 100_000,
      }),
    ).toEqual({ eligible: false, delayMs: null, reason: 'ttl_not_1h' });

    expect(
      evaluatePreTtlIdleCompaction({
        ttlMs: OPENAI_DEFAULT_TTL_MS,
        contextTokens: 250_000,
        cacheRead: 100_000,
      }),
    ).toEqual({ eligible: false, delayMs: null, reason: 'ttl_not_1h' });

    expect(
      evaluatePreTtlIdleCompaction({
        ttlMs: ANTHROPIC_LONG_TTL_MS,
        contextTokens: 199_999,
        cacheRead: 100_000,
      }),
    ).toEqual({ eligible: false, delayMs: null, reason: 'below_context_floor' });

    expect(
      evaluatePreTtlIdleCompaction({
        ttlMs: ANTHROPIC_LONG_TTL_MS,
        contextTokens: 200_000,
        cacheRead: 0,
      }),
    ).toEqual({ eligible: false, delayMs: null, reason: 'no_warm_cache_hit' });

    expect(
      evaluatePreTtlIdleCompaction({
        ttlMs: ANTHROPIC_LONG_TTL_MS,
        contextTokens: 200_000,
        cacheRead: 1,
      }),
    ).toEqual({
      eligible: true,
      delayMs: ANTHROPIC_LONG_TTL_MS - PRE_TTL_IDLE_COMPACT_LEAD_MS,
      reason: 'eligible',
    });

    expect(
      evaluatePreTtlIdleCompaction({
        ttlMs: ANTHROPIC_LONG_TTL_MS,
        contextTokens: 250_000,
        cacheRead: 100_000,
        leadMs: ANTHROPIC_LONG_TTL_MS + 10_000,
      }),
    ).toEqual({ eligible: true, delayMs: 0, reason: 'eligible' });
  });
});
