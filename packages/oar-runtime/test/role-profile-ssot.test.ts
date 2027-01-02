import { DUNE_ROLE_PROFILES, DUNE_ROLES } from '@cairn/shared';
import { describe, expect, test } from 'vitest';
import {
  AGENT_ROLES,
  getRoleProfile,
  ROLE_PROFILES,
  resolveRuntimeToolPolicy,
} from '../src/engine/role-profile.js';

describe('RoleProfile single source of truth (#8542)', () => {
  test('AGENT_ROLES and ROLE_PROFILES bind directly to shared DUNE_ROLES and DUNE_ROLE_PROFILES', () => {
    expect(AGENT_ROLES).toBe(DUNE_ROLES);
    for (const role of DUNE_ROLES) {
      const runtimeProfile = getRoleProfile(role);
      expect(runtimeProfile).toBe(ROLE_PROFILES[role]);
      expect(runtimeProfile.permissions).toBe(DUNE_ROLE_PROFILES[role]);
    }
  });

  test('resolveRuntimeToolPolicy surfaces enforced RoleProfile permissions for coordinator and worker', () => {
    const coord = resolveRuntimeToolPolicy('claude', getRoleProfile('coordinator'));
    expect(coord.permissions).toBe(DUNE_ROLE_PROFILES.coordinator);
    expect(coord.permissions.canWriteWorkspace).toBe(false);
    expect(coord.permissions.canDispatchTasks).toBe(true);
    expect(coord.permissions.canAskOwner).toBe(true);
    expect(coord.permissions.canMutateDurableState).toBe(true);

    const worker = resolveRuntimeToolPolicy('claude', getRoleProfile('worker'));
    expect(worker.permissions).toBe(DUNE_ROLE_PROFILES.worker);
    expect(worker.permissions.canWriteWorkspace).toBe(true);
    expect(worker.permissions.canDispatchTasks).toBe(false);
    expect(worker.permissions.canAskOwner).toBe(true);
    expect(worker.permissions.canMutateDurableState).toBe(false);

    for (const restricted of ['side_chat', 'oneshot'] as const) {
      const policy = resolveRuntimeToolPolicy('claude', getRoleProfile(restricted));
      expect(policy.permissions).toBe(DUNE_ROLE_PROFILES[restricted]);
      expect(policy.permissions.canWriteWorkspace).toBe(false);
      expect(policy.permissions.canDispatchTasks).toBe(false);
      expect(policy.permissions.canAskOwner).toBe(false);
      expect(policy.permissions.canMutateDurableState).toBe(false);
    }
  });
});
