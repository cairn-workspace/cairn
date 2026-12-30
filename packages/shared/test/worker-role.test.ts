import { describe, expect, it } from 'vitest';
import {
  CHILD_WORKER_ROLE_PROFILE,
  canWorkerSpawnSubworker,
  READONLY_CHILD_WORKER_ROLE_PROFILE,
  resolveWorkerRoleProfile,
  WORKER_MAX_SUBWORKER_DEPTH,
  WORKER_ROLE_PROFILE,
} from '../src/contracts/dune-roles.js';

describe('WORKER_ROLE_PROFILE and depth-limited child worker unification (#8541)', () => {
  it('defines frozen top-level, child, and read-only child worker profiles with maxDepth=1', () => {
    expect(WORKER_MAX_SUBWORKER_DEPTH).toBe(1);
    expect(Object.isFrozen(WORKER_ROLE_PROFILE)).toBe(true);
    expect(Object.isFrozen(CHILD_WORKER_ROLE_PROFILE)).toBe(true);
    expect(Object.isFrozen(READONLY_CHILD_WORKER_ROLE_PROFILE)).toBe(true);
    expect(WORKER_ROLE_PROFILE.canSpawnSubworker).toBe(true);
    expect(WORKER_ROLE_PROFILE.maxSubworkerDepth).toBe(1);
    expect(CHILD_WORKER_ROLE_PROFILE.role).toBe('worker');
    expect(CHILD_WORKER_ROLE_PROFILE.canSpawnSubworker).toBe(false);
    expect(CHILD_WORKER_ROLE_PROFILE.canAskOwner).toBe(false);
    expect(CHILD_WORKER_ROLE_PROFILE.canWriteWorkspace).toBe(true);
    expect(READONLY_CHILD_WORKER_ROLE_PROFILE.canSpawnSubworker).toBe(false);
    expect(READONLY_CHILD_WORKER_ROLE_PROFILE.canWriteWorkspace).toBe(false);
    expect(READONLY_CHILD_WORKER_ROLE_PROFILE.allowedTrustTiers).toEqual(['read_only']);
    expect(READONLY_CHILD_WORKER_ROLE_PROFILE.maxTurns).toBe(8);
  });

  it('enforces maxSubworkerDepth=1 via canWorkerSpawnSubworker and resolveWorkerRoleProfile', () => {
    expect(canWorkerSpawnSubworker(0)).toBe(true);
    expect(canWorkerSpawnSubworker(1)).toBe(false);
    expect(canWorkerSpawnSubworker(2)).toBe(false);
    expect(resolveWorkerRoleProfile({ depth: 0 })).toBe(WORKER_ROLE_PROFILE);
    expect(resolveWorkerRoleProfile({ depth: 1 })).toBe(CHILD_WORKER_ROLE_PROFILE);
    expect(resolveWorkerRoleProfile({ depth: 1, readOnly: true })).toBe(
      READONLY_CHILD_WORKER_ROLE_PROFILE,
    );
  });
});
