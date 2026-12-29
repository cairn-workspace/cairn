import { describe, expect, it } from 'vitest';
import {
  activeQuotaHoldUntil,
  everyQuotaGroupHeld,
  quotaGroupOfModel,
} from '../src/models/account-quota-scope.js';

describe('account quota scope', () => {
  it('puts CodeBuddy free models in their own group and leaves paid models unscoped', () => {
    expect(quotaGroupOfModel('codebuddy', 'hy4flash-free')).toBe('free');
    expect(quotaGroupOfModel('codebuddy', 'codebuddy/hy4flash-free')).toBe('free');
    expect(quotaGroupOfModel('codebuddy', 'hy4flash')).toBeNull();
    expect(quotaGroupOfModel('codebuddy', undefined)).toBeNull();
    expect(quotaGroupOfModel('claude', 'sonnet-free')).toBeNull();
    expect(quotaGroupOfModel('antigravity', 'gemini-4-hydrogen')).toBe('gemini');
    expect(quotaGroupOfModel('antigravity', 'claude-sonnet-5-5')).toBe('3p');
  });

  it('a free-pool hold gates free models only, not paid models of the same account', () => {
    const now = 1_000;
    const entry = { groupHolds: { free: { limitedUntil: now + 500 } } };

    expect(activeQuotaHoldUntil(entry, 'limitedUntil', 'free', now)).toBe(now + 500);
    expect(activeQuotaHoldUntil(entry, 'limitedUntil', null, now)).toBeUndefined();
    expect(activeQuotaHoldUntil(entry, 'limitedUntil', 'free', now + 500)).toBeUndefined();
    expect(everyQuotaGroupHeld(entry, now)).toBe(false);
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
