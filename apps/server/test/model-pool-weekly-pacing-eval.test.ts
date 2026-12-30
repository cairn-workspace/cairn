import type {
  MachineAccountEntry,
  MachineCapabilities,
  MachineVendorAccounts,
} from '@cairn/shared';
import { describe, expect, test } from 'vitest';
import {
  hasHeadroomForRole,
  selectBalancedAccount,
} from '../src/services/machines/account-pool-routing.js';
import {
  chooseRunnerVendorAccount,
  isRunnerVendorAccountQuotaBlocked,
  isRunnerVendorAccountUsable,
  runnerHasUsableVendorAccount,
} from '../src/services/machines/runner-account-eligibility.js';

const HOUR_MS = 3_600_000;
const DAY_MS = 24 * HOUR_MS;
const WEEK_MS = 7 * DAY_MS;
const NOW = 1_750_000_000_000;

function makeAntigravityAccount(params: {
  id: string;
  plan: 'Google AI Ultra' | 'Google AI Pro';
  state?: MachineAccountEntry['state'];
  geminiWeeklyUsed: number;
  geminiWeeklyRemMs: number;
  thirdPartyWeeklyUsed: number;
  thirdPartyWeeklyRemMs: number;
  gemini5hUsed?: number;
  gemini5hRemMs?: number;
  thirdParty5hUsed?: number;
  thirdParty5hRemMs?: number;
  groupHolds?: MachineAccountEntry['groupHolds'];
}): MachineAccountEntry {
  const windows: NonNullable<MachineAccountEntry['usage']>['windows'] = [
    {
      id: 'gemini-weekly',
      name: 'Gemini Weekly',
      durationMs: WEEK_MS,
      scope: { kind: 'models', name: 'Gemini models' },
      usedPercent: params.geminiWeeklyUsed,
      resetsAt: new Date(NOW + params.geminiWeeklyRemMs).toISOString(),
    },
    {
      id: '3p-weekly',
      name: 'Claude & GPT Weekly',
      durationMs: WEEK_MS,
      scope: { kind: 'models', name: 'Claude and GPT models' },
      usedPercent: params.thirdPartyWeeklyUsed,
      resetsAt: new Date(NOW + params.thirdPartyWeeklyRemMs).toISOString(),
    },
  ];
  if (params.gemini5hUsed !== undefined) {
    windows.push({
      id: 'gemini-5h',
      name: 'Gemini 5h',
      durationMs: 5 * HOUR_MS,
      scope: { kind: 'models', name: 'Gemini models' },
      usedPercent: params.gemini5hUsed,
      resetsAt: new Date(NOW + (params.gemini5hRemMs ?? 4 * HOUR_MS)).toISOString(),
    });
  }
  if (params.thirdParty5hUsed !== undefined) {
    windows.push({
      id: '3p-5h',
      name: 'Claude & GPT 5h',
      durationMs: 5 * HOUR_MS,
      scope: { kind: 'models', name: 'Claude and GPT models' },
      usedPercent: params.thirdParty5hUsed,
      resetsAt: new Date(NOW + (params.thirdParty5hRemMs ?? 4 * HOUR_MS)).toISOString(),
    });
  }
  return {
    id: params.id,
    label: params.id,
    plan: params.plan,
    state: params.state ?? 'signed-in',
    paused: false,
    ...(params.groupHolds !== undefined ? { groupHolds: params.groupHolds } : {}),
    usage: {
      updatedAt: NOW - 10_000,
      windows,
    },
  };
}

