import { describe, expect, it } from 'vitest';
import {
  ACCOUNT_WEIGHT_MAX,
  ACCOUNT_WEIGHT_MIN,
  accountRoutingModeSchema,
  accountWeightSchema,
  DEFAULT_ACCOUNT_ROUTING_MODE,
  DEFAULT_ACCOUNT_WEIGHT,
  effectiveAccountPlanWeight,
  effectiveCapacityScore,
  effectivePacedRemainingCapacity,
  effectiveRemainingCapacity,
  MIN_WEEKLY_PACING_REMAINING_MS,
  normalizeAccountRoutingMode,
  normalizeAccountWeight,
  recommendedAccountWeightForPlan,
  separatedEffectiveCapacity,
  WEEKLY_QUOTA_WINDOW_MS,
  weeklyTimePacingMultiplier,
} from '../src/models/account-weight.js';

describe('account-weight normalization and schemas', () => {
  it('validates schemas and normalizes routing modes including legacy weight alias', () => {
    expect(accountWeightSchema.safeParse(ACCOUNT_WEIGHT_MIN).success).toBe(true);
    expect(accountWeightSchema.safeParse(ACCOUNT_WEIGHT_MAX).success).toBe(true);
    expect(accountWeightSchema.safeParse(0).success).toBe(false);
    expect(accountWeightSchema.safeParse(101).success).toBe(false);
    expect(accountWeightSchema.safeParse(1.5).success).toBe(false);
    expect(accountRoutingModeSchema.safeParse('balanced').success).toBe(true);
    expect(accountRoutingModeSchema.safeParse('weight').success).toBe(false);

    expect(normalizeAccountRoutingMode('weight')).toBe('balanced');
    expect(normalizeAccountRoutingMode('balanced')).toBe('balanced');
    expect(normalizeAccountRoutingMode('order')).toBe('balanced');
    expect(normalizeAccountRoutingMode('manual')).toBe('manual');
    expect(normalizeAccountRoutingMode('unknown')).toBe(DEFAULT_ACCOUNT_ROUTING_MODE);
    expect(normalizeAccountRoutingMode(null)).toBe(DEFAULT_ACCOUNT_ROUTING_MODE);
  });

  it('maps plan labels with word boundaries and resolves effective weights', () => {
    expect(recommendedAccountWeightForPlan(undefined)).toBe(DEFAULT_ACCOUNT_WEIGHT);
    expect(recommendedAccountWeightForPlan('   ')).toBe(DEFAULT_ACCOUNT_WEIGHT);
    expect(recommendedAccountWeightForPlan('Claude Ultra')).toBe(5);
    expect(recommendedAccountWeightForPlan('Claude Max 20x')).toBe(3);
    expect(recommendedAccountWeightForPlan('Pro Plan')).toBe(1);
    expect(recommendedAccountWeightForPlan('Free Tier')).toBe(1);
    expect(recommendedAccountWeightForPlan('ultrasonic')).toBe(DEFAULT_ACCOUNT_WEIGHT);
    expect(recommendedAccountWeightForPlan('maximum')).toBe(DEFAULT_ACCOUNT_WEIGHT);

    expect(normalizeAccountWeight(undefined)).toBe(DEFAULT_ACCOUNT_WEIGHT);
    expect(normalizeAccountWeight(Number.NaN)).toBe(DEFAULT_ACCOUNT_WEIGHT);
    expect(normalizeAccountWeight(Number.POSITIVE_INFINITY)).toBe(DEFAULT_ACCOUNT_WEIGHT);
    expect(normalizeAccountWeight(0)).toBe(ACCOUNT_WEIGHT_MIN);
    expect(normalizeAccountWeight(-5)).toBe(ACCOUNT_WEIGHT_MIN);
    expect(normalizeAccountWeight(150)).toBe(ACCOUNT_WEIGHT_MAX);
    expect(normalizeAccountWeight(4.9)).toBe(4);

    expect(effectiveAccountPlanWeight({ weight: 7.8, plan: 'ultra' })).toBe(7);
    expect(effectiveAccountPlanWeight({ weight: Number.NaN, plan: 'ultra' })).toBe(5);
    expect(effectiveAccountPlanWeight({ plan: 'max' })).toBe(3);
    expect(effectiveAccountPlanWeight({})).toBe(DEFAULT_ACCOUNT_WEIGHT);
  });
});

