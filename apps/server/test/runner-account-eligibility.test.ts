import type { MachineAccountEntry } from '@cairn/shared';
import { describe, expect, test } from 'vitest';
import {
  isRunnerVendorAccountQuotaBlocked,
  isRunnerVendorAccountUsable,
} from '../src/services/machines/runner-account-eligibility.js';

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
