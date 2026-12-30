import { describe, expect, it } from 'vitest';
import { ONESHOT_ROLE_PROFILE } from '../src/roles/oneshot.js';

describe('ONESHOT_ROLE_PROFILE', () => {
  it('defines a frozen read-only single-turn role profile', () => {
    expect(Object.isFrozen(ONESHOT_ROLE_PROFILE)).toBe(true);
    expect(Object.isFrozen(ONESHOT_ROLE_PROFILE.allowedTrustTiers)).toBe(true);
    expect(ONESHOT_ROLE_PROFILE.role).toBe('oneshot');
    expect(ONESHOT_ROLE_PROFILE.label).toBe('One-Shot');
    expect(ONESHOT_ROLE_PROFILE.canWriteWorkspace).toBe(false);
    expect(ONESHOT_ROLE_PROFILE.canDispatchTasks).toBe(false);
    expect(ONESHOT_ROLE_PROFILE.canAskOwner).toBe(false);
    expect(ONESHOT_ROLE_PROFILE.canMutateDurableState).toBe(false);
    expect(ONESHOT_ROLE_PROFILE.allowedTrustTiers).toEqual(['read_only']);
    expect(ONESHOT_ROLE_PROFILE.maxTurns).toBe(1);
  });
});
