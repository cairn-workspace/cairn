import { describe, expect, it } from 'vitest';
import { COORDINATOR_ROLE_PROFILE } from '../src/roles/coordinator.js';

describe('COORDINATOR_ROLE_PROFILE', () => {
  it('defines a frozen control-plane coordinator role profile', () => {
    expect(Object.isFrozen(COORDINATOR_ROLE_PROFILE)).toBe(true);
    expect(Object.isFrozen(COORDINATOR_ROLE_PROFILE.allowedTrustTiers)).toBe(true);
    expect(COORDINATOR_ROLE_PROFILE.role).toBe('coordinator');
    expect(COORDINATOR_ROLE_PROFILE.label).toBe('Coordinator');
    expect(COORDINATOR_ROLE_PROFILE.canWriteWorkspace).toBe(false);
    expect(COORDINATOR_ROLE_PROFILE.canDispatchTasks).toBe(true);
    expect(COORDINATOR_ROLE_PROFILE.canAskOwner).toBe(true);
    expect(COORDINATOR_ROLE_PROFILE.canMutateDurableState).toBe(true);
    expect(COORDINATOR_ROLE_PROFILE.allowedTrustTiers).toEqual([
      'read_only',
      'owner_interaction',
      'state_mutation',
    ]);
    expect(COORDINATOR_ROLE_PROFILE.maxTurns).toBeNull();
  });
});
