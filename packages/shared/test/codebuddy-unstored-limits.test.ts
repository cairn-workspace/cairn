import { describe, expect, it } from 'vitest';
import { quotaGroupOfModel } from '../src/models/account-quota-scope.js';
import {
  isRunnerVendorAccountQuotaBlocked,
  isRunnerVendorAccountUsable,
} from '../src/models/account-switch-eligibility.js';
import {
  ACCOUNT_ROUTING_MODES,
  accountRoutingModeSchema,
  normalizeAccountRoutingMode,
} from '../src/models/account-weight.js';
import {
  mergeReportedCapabilities,
  parseStoredCapabilities,
  QUOTA_GROUPS,
} from '../src/protocol/machine-capabilities.js';

describe('CodeBuddy unstored limits, removed free group, and 2-choice routing policy (#9284)', () => {
  it('ignores stored limits and limited state on CodeBuddy while credits remain', () => {
    const now = 1_700_000_000_000;
    const staleEntry = {
      id: 'cb-1',
      state: 'limited',
      paused: false,
      limitedUntil: now + 3_600_000,
      cooldownUntil: now + 3_600_000,
      usage: {
        updatedAt: now,
        windows: [{ id: 'credits', name: 'Credits', usedPercent: 88.1 }],
      },
    };
    const scope = { vendor: 'codebuddy' as const, model: 'codebuddy/hy4.1-flash' };
    expect(isRunnerVendorAccountQuotaBlocked(staleEntry, now, scope)).toBe(false);
    expect(isRunnerVendorAccountUsable(staleEntry, now, scope)).toBe(true);
  });

  it('never carries forward or stores limits for CodeBuddy when merging reports', () => {
    const now = 1_700_000_000_000;
    const prev = {
      mcpServers: [],
      skills: [],
      accounts: {
        codebuddy: {
          activeAccountId: 'cb-1',
          accounts: [
            {
              id: 'cb-1',
              label: 'CodeBuddy',
              identity: 'user@example.com',
              state: 'limited' as const,
              paused: false,
              limitedUntil: now + 3_600_000,
              cooldownUntil: now + 3_600_000,
              heldAt: now - 10_000,
            },
          ],
        },
      },
    };
    const reported = {
      mcpServers: [],
      skills: [],
      accounts: {
        codebuddy: {
          activeAccountId: 'cb-1',
          accounts: [
            {
              id: 'cb-1',
              label: 'CodeBuddy',
              identity: 'user@example.com',
              state: 'signed-in' as const,
              paused: false,
              usage: {
                updatedAt: now,
                windows: [{ id: 'credits', name: 'Credits', usedPercent: 88.1 }],
              },
            },
          ],
        },
      },
    };
    const merged = mergeReportedCapabilities(prev, reported, now);
    const acc = merged.accounts?.codebuddy?.accounts[0];
    expect(acc?.state).toBe('signed-in');
    expect(acc?.limitedUntil).toBeUndefined();
    expect(acc?.cooldownUntil).toBeUndefined();
    expect(acc?.heldAt).toBeUndefined();
  });

  it('removes the free quota group from QUOTA_GROUPS and quotaGroupOfModel', () => {
    expect(QUOTA_GROUPS).toEqual(['gemini', '3p']);
    expect(quotaGroupOfModel('codebuddy', 'hy4flash-free')).toBeNull();
    expect(quotaGroupOfModel('codebuddy', 'codebuddy/hy4flash-free')).toBeNull();
  });

  it('exposes only balanced and manual routing modes and reads saved order as balanced', () => {
    expect(ACCOUNT_ROUTING_MODES).toEqual(['balanced', 'manual']);
    expect(accountRoutingModeSchema.safeParse('order').success).toBe(false);
    expect(normalizeAccountRoutingMode('order')).toBe('balanced');
    const parsed = parseStoredCapabilities({
      mcpServers: [],
      skills: [],
      accounts: {
        claude: {
          activeAccountId: 'a',
          routingMode: 'order',
          accounts: [{ id: 'a', label: 'A', state: 'signed-in', paused: false }],
        },
      },
    });
    expect(parsed?.accounts?.claude?.routingMode).toBe('balanced');
  });
});
