import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { DUNE_ROLE_PROFILES, DUNE_ROLES } from '@cairn/shared';
import { describe, expect, test } from 'vitest';
import {
  AGENT_ROLES,
  getRoleProfile,
  ROLE_PROFILES,
  resolveRuntimeToolPolicy,
} from '../src/engine/role-profile.js';

const REPO_ROOT = resolve(import.meta.dirname, '../../..');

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

    for (const restricted of ['helper', 'side_chat', 'oneshot'] as const) {
      const policy = resolveRuntimeToolPolicy('claude', getRoleProfile(restricted));
      expect(policy.permissions).toBe(DUNE_ROLE_PROFILES[restricted]);
      expect(policy.permissions.canWriteWorkspace).toBe(false);
      expect(policy.permissions.canDispatchTasks).toBe(false);
      expect(policy.permissions.canAskOwner).toBe(false);
      expect(policy.permissions.canMutateDurableState).toBe(false);
    }
  });

  test('runtime role entry points route through getRoleProfile and resolveRuntimeToolPolicy', () => {
    const helperRuntime = readFileSync(
      resolve(REPO_ROOT, 'apps/daemon/src/engine/oar/helper-crew/readonly-runtime.ts'),
      'utf8',
    );
    expect(helperRuntime).toContain("getRoleProfile('helper')");
    expect(helperRuntime).toContain('resolveRuntimeToolPolicy(');

    const adapterOpen = readFileSync(
      resolve(REPO_ROOT, 'packages/oar-runtime/src/engine/adapter-lifecycle-open.ts'),
      'utf8',
    );
    expect(adapterOpen).toContain("getRoleProfile('worker')");
    expect(adapterOpen).toContain('resolveRuntimeToolPolicy(');

    const daemonHostTools = readFileSync(
      resolve(REPO_ROOT, 'apps/daemon/src/engine/cli-worker-tools.ts'),
      'utf8',
    );
    expect(daemonHostTools).toContain('getRoleProfile(role)');
    expect(daemonHostTools).toContain("roleHasCapability(role, 'ask_owner')");
    expect(daemonHostTools).toContain("roleHasCapability(role, 'write_workspace')");
    expect(daemonHostTools).toContain("roleAllowsTrustTier(role, 'workspace_exec')");
    expect(daemonHostTools).toContain('roleProfile.supportsHostTools');
    expect(daemonHostTools).toContain('roleProfile.supportsSubagents');

    const serverHostToolsShared = readFileSync(
      resolve(REPO_ROOT, 'apps/server/src/routes/oar-streams/shared.ts'),
      'utf8',
    );
    expect(serverHostToolsShared).toContain("getRoleProfile('worker').supportsHostTools");

    const serverHostTools = readFileSync(
      resolve(REPO_ROOT, 'apps/server/src/routes/oar-streams/machine-host-tools.ts'),
      'utf8',
    );
    expect(serverHostTools).toContain("assertRoleCapability('worker', 'ask_owner')");
    expect(serverHostTools).toContain("assertRoleTrustTier('worker', 'workspace_exec')");
    expect(serverHostTools).toContain("assertRoleTrustTier('worker', 'read_only')");
    expect(serverHostTools).toContain("roleAllowsTrustTier('worker', 'workspace_exec')");

    const coordDispatch = readFileSync(
      resolve(REPO_ROOT, 'apps/server/src/services/coordinator/oar-coordinator-mcp-dispatch.ts'),
      'utf8',
    );
    expect(coordDispatch).toContain("assertRoleCapability(role, 'dispatch_tasks')");
    expect(coordDispatch).toContain("assertRoleCapability(role, 'mutate_durable_state')");
    expect(coordDispatch).toContain("assertRoleTrustTier(role, 'state_mutation')");

    const coordTaskControl = readFileSync(
      resolve(
        REPO_ROOT,
        'apps/server/src/services/coordinator/oar-coordinator-mcp-task-control.ts',
      ),
      'utf8',
    );
    expect(coordTaskControl).toContain("assertRoleCapability(role, 'mutate_durable_state')");
    expect(coordTaskControl).toContain("assertRoleTrustTier(role, 'state_mutation')");

    const coordQuery = readFileSync(
      resolve(REPO_ROOT, 'apps/server/src/services/coordinator/oar-coordinator-mcp-query.ts'),
      'utf8',
    );
    expect(coordQuery).toContain("assertRoleCapability(role, 'ask_owner')");
    expect(coordQuery).toContain("assertRoleTrustTier(role, 'owner_interaction')");

    const coordComm = readFileSync(
      resolve(REPO_ROOT, 'apps/server/src/services/coordinator/communication-tools.ts'),
      'utf8',
    );
    expect(coordComm).toContain('getRoleProfile(role)');
    expect(coordComm).toContain("roleHasCapability(role, 'ask_owner')");
    expect(coordComm).toContain("assertRoleCapability(role, 'ask_owner')");
    expect(coordComm).toContain("assertRoleTrustTier(role, 'owner_interaction')");

    const coordRuntime = readFileSync(
      resolve(REPO_ROOT, 'apps/server/src/services/coordinator/oar-coordinator-runtime.ts'),
      'utf8',
    );
    expect(coordRuntime).toContain('getRoleProfile(role)');
    expect(coordRuntime).toContain('roleProfile.supportsHostTools');
    expect(coordRuntime).toContain('roleProfile.permissions.canWriteWorkspace');

    const coordLifecycle = readFileSync(
      resolve(
        REPO_ROOT,
        'apps/server/src/services/coordinator/oar-coordinator-supervisor/session-lifecycle.ts',
      ),
      'utf8',
    );
    expect(coordLifecycle).toContain("getRoleProfile('coordinator').supportsHostTools");

    const coordScratch = readFileSync(
      resolve(
        REPO_ROOT,
        'apps/server/src/services/coordinator/oar-coordinator-supervisor/scratch-session.ts',
      ),
      'utf8',
    );
    expect(coordScratch).toContain("role: 'oneshot'");
  });
});
