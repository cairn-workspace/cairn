import { describe, expect, it } from 'vitest';
import {
  activeQuotaHoldUntil,
  everyQuotaGroupHeld,
  quotaGatesDispatch,
  quotaGroupOfModel,
} from '../src/models/account-quota-scope.js';
import {
  isRunnerVendorAccountQuotaBlocked,
  isRunnerVendorAccountUsable,
} from '../src/models/account-switch-eligibility.js';
import { ACCOUNT_VENDORS } from '../src/protocol/machine-capabilities.js';

describe('account quota scope', () => {
  it('groups Antigravity models by the quota they draw from', () => {
    expect(quotaGroupOfModel('antigravity', 'gemini-4-hydrogen')).toBe('gemini');
    expect(quotaGroupOfModel('antigravity', 'claude-sonnet-5-5')).toBe('3p');
    expect(quotaGroupOfModel('codebuddy', 'hy4flash-free')).toBeNull();
    expect(quotaGroupOfModel('claude', 'sonnet-free')).toBeNull();
  });

  it('never blocks a CodeBuddy account on a remembered limit, while other vendors still are', () => {
    const now = 1_000;
    const entry = {
      id: 'a',
      state: 'limited' as const,
      limitedUntil: now + 500,
      cooldownUntil: now + 500,
      paused: false,
      usage: { windows: [{ id: 'credits', usedPercent: 100 }], updatedAt: now },
    };
    for (const vendor of ACCOUNT_VENDORS) {
      const scope = { vendor, model: 'any-model' };
      expect(isRunnerVendorAccountQuotaBlocked(entry, now, scope)).toBe(quotaGatesDispatch(vendor));
      expect(isRunnerVendorAccountUsable(entry, now, scope)).toBe(!quotaGatesDispatch(vendor));
      expect(isRunnerVendorAccountUsable({ ...entry, state: 'signed-out' }, now, scope)).toBe(
        false,
      );
    }
    expect(ACCOUNT_VENDORS.filter((vendor) => !quotaGatesDispatch(vendor))).toEqual(['codebuddy']);
  });

  it('an account is limited as a whole only when every model family is held', () => {
    const now = 1_000;
    const held = { limitedUntil: now + 1 };

    expect(everyQuotaGroupHeld({ groupHolds: { gemini: held, '3p': held } }, now)).toBe(true);
    expect(everyQuotaGroupHeld({ groupHolds: { gemini: held } }, now)).toBe(false);
    expect(everyQuotaGroupHeld({ limitedUntil: now + 1 }, now)).toBe(true);
    expect(activeQuotaHoldUntil({ groupHolds: { gemini: held } }, 'limitedUntil', null, now)).toBe(
      now + 1,
    );
  });
});