describe('capacity, pacing, and load scoring', () => {
  it('computes remaining capacity, weekly pacing, paced capacity, and load score', () => {
    expect(effectiveRemainingCapacity(4, null)).toBe(4);
    expect(effectiveRemainingCapacity(4, undefined)).toBe(4);
    expect(effectiveRemainingCapacity(4, Number.NaN)).toBe(4);
    expect(effectiveRemainingCapacity(4, -20)).toBe(4);
    expect(effectiveRemainingCapacity(4, 150)).toBe(0);
    expect(effectiveRemainingCapacity(4, 25)).toBeCloseTo(3, 10);

    expect(weeklyTimePacingMultiplier(null)).toBe(1);
    expect(weeklyTimePacingMultiplier(undefined)).toBe(1);
    expect(weeklyTimePacingMultiplier(Number.NaN)).toBe(1);
    expect(weeklyTimePacingMultiplier(WEEKLY_QUOTA_WINDOW_MS * 2)).toBeCloseTo(1, 10);
    expect(weeklyTimePacingMultiplier(WEEKLY_QUOTA_WINDOW_MS / 2)).toBeCloseTo(2, 10);
    expect(weeklyTimePacingMultiplier(0)).toBeCloseTo(
      WEEKLY_QUOTA_WINDOW_MS / MIN_WEEKLY_PACING_REMAINING_MS,
      10,
    );
    expect(weeklyTimePacingMultiplier(-1000)).toBeCloseTo(
      WEEKLY_QUOTA_WINDOW_MS / MIN_WEEKLY_PACING_REMAINING_MS,
      10,
    );

    expect(
      effectivePacedRemainingCapacity({
        planWeight: 5,
        shortUsedPercent: 40,
        weeklyUsedPercent: null,
        weeklyRemainingMs: WEEKLY_QUOTA_WINDOW_MS / 2,
      }),
    ).toBeCloseTo(3, 10);
    expect(
      effectivePacedRemainingCapacity({
        planWeight: 5,
        shortUsedPercent: undefined,
        weeklyUsedPercent: 50,
        weeklyRemainingMs: WEEKLY_QUOTA_WINDOW_MS / 2,
      }),
    ).toBeCloseTo(5, 10);
    expect(
      effectivePacedRemainingCapacity({
        planWeight: 5,
        shortUsedPercent: 50,
        weeklyUsedPercent: 50,
        weeklyRemainingMs: WEEKLY_QUOTA_WINDOW_MS / 2,
      }),
    ).toBeCloseTo(5 * 0.5 ** 0.8, 10);
    expect(
      effectivePacedRemainingCapacity({
        planWeight: 5,
        shortUsedPercent: 120,
        weeklyUsedPercent: 20,
        weeklyRemainingMs: WEEKLY_QUOTA_WINDOW_MS,
      }),
    ).toBe(0);

    expect(effectiveCapacityScore(10, 0)).toBe(10);
    expect(effectiveCapacityScore(10, -3)).toBe(10);
    expect(effectiveCapacityScore(10, 4)).toBe(2);
  });

  it('bounds imminent weekly surplus multiplier to <= 4x instead of blowing up super-linearly', () => {
    const expiringProScore = effectivePacedRemainingCapacity({
      planWeight: 1,
      shortUsedPercent: 0,
      weeklyUsedPercent: 0,
      weeklyRemainingMs: 6 * 3_600_000,
    });
    expect(expiringProScore).toBeLessThanOrEqual(4);
    expect(expiringProScore).toBeGreaterThan(3);

    const expiringProNoShort = effectivePacedRemainingCapacity({
      planWeight: 1,
      shortUsedPercent: null,
      weeklyUsedPercent: 70,
      weeklyRemainingMs: 6 * 3_600_000,
    });
    expect(expiringProNoShort).toBeLessThanOrEqual(4);
    expect(expiringProNoShort).toBeGreaterThan(1);
  });
});

