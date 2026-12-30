import type { MachineAccountEntry } from '@cairn/shared';
import { afterEach, describe, expect, test } from 'vitest';
import {
  pacedRemainingEffectiveCapacity,
  remainingEffectiveCapacity,
  selectBalancedAccount,
} from '../src/machines/account-pool-routing.js';
import { accountWeightCalibration } from '../src/machines/account-weight-calibration.js';

const NOW = Date.parse('2026-12-30T12:00:00Z');

function makeUnlabeledAccount(
  id: string,
  usedPercent: number,
  weight?: number,
): MachineAccountEntry {
  return {
    id,
    label: id,
    state: 'signed-in',
    paused: false,
    ...(weight !== undefined ? { weight } : {}),
    usage: {
      updatedAt: NOW,
      windows: [
        {
          id: 'weekly',
          name: 'Weekly',
          usedPercent,
          durationMs: 7 * 24 * 60 * 60 * 1000,
          resetsAt: new Date(NOW + 4 * 24 * 60 * 60 * 1000).toISOString(),
        },
      ],
    },
  };
}

describe('calibrated per-pool account weight in balanced routing (#8586)', () => {
  afterEach(() => {
    accountWeightCalibration.clearCalibratedAccountWeights();
  });

  test('routes unlabeled higher-tier account ahead of lower-tier peer once >=3 clean in-turn deltas exist in the same pool', () => {
    const scope = { vendor: 'antigravity' as const, model: 'gemini-3-pro' };
    const acctA = makeUnlabeledAccount('acct-a', 40);
    const acctB = makeUnlabeledAccount('acct-b', 70);

    expect(selectBalancedAccount([acctA, acctB], { now: NOW, scope })?.id).toBe('acct-a');

    for (let i = 0; i < 3; i += 1) {
      expect(
        accountWeightCalibration.recordTurnQuotaDelta({
          accountId: 'acct-a',
          vendor: 'antigravity',
          quotaGroup: 'gemini',
          deltaCairnTokens: 600_000,
          deltaUsedPercent: 2,
        }),
      ).toBe(true);
      expect(
        accountWeightCalibration.recordTurnQuotaDelta({
          accountId: 'acct-b',
          vendor: 'antigravity',
          quotaGroup: 'gemini',
          deltaCairnTokens: 3_600_000,
          deltaUsedPercent: 2,
        }),
      ).toBe(true);
    }

    expect(
      accountWeightCalibration.getCalibratedAccountWeight('acct-a', 'antigravity', 'gemini'),
    ).toBeCloseTo(1, 3);
    expect(
      accountWeightCalibration.getCalibratedAccountWeight('acct-b', 'antigravity', 'gemini'),
    ).toBeCloseTo(6, 3);
    expect(remainingEffectiveCapacity(acctB, NOW, scope)).toBeGreaterThan(
      remainingEffectiveCapacity(acctA, NOW, scope),
    );
    expect(pacedRemainingEffectiveCapacity(acctB, NOW, scope)).toBeGreaterThan(
      pacedRemainingEffectiveCapacity(acctA, NOW, scope),
    );
    expect(selectBalancedAccount([acctA, acctB], { now: NOW, scope })?.id).toBe('acct-b');

    const claudeScope = { vendor: 'antigravity' as const, model: 'claude-sonnet-4-6' };
    expect(selectBalancedAccount([acctA, acctB], { now: NOW, scope: claudeScope })?.id).toBe(
      'acct-a',
    );
  });

  test('manual weight override takes precedence over calibrated weight and pruning clears samples', () => {
    const scope = { vendor: 'antigravity' as const, model: 'gemini-3-pro' };
    for (let i = 0; i < 3; i += 1) {
      accountWeightCalibration.recordTurnQuotaDelta({
        accountId: 'acct-a',
        vendor: 'antigravity',
        quotaGroup: 'gemini',
        deltaCairnTokens: 600_000,
        deltaUsedPercent: 2,
      });
      accountWeightCalibration.recordTurnQuotaDelta({
        accountId: 'acct-b',
        vendor: 'antigravity',
        quotaGroup: 'gemini',
        deltaCairnTokens: 3_600_000,
        deltaUsedPercent: 2,
      });
    }

    const acctA = makeUnlabeledAccount('acct-a', 40);
    const acctBManualOne = makeUnlabeledAccount('acct-b', 70, 1);
    expect(selectBalancedAccount([acctA, acctBManualOne], { now: NOW, scope })?.id).toBe('acct-a');

    accountWeightCalibration.pruneCalibratedAccountWeights('acct-b');
    expect(
      accountWeightCalibration.getCalibratedAccountWeight('acct-b', 'antigravity', 'gemini'),
    ).toBeUndefined();
  });
});
