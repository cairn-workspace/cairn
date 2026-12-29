import { describe, expect, it } from 'vitest';
import { HELPER_ROLE_PROFILE } from '../src/roles/helper.js';

describe('HELPER_ROLE_PROFILE', () => {
  it('defines a frozen read-only bounded helper role profile', () => {
    expect(Object.isFrozen(HELPER_ROLE_PROFILE)).toBe(true);
    expect(Object.isFrozen(HELPER_ROLE_PROFILE.allowedTrustTiers)).toBe(true);
    expect(HELPER_ROLE_PROFILE.role).toBe('helper');
    expect(HELPER_ROLE_PROFILE.label).toBe('Helper');
    expect(HELPER_ROLE_PROFILE.canWriteWorkspace).toBe(false);
    expect(HELPER_ROLE_PROFILE.canDispatchTasks).toBe(false);
    expect(HELPER_ROLE_PROFILE.canAskOwner).toBe(false);
    expect(HELPER_ROLE_PROFILE.canMutateDurableState).toBe(false);
    expect(HELPER_ROLE_PROFILE.allowedTrustTiers).toEqual(['read_only']);
    expect(HELPER_ROLE_PROFILE.maxTurns).toBe(8);
  });
});
