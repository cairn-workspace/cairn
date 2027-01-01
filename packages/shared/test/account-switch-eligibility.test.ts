import { describe, expect, test } from 'vitest';
import {
  type AccountEligibilityEntry,
  evaluateAccountSwitchAvailability,
  filterEligibleSpareAccounts,
} from '../src/models/account-switch-eligibility.js';

const NOW = 1_750_000_000_000;
const HOUR = 3_600_000;

function acct(
  id: string,
  overrides: Partial<AccountEligibilityEntry> = {},
): AccountEligibilityEntry {
  return {
    id,
    state: 'signed-in',
    paused: false,
    ...overrides,
  };
}

describe('account-switch-eligibility shared SSOT', () => {
  test('reports all 7 unavailableReason outcomes accurately', () => {
    expect(
      evaluateAccountSwitchAvailability({
        vendor: 'antigravity',
        online: false,
        accounts: [acct('a1'), acct('a2')],
        currentAccountId: 'a1',
        now: NOW,
      }).unavailableReason,
    ).toBe('offline');

    expect(
      evaluateAccountSwitchAvailability({
        vendor: 'cursor',
        online: true,
        accounts: [acct('a1')],
        currentAccountId: 'a1',
        now: NOW,
      }).unavailableReason,
    ).toBe('single-os-login');

    expect(
      evaluateAccountSwitchAvailability({
        vendor: 'antigravity',
        online: true,
        accounts: [acct('a1')],
        currentAccountId: 'a1',
        now: NOW,
      }).unavailableReason,
    ).toBe('no-other-account');

    expect(
      evaluateAccountSwitchAvailability({
        vendor: 'antigravity',
        model: 'gemini-pro-orchestrator-neon',
        online: true,
        accounts: [
          acct('a1', { state: 'limited', limitedUntil: NOW + HOUR }),
          acct('a2', { groupHolds: { gemini: { cooldownUntil: NOW + HOUR } } }),
        ],
        currentAccountId: 'a1',
        now: NOW,
      }).unavailableReason,
    ).toBe('all-cooling-down');

    expect(
      evaluateAccountSwitchAvailability({
        vendor: 'antigravity',
        online: true,
        accounts: [acct('a1'), acct('a2', { paused: true })],
        currentAccountId: 'a1',
        now: NOW,
      }).unavailableReason,
    ).toBe('all-paused');

    expect(
      evaluateAccountSwitchAvailability({
        vendor: 'antigravity',
        model: 'gemini-pro-orchestrator-neon',
        online: true,
        accounts: [
          acct('a1'),
          acct('a2', { paused: true }),
          acct('a3', { cooldownUntil: NOW + HOUR }),
        ],
        currentAccountId: 'a1',
        now: NOW,
      }).unavailableReason,
    ).toBe('all-paused-or-cooling');

    expect(
      evaluateAccountSwitchAvailability({
        vendor: 'antigravity',
        online: true,
        accounts: [
          acct('a1'),
          acct('a2', { state: 'expired' }),
          acct('a3', { state: 'suspended' }),
        ],
        currentAccountId: 'a1',
        now: NOW,
      }).unavailableReason,
    ).toBe('all-unavailable');
  });

  test('isolates dual quota groups so 3p-limited account remains eligible for gemini', () => {
    const list: AccountEligibilityEntry[] = [
      acct('a1', { state: 'limited', groupHolds: { gemini: { limitedUntil: NOW + HOUR } } }),
      acct('a2', {
        state: 'limited',
        groupHolds: { '3p': { limitedUntil: NOW + HOUR } },
        usage: {
          updatedAt: NOW,
          windows: [
            { id: 'gemini-5h', usedPercent: 22, resetsAt: new Date(NOW + HOUR).toISOString() },
            { id: '3p-5h', usedPercent: 100, resetsAt: new Date(NOW + HOUR).toISOString() },
          ],
        },
      }),
      acct('a3', {
        state: 'signed-in',
        usage: {
          updatedAt: NOW,
          windows: [
            { id: 'gemini-5h', usedPercent: 100, resetsAt: new Date(NOW + HOUR).toISOString() },
          ],
        },
      }),
    ];

    const spares = filterEligibleSpareAccounts(
      list,
      NOW,
      { vendor: 'antigravity', model: 'gemini-pro-orchestrator-neon' },
      'a1',
    );
    expect(spares.map((entry) => entry.id)).toEqual(['a2']);
    expect(
      evaluateAccountSwitchAvailability({
        vendor: 'antigravity',
        model: 'gemini-pro-orchestrator-neon',
        online: true,
        accounts: list,
        currentAccountId: 'a1',
        now: NOW,
      }),
    ).toMatchObject({
      unavailableReason: null,
      counts: { otherTotal: 2, eligible: 1, quotaBlocked: 1, paused: 0, unavailable: 0 },
    });
  });
});
