import { describe, expect, it } from 'vitest';
import {
  activeQuotaHoldUntil,
  everyQuotaGroupHeld,
  quotaGroupOfModel,
  storesQuotaHoldsForVendor,
} from '../src/models/account-quota-scope.js';

describe('account quota scope', () => {
  it('scopes only Antigravity model families and leaves CodeBuddy unscoped', () => {
    expect(quotaGroupOfModel('codebuddy', 'hy4flash-free')).toBeNull();
    expect(quotaGroupOfModel('codebuddy', 'codebuddy/hy4flash-free')).toBeNull();
    expect(quotaGroupOfModel('codebuddy', 'hy4flash')).toBeNull();
    expect(quotaGroupOfModel('codebuddy', undefined)).toBeNull();
    expect(quotaGroupOfModel('claude', 'sonnet-free')).toBeNull();
    expect(quotaGroupOfModel('antigravity', 'gemini-4-hydrogen')).toBe('gemini');
    expect(quotaGroupOfModel('antigravity', 'claude-sonnet-5-5')).toBe('3p');
    expect(storesQuotaHoldsForVendor('codebuddy')).toBe(false);
    expect(storesQuotaHoldsForVendor('claude')).toBe(true);
    expect(storesQuotaHoldsForVendor('antigravity')).toBe(true);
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
