import { describe, expect, test } from 'vitest';
import {
  accountWeightSchema,
  machineAccountEntrySchema,
  machineVendorAccountsSchema,
  mergeReportedCapabilities,
  normalizeAccountWeight,
  recommendedAccountWeightForPlan,
} from '../src/index.js';

describe('machine account weight schema and one-time plan seeding', () => {
  test('validates integer weights in 1..100 and rejects out-of-range values', () => {
    expect(accountWeightSchema.safeParse(1).success).toBe(true);
    expect(accountWeightSchema.safeParse(5).success).toBe(true);
    expect(accountWeightSchema.safeParse(100).success).toBe(true);
    expect(accountWeightSchema.safeParse(0).success).toBe(false);
    expect(accountWeightSchema.safeParse(101).success).toBe(false);
    expect(accountWeightSchema.safeParse(1.5).success).toBe(false);
    expect(normalizeAccountWeight(undefined)).toBe(1);
    expect(normalizeAccountWeight(0)).toBe(1);
    expect(normalizeAccountWeight(250)).toBe(100);
  });

  test('seeds recommended initial weight from plan label', () => {
    expect(recommendedAccountWeightForPlan('Google AI Ultra')).toBe(5);
    expect(recommendedAccountWeightForPlan('Claude Max')).toBe(3);
    expect(recommendedAccountWeightForPlan('ChatGPT Pro')).toBe(1);
    expect(recommendedAccountWeightForPlan('Free')).toBe(1);
    expect(recommendedAccountWeightForPlan(undefined)).toBe(1);
  });

  test('seeds weight once on discovery and preserves it across subsequent capability merges', () => {
    const initial = mergeReportedCapabilities(undefined, {
      mcpServers: [],
      skills: [],
      accounts: {
        claude: {
          activeAccountId: 'a1',
          routingMode: 'balanced',
          accounts: [
            {
              id: 'a1',
              label: 'Ultra',
              identity: 'u@example.com',
              state: 'signed-in',
              plan: 'Ultra',
              paused: false,
            },
            {
              id: 'a2',
              label: 'Max',
              identity: 'm@example.com',
              state: 'signed-in',
              plan: 'Max',
              paused: false,
            },
            {
              id: 'a3',
              label: 'Pro',
              identity: 'p@example.com',
              state: 'signed-in',
              plan: 'Pro',
              paused: false,
            },
          ],
        },
      },
    });
    const firstAccounts = initial.accounts?.claude?.accounts ?? [];
    expect(firstAccounts.map((a) => a.weight)).toEqual([5, 3, 1]);

    const initialClaude = initial.accounts?.claude;
    expect(initialClaude).toBeDefined();
    if (initialClaude === undefined) throw new Error('missing claude slot');
    const customized = {
      ...initial,
      accounts: {
        claude: {
          ...initialClaude,
          accounts: firstAccounts.map((a) => (a.id === 'a3' ? { ...a, weight: 8 } : a)),
        },
      },
    };
    const nextReport = mergeReportedCapabilities(customized, {
      mcpServers: [],
      skills: [],
      accounts: {
        claude: {
          activeAccountId: 'a1',
          accounts: [
            {
              id: 'a1',
              label: 'Ultra',
              identity: 'u@example.com',
              state: 'signed-in',
              plan: 'Free',
              paused: false,
            },
            {
              id: 'a2',
              label: 'Max',
              identity: 'm@example.com',
              state: 'signed-in',
              plan: 'Ultra',
              paused: false,
            },
            {
              id: 'a3',
              label: 'Pro',
              identity: 'p@example.com',
              state: 'signed-in',
              plan: 'Free',
              paused: false,
            },
          ],
        },
      },
    });
    expect(nextReport.accounts?.claude?.routingMode).toBe('balanced');
    expect(nextReport.accounts?.claude?.accounts.map((a) => a.weight)).toEqual([5, 3, 8]);
    expect(
      machineAccountEntrySchema.safeParse(nextReport.accounts?.claude?.accounts[0]).success,
    ).toBe(true);
    expect(machineVendorAccountsSchema.safeParse(nextReport.accounts?.claude).success).toBe(true);
  });
});
