import { describe, expect, test } from 'vitest';
import {
  calibratePoolQuotaWeights,
  computeSmoothedTokensPerPercent,
  DEFAULT_ACCOUNT_WEIGHT,
  isCleanQuotaDeltaSample,
  QUOTA_WEIGHT_MIN_CLEAN_SAMPLES,
  QUOTA_WEIGHT_MIN_DELTA_PERCENT,
  resolveEffectiveAccountWeight,
} from '../src/index.js';

describe('account quota weight auto-calibration (#8586)', () => {
  test('enforces noise and outside-usage guards on incremental deltas', () => {
    expect(QUOTA_WEIGHT_MIN_DELTA_PERCENT).toBe(2);
    expect(QUOTA_WEIGHT_MIN_CLEAN_SAMPLES).toBe(3);
    expect(
      isCleanQuotaDeltaSample({
        accountId: 'a1',
        vendor: 'antigravity',
        quotaGroup: 'gemini',
        deltaCairnTokens: 500_000,
        deltaUsedPercent: 1.9,
      }),
    ).toBe(false);
    expect(
      isCleanQuotaDeltaSample({
        accountId: 'a1',
        vendor: 'antigravity',
        quotaGroup: 'gemini',
        deltaCairnTokens: 500_000,
        deltaUsedPercent: 3,
        hasConcurrentOutsideUsage: true,
      }),
    ).toBe(false);
    expect(
      isCleanQuotaDeltaSample({
        accountId: 'a1',
        vendor: 'antigravity',
        quotaGroup: 'gemini',
        deltaCairnTokens: 0,
        deltaUsedPercent: 3,
      }),
    ).toBe(false);
    expect(
      isCleanQuotaDeltaSample({
        accountId: 'a1',
        vendor: 'antigravity',
        quotaGroup: 'gemini',
        deltaCairnTokens: 600_000,
        deltaUsedPercent: 2,
      }),
    ).toBe(true);
  });

  test('requires at least 3 clean samples before deviating from default weight 1', () => {
    const samples = [
      {
        accountId: 'pro',
        vendor: 'antigravity',
        quotaGroup: 'gemini',
        deltaCairnTokens: 600_000,
        deltaUsedPercent: 2,
      },
      {
        accountId: 'pro',
        vendor: 'antigravity',
        quotaGroup: 'gemini',
        deltaCairnTokens: 900_000,
        deltaUsedPercent: 3,
      },
      {
        accountId: 'pro',
        vendor: 'antigravity',
        quotaGroup: 'gemini',
        deltaCairnTokens: 600_000,
        deltaUsedPercent: 2,
      },
      {
        accountId: 'ultra',
        vendor: 'antigravity',
        quotaGroup: 'gemini',
        deltaCairnTokens: 4_000_000,
        deltaUsedPercent: 2,
      },
      {
        accountId: 'ultra',
        vendor: 'antigravity',
        quotaGroup: 'gemini',
        deltaCairnTokens: 6_000_000,
        deltaUsedPercent: 3,
      },
      {
        accountId: 'ultra',
        vendor: 'antigravity',
        quotaGroup: 'gemini',
        deltaCairnTokens: 4_000_000,
        deltaUsedPercent: 2,
        hasConcurrentOutsideUsage: true,
      },
    ];
    const calibrated = calibratePoolQuotaWeights(samples, {
      vendor: 'antigravity',
      quotaGroup: 'gemini',
    });
    expect(calibrated.get('pro')?.relativeWeight).toBe(DEFAULT_ACCOUNT_WEIGHT);
    expect(calibrated.get('ultra')?.cleanSampleCount).toBe(2);
    expect(calibrated.get('ultra')?.relativeWeight).toBe(DEFAULT_ACCOUNT_WEIGHT);
  });

  test('calibrates relative weights strictly within the same (vendor, quotaGroup) pool', () => {
    const samples = [
      {
        accountId: 'pro',
        vendor: 'antigravity',
        quotaGroup: 'gemini',
        deltaCairnTokens: 600_000,
        deltaUsedPercent: 2,
      },
      {
        accountId: 'pro',
        vendor: 'antigravity',
        quotaGroup: 'gemini',
        deltaCairnTokens: 900_000,
        deltaUsedPercent: 3,
      },
      {
        accountId: 'pro',
        vendor: 'antigravity',
        quotaGroup: 'gemini',
        deltaCairnTokens: 600_000,
        deltaUsedPercent: 2,
      },
      {
        accountId: 'ultra',
        vendor: 'antigravity',
        quotaGroup: 'gemini',
        deltaCairnTokens: 4_000_000,
        deltaUsedPercent: 2,
      },
      {
        accountId: 'ultra',
        vendor: 'antigravity',
        quotaGroup: 'gemini',
        deltaCairnTokens: 6_000_000,
        deltaUsedPercent: 3,
      },
      {
        accountId: 'ultra',
        vendor: 'antigravity',
        quotaGroup: 'gemini',
        deltaCairnTokens: 4_000_000,
        deltaUsedPercent: 2,
      },
      {
        accountId: 'pro',
        vendor: 'antigravity',
        quotaGroup: 'claude',
        deltaCairnTokens: 40_000,
        deltaUsedPercent: 2,
      },
      {
        accountId: 'pro',
        vendor: 'antigravity',
        quotaGroup: 'claude',
        deltaCairnTokens: 60_000,
        deltaUsedPercent: 3,
      },
      {
        accountId: 'pro',
        vendor: 'antigravity',
        quotaGroup: 'claude',
        deltaCairnTokens: 40_000,
        deltaUsedPercent: 2,
      },
    ];
    const geminiPool = calibratePoolQuotaWeights(samples, {
      vendor: 'antigravity',
      quotaGroup: 'gemini',
    });
    expect(geminiPool.get('pro')?.relativeWeight).toBeCloseTo(1, 3);
    expect(geminiPool.get('ultra')?.relativeWeight).toBeGreaterThan(6);
    expect(geminiPool.get('ultra')?.relativeWeight).toBeLessThan(7);

    const claudePool = calibratePoolQuotaWeights(samples, {
      vendor: 'antigravity',
      quotaGroup: 'claude',
    });
    expect(claudePool.get('pro')?.relativeWeight).toBe(1);
    expect(claudePool.has('ultra')).toBe(false);
  });

  test('smooths single-turn outliers via median and EMA and respects manual override', () => {
    const smoothed = computeSmoothedTokensPerPercent([
      300_000, 310_000, 305_000, 9_000_000, 300_000,
    ]);
    expect(smoothed).toBeLessThan(2_500_000);
    expect(smoothed).toBeGreaterThan(250_000);

    expect(resolveEffectiveAccountWeight({ manualWeight: 4, calibratedWeight: 7 })).toBe(4);
    expect(resolveEffectiveAccountWeight({ calibratedWeight: 6.5 })).toBe(6.5);
    expect(resolveEffectiveAccountWeight({})).toBe(DEFAULT_ACCOUNT_WEIGHT);
  });
});
