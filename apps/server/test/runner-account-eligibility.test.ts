import type { MachineAccountEntry } from '@cairn/shared';
import { describe, expect, test } from 'vitest';
import { applyQuotaHoldToAccount } from '../src/accounts/providers/shared-identity-cooldown.js';
import {
  chooseRunnerVendorAccount,
  isRunnerVendorAccountQuotaBlocked,
  isRunnerVendorAccountUsable,
} from '../src/machines/runner-account-eligibility.js';

const MIN = 60_000;
const HOUR = 60 * MIN;

function window(id: string, usedPercent: number, resetsAt?: number) {
  return {
    name: id,
    id,
    usedPercent,
    ...(resetsAt !== undefined ? { resetsAt: new Date(resetsAt).toISOString() } : {}),
  };
}

function stuckLimitedAccount(
  now: number,
  extra: Partial<MachineAccountEntry> = {},
): MachineAccountEntry {
  return {
    id: 'acct-a',
    label: 'Antigravity',
    state: 'limited',
    paused: true,
    usage: {
      updatedAt: now - 45 * MIN,
      windows: [
        window('gemini-weekly', 87.9, now + 4 * 24 * HOUR),
        window('gemini-5h', 100, now - 10 * MIN),
        window('3p-weekly', 100, now + 4 * 24 * HOUR),
        window('3p-5h', 0),
      ],
    },
    ...extra,
  };
}

describe('an account whose quota window already reset is usable again', () => {
  test('state limited with only a past-reset window on the model group counts as usable', () => {
    const now = Date.now();
    const scope = { vendor: 'antigravity', model: 'gemini-4-hydrogen' } as const;
    expect(isRunnerVendorAccountUsable(stuckLimitedAccount(now), now, scope)).toBe(true);
  });

  test('the same account stays unusable for the group whose window is still exhausted', () => {
    const now = Date.now();
    const scope = { vendor: 'antigravity', model: 'claude-sonnet-4-6' } as const;
    expect(isRunnerVendorAccountUsable(stuckLimitedAccount(now), now, scope)).toBe(false);
  });

  test('a recorded hold that has not elapsed still wins over the reset window', () => {
    const now = Date.now();
    const scope = { vendor: 'antigravity', model: 'gemini-4-hydrogen' } as const;
    const held = stuckLimitedAccount(now, { limitedUntil: now + HOUR });
    expect(isRunnerVendorAccountUsable(held, now, scope)).toBe(false);
  });

  test('a limited account with no window evidence stays unusable', () => {
    const now = Date.now();
    const scope = { vendor: 'antigravity', model: 'gemini-4-hydrogen' } as const;
    const bare: MachineAccountEntry = { id: 'a', label: 'a', state: 'limited', paused: false };
    expect(isRunnerVendorAccountUsable(bare, now, scope)).toBe(false);
  });

  test('unscoped eligibility releases a limited account once all exhausted windows have elapsed resetsAt', () => {
    const now = Date.now();
    const elapsedOnly: MachineAccountEntry = {
      id: 'acct-b',
      label: 'Codex',
      state: 'limited',
      paused: false,
      usage: {
        updatedAt: now - 45 * MIN,
        windows: [
          window('session-5h', 100, now - 5 * MIN),
          window('weekly', 40, now + 3 * 24 * HOUR),
        ],
      },
    };
    expect(isRunnerVendorAccountQuotaBlocked(elapsedOnly, now)).toBe(false);
    expect(isRunnerVendorAccountUsable(elapsedOnly, now)).toBe(true);
    expect(isRunnerVendorAccountQuotaBlocked(stuckLimitedAccount(now), now)).toBe(true);
    expect(isRunnerVendorAccountUsable(stuckLimitedAccount(now), now)).toBe(false);
  });

  test('a limited account exhausted only on another quota group remains usable for an unaffected model group', () => {
    const now = Date.now();
    const otherGroupLimited: MachineAccountEntry = {
      id: 'acct-cross-group',
      label: 'Antigravity',
      state: 'limited',
      paused: false,
      usage: {
        updatedAt: now - 5 * MIN,
        windows: [window('gemini-pro', 20, now + 2 * HOUR), window('3p-5h', 100, now + HOUR)],
      },
    };
    const geminiScope = { vendor: 'antigravity', model: 'gemini-4-hydrogen' } as const;
    const claudeScope = { vendor: 'antigravity', model: 'claude-sonnet-4-6' } as const;
    expect(isRunnerVendorAccountUsable(otherGroupLimited, now, geminiScope)).toBe(true);
    expect(isRunnerVendorAccountUsable(otherGroupLimited, now, claudeScope)).toBe(false);
    expect(isRunnerVendorAccountUsable(otherGroupLimited, now)).toBe(false);
  });
});