describe('issue #8151: model-pool isolation and weekly time-pacing weighted routing', () => {
  test('exhausted 3p-weekly and limited state from 3p never block or penalize Gemini routing', () => {
    const expiringPro = makeAntigravityAccount({
      id: 'acct_6b2ac827d2a5',
      plan: 'Google AI Pro',
      state: 'limited',
      geminiWeeklyUsed: 0,
      geminiWeeklyRemMs: 2 * DAY_MS + 10 * HOUR_MS,
      thirdPartyWeeklyUsed: 100,
      thirdPartyWeeklyRemMs: 2 * DAY_MS + 10 * HOUR_MS,
      groupHolds: {
        '3p': { limitedUntil: NOW + 2 * DAY_MS + 10 * HOUR_MS, heldAt: NOW - HOUR_MS },
      },
    });
    const freshPro = makeAntigravityAccount({
      id: 'acct_fresh_pro',
      plan: 'Google AI Pro',
      geminiWeeklyUsed: 10,
      geminiWeeklyRemMs: 6 * DAY_MS + 22 * HOUR_MS,
      thirdPartyWeeklyUsed: 0,
      thirdPartyWeeklyRemMs: 6 * DAY_MS + 22 * HOUR_MS,
    });

    const geminiScope = { vendor: 'antigravity' as const, model: 'gemini-3.1-pro' };
    const prefixedGeminiScope = {
      vendor: 'antigravity' as const,
      model: 'antigravity/gemini-3.1-pro',
    };
    const claudeScope = { vendor: 'antigravity' as const, model: 'claude-sonnet-4-6' };
    const prefixedClaudeScope = {
      vendor: 'antigravity' as const,
      model: 'antigravity/claude-sonnet-4-6',
    };

    expect(isRunnerVendorAccountQuotaBlocked(expiringPro, NOW, geminiScope)).toBe(false);
    expect(isRunnerVendorAccountQuotaBlocked(expiringPro, NOW, prefixedGeminiScope)).toBe(false);
    expect(isRunnerVendorAccountUsable(expiringPro, NOW, geminiScope)).toBe(true);
    expect(hasHeadroomForRole(expiringPro, NOW, geminiScope, 'worker')).toBe(true);
    expect(hasHeadroomForRole(expiringPro, NOW, geminiScope, 'coordinator')).toBe(true);

    expect(isRunnerVendorAccountQuotaBlocked(expiringPro, NOW, claudeScope)).toBe(true);
    expect(isRunnerVendorAccountQuotaBlocked(expiringPro, NOW, prefixedClaudeScope)).toBe(true);
    expect(isRunnerVendorAccountUsable(expiringPro, NOW, claudeScope)).toBe(false);

    const capsOnlyExpiring: MachineCapabilities['accounts'] = {
      antigravity: {
        activeAccountId: expiringPro.id,
        routingMode: 'balanced',
        accounts: [expiringPro],
      },
    };
    expect(
      runnerHasUsableVendorAccount(capsOnlyExpiring, 'antigravity', {
        switchesAccounts: true,
        model: 'gemini-3.1-pro',
        now: NOW,
      }),
    ).toBe(true);
    expect(
      runnerHasUsableVendorAccount(capsOnlyExpiring, 'antigravity', {
        switchesAccounts: true,
        model: 'claude-sonnet-4-6',
        now: NOW,
      }),
    ).toBe(false);

    const pool: MachineVendorAccounts = {
      activeAccountId: freshPro.id,
      routingMode: 'balanced',
      accounts: [freshPro, expiringPro],
    };
    const geminiPick = chooseRunnerVendorAccount(pool, {
      now: NOW,
      scope: geminiScope,
      role: 'worker',
      machineId: 'm-iso',
    });
    expect(geminiPick?.id).toBe('acct_6b2ac827d2a5');

    const claudePick = chooseRunnerVendorAccount(pool, {
      now: NOW,
      scope: claudeScope,
      role: 'worker',
      machineId: 'm-iso',
    });
    expect(claudePick?.id).toBe('acct_fresh_pro');
  });

  test('imminent-reset weekly surplus beats fresh account even when 5h usage is higher', () => {
    const imminentUltra = makeAntigravityAccount({
      id: 'ultra_expiring',
      plan: 'Google AI Ultra',
      geminiWeeklyUsed: 10,
      geminiWeeklyRemMs: 12 * HOUR_MS,
      gemini5hUsed: 50,
      gemini5hRemMs: 2 * HOUR_MS,
      thirdPartyWeeklyUsed: 100,
      thirdPartyWeeklyRemMs: 12 * HOUR_MS,
    });
    const freshPro = makeAntigravityAccount({
      id: 'pro_fresh',
      plan: 'Google AI Pro',
      geminiWeeklyUsed: 0,
      geminiWeeklyRemMs: 6 * DAY_MS + 22 * HOUR_MS,
      gemini5hUsed: 0,
      gemini5hRemMs: 5 * HOUR_MS,
      thirdPartyWeeklyUsed: 0,
      thirdPartyWeeklyRemMs: 6 * DAY_MS + 22 * HOUR_MS,
    });

    const chosen = selectBalancedAccount([freshPro, imminentUltra], {
      now: NOW,
      scope: { vendor: 'antigravity', model: 'gemini-3.1-pro' },
      activeAccountId: freshPro.id,
      preferActive: true,
    });
    expect(chosen?.id).toBe('ultra_expiring');
  });

  test('account-wide limited state without per-group headroom evidence remains blocked', () => {
    const legacyLimited: MachineAccountEntry = {
      id: 'legacy_limited',
      label: 'legacy_limited',
      plan: 'Google AI Pro',
      state: 'limited',
      paused: false,
    };
    const scope = { vendor: 'antigravity' as const, model: 'gemini-3.1-pro' };
    expect(isRunnerVendorAccountQuotaBlocked(legacyLimited, NOW, scope)).toBe(true);
    expect(isRunnerVendorAccountUsable(legacyLimited, NOW, scope)).toBe(false);
  });

  test('10-account pool simulation burns expiring weekly quota first with zero cross-pool contamination', () => {
    const antigravityAccounts: MachineAccountEntry[] = [
      makeAntigravityAccount({
        id: 'acct_ultra_1',
        plan: 'Google AI Ultra',
        geminiWeeklyUsed: 55,
        geminiWeeklyRemMs: 6 * DAY_MS + 20 * HOUR_MS,
        thirdPartyWeeklyUsed: 20,
        thirdPartyWeeklyRemMs: 6 * DAY_MS + 20 * HOUR_MS,
      }),
      makeAntigravityAccount({
        id: 'acct_6b2ac827d2a5',
        plan: 'Google AI Pro',
        state: 'limited',
        geminiWeeklyUsed: 0,
        geminiWeeklyRemMs: 2 * DAY_MS + 10 * HOUR_MS,
        thirdPartyWeeklyUsed: 100,
        thirdPartyWeeklyRemMs: 2 * DAY_MS + 10 * HOUR_MS,
        groupHolds: {
          '3p': { limitedUntil: NOW + 2 * DAY_MS + 10 * HOUR_MS, heldAt: NOW - HOUR_MS },
        },
      }),
      makeAntigravityAccount({
        id: 'acct_pro_2',
        plan: 'Google AI Pro',
        geminiWeeklyUsed: 10,
        geminiWeeklyRemMs: 6 * DAY_MS + 22 * HOUR_MS,
        thirdPartyWeeklyUsed: 15,
        thirdPartyWeeklyRemMs: 6 * DAY_MS + 22 * HOUR_MS,
      }),
      makeAntigravityAccount({
        id: 'acct_pro_3',
        plan: 'Google AI Pro',
        geminiWeeklyUsed: 10,
        geminiWeeklyRemMs: 6 * DAY_MS + 22 * HOUR_MS,
        thirdPartyWeeklyUsed: 15,
        thirdPartyWeeklyRemMs: 6 * DAY_MS + 22 * HOUR_MS,
      }),
      makeAntigravityAccount({
        id: 'acct_pro_4',
        plan: 'Google AI Pro',
        geminiWeeklyUsed: 10,
        geminiWeeklyRemMs: 6 * DAY_MS + 18 * HOUR_MS,
        thirdPartyWeeklyUsed: 20,
        thirdPartyWeeklyRemMs: 6 * DAY_MS + 18 * HOUR_MS,
      }),
      makeAntigravityAccount({
        id: 'acct_pro_5',
        plan: 'Google AI Pro',
        geminiWeeklyUsed: 12,
        geminiWeeklyRemMs: 6 * DAY_MS + 16 * HOUR_MS,
        thirdPartyWeeklyUsed: 25,
        thirdPartyWeeklyRemMs: 6 * DAY_MS + 16 * HOUR_MS,
      }),
      makeAntigravityAccount({
        id: 'acct_pro_6',
        plan: 'Google AI Pro',
        geminiWeeklyUsed: 15,
        geminiWeeklyRemMs: 6 * DAY_MS + 14 * HOUR_MS,
        thirdPartyWeeklyUsed: 30,
        thirdPartyWeeklyRemMs: 6 * DAY_MS + 14 * HOUR_MS,
      }),
      makeAntigravityAccount({
        id: 'acct_pro_7',
        plan: 'Google AI Pro',
        geminiWeeklyUsed: 15,
        geminiWeeklyRemMs: 6 * DAY_MS + 12 * HOUR_MS,
        thirdPartyWeeklyUsed: 100,
        thirdPartyWeeklyRemMs: 6 * DAY_MS + 12 * HOUR_MS,
        state: 'limited',
      }),
    ];

    const pool: MachineVendorAccounts = {
      activeAccountId: 'acct_pro_2',
      routingMode: 'balanced',
      accounts: antigravityAccounts,
    };

    const geminiPicks: string[] = [];
    const claudePicks: string[] = [];
    const geminiScope = { vendor: 'antigravity' as const, model: 'gemini-3.1-pro' };
    const claudeScope = { vendor: 'antigravity' as const, model: 'claude-sonnet-4-6' };

    for (let step = 0; step < 30; step += 1) {
      const simNow = NOW + step * HOUR_MS;
      const gPick = chooseRunnerVendorAccount(pool, {
        now: simNow,
        scope: geminiScope,
        role: 'worker',
        machineId: 'm-sim',
      });
      expect(gPick).not.toBeNull();
      geminiPicks.push(gPick!.id);
      const gWin = gPick!.usage?.windows?.find((w) => w.id === 'gemini-weekly');
      if (gWin) {
        const cost = gPick!.plan === 'Google AI Ultra' ? 2 : 10;
        (gWin as { usedPercent: number }).usedPercent = Math.min(100, gWin.usedPercent + cost);
      }

      const cPick = chooseRunnerVendorAccount(pool, {
        now: simNow,
        scope: claudeScope,
        role: 'worker',
        machineId: 'm-sim',
      });
      expect(cPick).not.toBeNull();
      claudePicks.push(cPick!.id);
      const cWin = cPick!.usage?.windows?.find((w) => w.id === '3p-weekly');
      if (cWin) {
        const cost = cPick!.plan === 'Google AI Ultra' ? 2 : 10;
        (cWin as { usedPercent: number }).usedPercent = Math.min(100, cWin.usedPercent + cost);
      }
    }

    expect(geminiPicks[0]).toBe('acct_6b2ac827d2a5');
    const expiringFinalGeminiUsed =
      antigravityAccounts
        .find((a) => a.id === 'acct_6b2ac827d2a5')
        ?.usage?.windows?.find((w) => w.id === 'gemini-weekly')?.usedPercent ?? 0;
    expect(expiringFinalGeminiUsed).toBeGreaterThanOrEqual(70);

    expect(claudePicks).not.toContain('acct_6b2ac827d2a5');
    expect(claudePicks).not.toContain('acct_pro_7');
    expect(claudePicks.filter((id) => id === 'acct_ultra_1').length).toBeGreaterThan(
      claudePicks.filter((id) => id === 'acct_pro_2').length,
    );
  });
});
