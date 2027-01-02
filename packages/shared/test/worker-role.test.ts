import { describe, expect, it } from 'vitest';
import { WORKER_ROLE_PROFILE } from '../src/contracts/dune-roles.js';

describe('WORKER_ROLE_PROFILE (#8541, simplified after #9391)', () => {
  it('defines a frozen canonical worker profile without subworker depth plumbing', () => {
    expect(Object.isFrozen(WORKER_ROLE_PROFILE)).toBe(true);
    expect(WORKER_ROLE_PROFILE).toEqual({
      role: 'worker',
      label: 'Worker',
      canWriteWorkspace: true,
      canDispatchTasks: false,
      canAskOwner: true,
      canMutateDurableState: false,
      allowedTrustTiers: ['read_only', 'owner_interaction', 'workspace_exec'],
      maxTurns: null,
    });
  });
});