describe('expired limitedUntil and cooldownUntil holds release limited accounts (#8722)', () => {
  test('a rate-limited account marked limited by applyQuotaHoldToAccount becomes usable once limitedUntil and cooldownUntil elapse', () => {
    const t0 = Date.now();
    const base: MachineAccountEntry = {
      id: 'acct-codex-1',
      label: 'Codex 1',
      state: 'signed-in',
      paused: false,
      usage: {
        updatedAt: t0 - 2 * MIN,
        windows: [window('session-5h', 40, t0 + 3 * HOUR)],
      },
    };
    const held = applyQuotaHoldToAccount(base, null, t0 + 5 * MIN, t0 + 5 * MIN, t0);
    expect(held.state).toBe('limited');
    const scope = { vendor: 'codex', model: 'gpt-5.4' } as const;

    expect(isRunnerVendorAccountQuotaBlocked(held, t0 + MIN, scope)).toBe(true);
    expect(isRunnerVendorAccountUsable(held, t0 + MIN, scope)).toBe(false);

    const afterExpiry = t0 + 5 * MIN + 1_000;
    expect(isRunnerVendorAccountQuotaBlocked(held, afterExpiry, scope)).toBe(false);
    expect(isRunnerVendorAccountUsable(held, afterExpiry, scope)).toBe(true);
    expect(
      chooseRunnerVendorAccount(
        { activeAccountId: held.id, accounts: [held] },
        { now: afterExpiry, scope },
      )?.id,
    ).toBe(held.id);
  });

  test('expired groupHolds release only the elapsed quota group and release unscoped once all groupHolds expire', () => {
    const now = Date.now();
    const entry: MachineAccountEntry = {
      id: 'acct-ag-holds',
      label: 'Antigravity',
      state: 'limited',
      paused: false,
      groupHolds: {
        gemini: {
          limitedUntil: now - 5 * MIN,
          cooldownUntil: now - 5 * MIN,
          heldAt: now - 10 * MIN,
        },
        '3p': {
          limitedUntil: now + 30 * MIN,
          cooldownUntil: now + 30 * MIN,
          heldAt: now - 10 * MIN,
        },
      },
    };
    const geminiScope = { vendor: 'antigravity', model: 'gemini-4-hydrogen' } as const;
    const claudeScope = { vendor: 'antigravity', model: 'claude-sonnet-4-6' } as const;

    expect(isRunnerVendorAccountQuotaBlocked(entry, now, geminiScope)).toBe(false);
    expect(isRunnerVendorAccountUsable(entry, now, geminiScope)).toBe(true);
    expect(isRunnerVendorAccountQuotaBlocked(entry, now, claudeScope)).toBe(true);
    expect(isRunnerVendorAccountUsable(entry, now, claudeScope)).toBe(false);
    expect(isRunnerVendorAccountQuotaBlocked(entry, now)).toBe(true);
    expect(isRunnerVendorAccountUsable(entry, now)).toBe(false);

    const allExpired = now + 31 * MIN;
    expect(isRunnerVendorAccountQuotaBlocked(entry, allExpired, claudeScope)).toBe(false);
    expect(isRunnerVendorAccountUsable(entry, allExpired, claudeScope)).toBe(true);
    expect(isRunnerVendorAccountQuotaBlocked(entry, allExpired)).toBe(false);
    expect(isRunnerVendorAccountUsable(entry, allExpired)).toBe(true);
  });

  test('expired limitedUntil does not override an active exhausted window or active cooldownUntil, and non-finite holds stay blocked', () => {
    const now = Date.now();
    const scope = { vendor: 'codex', model: 'gpt-5.4' } as const;
    const stillExhausted: MachineAccountEntry = {
      id: 'acct-exhausted',
      label: 'Codex',
      state: 'limited',
      paused: false,
      limitedUntil: now - 5 * MIN,
      usage: {
        updatedAt: now - 10 * MIN,
        windows: [window('session-5h', 100, now + 2 * HOUR)],
      },
    };
    expect(isRunnerVendorAccountQuotaBlocked(stillExhausted, now, scope)).toBe(true);
    expect(isRunnerVendorAccountUsable(stillExhausted, now, scope)).toBe(false);

    const stillCooling: MachineAccountEntry = {
      id: 'acct-cooling',
      label: 'Codex',
      state: 'limited',
      paused: false,
      limitedUntil: now - 5 * MIN,
      cooldownUntil: now + 5 * MIN,
    };
    expect(isRunnerVendorAccountQuotaBlocked(stillCooling, now, scope)).toBe(true);
    expect(isRunnerVendorAccountUsable(stillCooling, now, scope)).toBe(false);

    const nonFiniteHold: MachineAccountEntry = {
      id: 'acct-nan',
      label: 'Codex',
      state: 'limited',
      paused: false,
      limitedUntil: Number.NaN,
    };
    expect(isRunnerVendorAccountQuotaBlocked(nonFiniteHold, now, scope)).toBe(true);
    expect(isRunnerVendorAccountUsable(nonFiniteHold, now, scope)).toBe(false);
  });

  test('renewed groupHold heals only scoped quota group without overriding active account-wide holds (#8582)', () => {
    const now = Date.now();
    const geminiScope = { vendor: 'antigravity', model: 'gemini-4-hydrogen' } as const;
    const base: MachineAccountEntry = {
      id: 'acct-stale-heal',
      label: 'Antigravity',
      state: 'limited',
      paused: false,
      groupHolds: {
        gemini: {
          limitedUntil: now + 4 * HOUR,
          cooldownUntil: now + 4 * HOUR,
          heldAt: now - 10 * MIN,
        },
      },
      usage: {
        updatedAt: now - MIN,
        windows: [
          { ...window('gemini-weekly', 40, now + 4 * HOUR), durationMs: 7 * 24 * HOUR },
          { ...window('gemini-5h', 10, now + HOUR), durationMs: 5 * HOUR },
        ],
      },
    };
    expect(isRunnerVendorAccountQuotaBlocked(base, now, geminiScope)).toBe(false);
    expect(isRunnerVendorAccountUsable(base, now, geminiScope)).toBe(true);

    // Account-wide hold stays blocking even when groupHold renewed
    const withWideHold: MachineAccountEntry = { ...base, limitedUntil: now + HOUR };
    expect(isRunnerVendorAccountQuotaBlocked(withWideHold, now, geminiScope)).toBe(true);
    expect(isRunnerVendorAccountUsable(withWideHold, now, geminiScope)).toBe(false);

    // Missing group scope keeps raw hold blocking
    expect(isRunnerVendorAccountQuotaBlocked(base, now, { vendor: 'antigravity' })).toBe(true);
    // Missing groupHold entry keeps wide hold blocking
    const noGroup: MachineAccountEntry = { ...withWideHold, groupHolds: {} };
    expect(isRunnerVendorAccountQuotaBlocked(noGroup, now, geminiScope)).toBe(true);
  });
});