describe('separatedEffectiveCapacity', () => {
  const now = 1_700_000_000_000;
  const hour = 3_600_000;

  it('handles empty, single-window, non-finite, and exhausted windows', () => {
    expect(separatedEffectiveCapacity(3, null, now)).toBe(3);
    expect(separatedEffectiveCapacity(3, undefined, now)).toBe(3);
    expect(separatedEffectiveCapacity(3, {}, now)).toBe(3);
    expect(separatedEffectiveCapacity(4, { short: { usedPercent: 50 } }, now)).toBeCloseTo(2, 10);
    expect(separatedEffectiveCapacity(4, { weekly: { usedPercent: 25 } }, now)).toBeCloseTo(3, 10);
    expect(separatedEffectiveCapacity(4, { short: { usedPercent: Number.NaN } }, now)).toBe(4);
    expect(
      separatedEffectiveCapacity(
        4,
        { short: { usedPercent: 100 }, weekly: { usedPercent: 10 } },
        now,
      ),
    ).toBe(0);
    expect(
      separatedEffectiveCapacity(
        4,
        { short: { usedPercent: 10 }, weekly: { usedPercent: 100 } },
        now,
      ),
    ).toBe(0);
  });

  it('applies bounded urgency for positive expiring surplus and combines short/weekly windows', () => {
    expect(
      separatedEffectiveCapacity(
        2,
        { short: { usedPercent: 10, resetsAtMs: now - 1000, durationMs: 5 * hour } },
        now,
      ),
    ).toBeCloseTo(1.8, 10);
    expect(
      separatedEffectiveCapacity(
        2,
        { short: { usedPercent: 80, resetsAtMs: now + 4 * hour, durationMs: 5 * hour } },
        now,
      ),
    ).toBeCloseTo(0.4, 10);

    const shortUrg = 1 + Math.min(1.0, (0.35 * 0.9) / (0.1 + 0.15));
    expect(
      separatedEffectiveCapacity(
        1,
        { short: { usedPercent: 0, resetsAtMs: now + 0.5 * hour, durationMs: 5 * hour } },
        now,
      ),
    ).toBeCloseTo(shortUrg, 10);
    expect(
      separatedEffectiveCapacity(
        1,
        { short: { usedPercent: 0, resetsAtMs: now + 0.5 * hour, durationMs: -10 } },
        now,
      ),
    ).toBeCloseTo(shortUrg, 10);
    expect(
      separatedEffectiveCapacity(
        1,
        { weekly: { usedPercent: 0, resetsAtMs: now + 0.01 * hour, durationMs: 10 * hour } },
        now,
      ),
    ).toBeCloseTo(4.0, 10);

    const actual = separatedEffectiveCapacity(
      3,
      {
        short: { usedPercent: 20, resetsAtMs: now + hour, durationMs: 5 * hour },
        weekly: { usedPercent: 10, resetsAtMs: now + 24 * hour, durationMs: 7 * 24 * hour },
      },
      now,
    );
    const shortU = 1 + Math.min(1.0, (0.35 * (0.8 - 0.2)) / (0.2 + 0.15));
    const weeklyU = 1 + Math.min(3.0, (0.55 * (0.9 - 1 / 7)) / (1 / 7 + 0.12));
    const expected =
      3 *
      (0.8 ** 0.35 * 0.9 ** 0.65) *
      (Math.max(weeklyU, shortU) + 0.15 * Math.min(weeklyU - 1, shortU - 1));
    expect(actual).toBeCloseTo(expected, 10);
  });
});
