import { describe, expect, it } from 'vitest';
import {
  COMPACTION_RESERVE_TOKENS,
  COORDINATOR_SHADOW_CONTEXT_RATIO,
  compactionThresholdsForRole,
  MIN_COMPACTION_MARGIN_TOKENS,
  PRE_TTL_IDLE_COMPACT_LEAD_MS,
  PRE_TTL_IDLE_COMPACT_MIN_CONTEXT_TOKENS,
  PRE_TTL_IDLE_COMPACT_MIN_TTL_MS,
  WORKER_BACKGROUND_CONTEXT_RATIO,
  WORKER_SHADOW_CONTEXT_RATIO,
} from '../src/contracts/compaction-policy.js';
import { compactAtForModel } from '../src/models/agent-backend.js';
import { ANTHROPIC_LONG_TTL_MS } from '../src/protocol/cold-slim.js';

describe('compaction-policy', () => {
  it('exposes the canonical compaction constants', () => {
    expect(COMPACTION_RESERVE_TOKENS).toBe(16_384);
    expect(MIN_COMPACTION_MARGIN_TOKENS).toBe(32_768);
    expect(COORDINATOR_SHADOW_CONTEXT_RATIO).toBe(0.68);
    expect(WORKER_SHADOW_CONTEXT_RATIO).toBe(0.7);
    expect(WORKER_BACKGROUND_CONTEXT_RATIO).toBe(0.8);
    expect(PRE_TTL_IDLE_COMPACT_MIN_CONTEXT_TOKENS).toBe(60_000);
    expect(PRE_TTL_IDLE_COMPACT_MIN_TTL_MS).toBe(ANTHROPIC_LONG_TTL_MS);
    expect(PRE_TTL_IDLE_COMPACT_LEAD_MS).toBe(360_000);
  });

  it('computes default coordinator thresholds for standard and 1M context windows', () => {
    const standard = compactionThresholdsForRole('coordinator', 200_000);
    const standardTarget = compactAtForModel({ kind: 'coordinator', contextWindow: 200_000 });
    expect(standard).toEqual({
      role: 'coordinator',
      contextWindow: 200_000,
      blockingAt: 183_616,
      backgroundAt: Math.min(standardTarget, 150_848),
      shadowAt: Math.min(Math.min(standardTarget, 150_848), 136_000),
      idlePreTtl: {
        enabled: true,
        minTtlMs: ANTHROPIC_LONG_TTL_MS,
        minContextTokens: 60_000,
        leadMs: 360_000,
      },
    });

    const oneMillion = compactionThresholdsForRole('coordinator', 1_000_000, {
      modelId: 'claude-sonnet-4-6',
    });
    const oneMillionTarget = compactAtForModel({
      kind: 'coordinator',
      contextWindow: 1_000_000,
      modelId: 'claude-sonnet-4-6',
    });
    expect(oneMillion.role).toBe('coordinator');
    expect(oneMillion.contextWindow).toBe(1_000_000);
    expect(oneMillion.blockingAt).toBe(983_616);
    expect(oneMillion.backgroundAt).toBe(Math.min(oneMillionTarget, 950_848));
    expect(oneMillion.shadowAt).toBe(Math.min(oneMillion.backgroundAt, 680_000));
  });

  it('floors coordinator backgroundAt to half of blockingAt on small windows', () => {
    const result = compactionThresholdsForRole('coordinator', 60_001);
    expect(result.blockingAt).toBe(43_617);
    expect(result.backgroundAt).toBe(21_808);
    expect(result.shadowAt).toBe(21_808);
  });

  it('clamps and falls back coordinator shadowRatio overrides and handles non-positive or non-finite windows', () => {
    const low = compactionThresholdsForRole('coordinator', 200_000, {
      overrides: { shadowRatio: 0.01 },
    });
    expect(low.shadowAt).toBe(10_000);

    const high = compactionThresholdsForRole('coordinator', 200_000, {
      overrides: { shadowRatio: 0.99 },
    });
    expect(high.shadowAt).toBe(high.backgroundAt);

    const oddWindow = compactionThresholdsForRole('coordinator', 200_001, {
      overrides: { shadowRatio: 0.5 },
    });
    expect(oddWindow.shadowAt).toBe(100_000);

    for (const badRatio of [Number.NaN, Number.POSITIVE_INFINITY, Number.NEGATIVE_INFINITY]) {
      const fallback = compactionThresholdsForRole('coordinator', 200_000, {
        overrides: { shadowRatio: badRatio },
      });
      expect(fallback.shadowAt).toBe(136_000);
    }

    for (const badWindow of [0, -100, Number.POSITIVE_INFINITY, Number.NEGATIVE_INFINITY]) {
      const result = compactionThresholdsForRole('coordinator', badWindow);
      expect(result.shadowAt).toBe(result.backgroundAt);
    }

    const nanWindow = compactionThresholdsForRole('coordinator', Number.NaN);
    expect(Number.isNaN(nanWindow.backgroundAt)).toBe(true);
    expect(Number.isNaN(nanWindow.shadowAt)).toBe(true);
  });

  it('computes default worker thresholds and clamps small, zero, negative, and non-finite windows', () => {
    const standard = compactionThresholdsForRole('worker', 200_000);
    expect(standard).toEqual({
      role: 'worker',
      contextWindow: 200_000,
      blockingAt: 183_616,
      shadowAt: 140_000,
      backgroundAt: 160_000,
      idlePreTtl: {
        enabled: true,
        minTtlMs: ANTHROPIC_LONG_TTL_MS,
        minContextTokens: 60_000,
        leadMs: 360_000,
      },
    });

    const tight = compactionThresholdsForRole('worker', 20_000);
    expect(tight.blockingAt).toBe(3_616);
    expect(tight.shadowAt).toBe(3_616);
    expect(tight.backgroundAt).toBe(3_616);

    const tiny = compactionThresholdsForRole('worker', 10_000);
    expect(tiny.contextWindow).toBe(10_000);
    expect(tiny.blockingAt).toBe(0);
    expect(tiny.shadowAt).toBe(0);
    expect(tiny.backgroundAt).toBe(0);

    for (const badWindow of [
      0,
      -5_000,
      Number.NaN,
      Number.POSITIVE_INFINITY,
      Number.NEGATIVE_INFINITY,
    ]) {
      const result = compactionThresholdsForRole('worker', badWindow);
      expect(result.contextWindow).toBe(0);
      expect(result.blockingAt).toBe(0);
      expect(result.shadowAt).toBe(0);
      expect(result.backgroundAt).toBe(0);
    }
  });

  it('enforces worker ratio clamps, background >= shadow ordering, and floor truncation', () => {
    const clampedLow = compactionThresholdsForRole('worker', 200_000, {
      overrides: { shadowRatio: 0.01, backgroundRatio: 0.02 },
    });
    expect(clampedLow.shadowAt).toBe(10_000);
    expect(clampedLow.backgroundAt).toBe(10_000);

    const inverted = compactionThresholdsForRole('worker', 200_000, {
      overrides: { shadowRatio: 0.7, backgroundRatio: 0.5 },
    });
    expect(inverted.shadowAt).toBe(140_000);
    expect(inverted.backgroundAt).toBe(140_000);

    const highWithinBlocking = compactionThresholdsForRole('worker', 200_000, {
      overrides: { shadowRatio: 0.6, backgroundRatio: 0.9 },
    });
    expect(highWithinBlocking.shadowAt).toBe(120_000);
    expect(highWithinBlocking.backgroundAt).toBe(180_000);

    const clampedHigh = compactionThresholdsForRole('worker', 200_000, {
      overrides: { shadowRatio: 0.99, backgroundRatio: 1.5 },
    });
    expect(clampedHigh.shadowAt).toBe(183_616);
    expect(clampedHigh.backgroundAt).toBe(183_616);

    const floored = compactionThresholdsForRole('worker', 200_001, {
      overrides: { shadowRatio: 0.5, backgroundRatio: 0.75 },
    });
    expect(floored.shadowAt).toBe(100_000);
    expect(floored.backgroundAt).toBe(150_000);

    const fallback = compactionThresholdsForRole('worker', 200_000, {
      overrides: { shadowRatio: Number.NaN, backgroundRatio: Number.POSITIVE_INFINITY },
    });
    expect(fallback.shadowAt).toBe(140_000);
    expect(fallback.backgroundAt).toBe(160_000);
  });

  it('applies idlePreTtl overrides including explicit falsy values', () => {
    const disabled = compactionThresholdsForRole('worker', 200_000, {
      overrides: {
        idlePreTtlEnabled: false,
        idlePreTtlMinContextTokens: 0,
        idlePreTtlLeadMs: 0,
      },
    });
    expect(disabled.idlePreTtl).toEqual({
      enabled: false,
      minTtlMs: ANTHROPIC_LONG_TTL_MS,
      minContextTokens: 0,
      leadMs: 0,
    });

    const custom = compactionThresholdsForRole('coordinator', 200_000, {
      overrides: {
        idlePreTtlEnabled: true,
        idlePreTtlMinContextTokens: 90_000,
        idlePreTtlLeadMs: 120_000,
      },
    });
    expect(custom.idlePreTtl).toEqual({
      enabled: true,
      minTtlMs: ANTHROPIC_LONG_TTL_MS,
      minContextTokens: 90_000,
      leadMs: 120_000,
    });
  });
});
