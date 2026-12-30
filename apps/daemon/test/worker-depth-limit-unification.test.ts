import { existsSync } from 'node:fs';
import { resolve } from 'node:path';
import {
  AGENT_ROLES,
  getRoleProfile,
  isNonSubagentWorkspaceRole,
  isWorkspaceTaskRole,
  resolveRuntimeToolPolicy,
  supportsSubagentsForRole,
} from '@cairn/oar-runtime';
import { DUNE_ROLE_PROFILES, DUNE_ROLES } from '@cairn/shared';
import { describe, expect, it } from 'vitest';
import { createOarHostTools } from '../src/engine/cli-worker-tools.js';
import { buildHelperSpawnOptions } from '../src/engine/oar/helper-crew/readonly-runtime.js';
import { HelperCrewManager } from '../src/engine/oar/helper-crew.js';
import type { DaemonConfig } from '../src/machine/config.js';
import { statePaths } from '../src/machine/state.js';

const REPO_ROOT = resolve(import.meta.dirname, '../../..');

describe('Worker depth-limited unification & Helper role retirement (#8541)', () => {
  it('retires packages/shared/src/roles/helper.ts and removes helper from DUNE_ROLES / AGENT_ROLES', () => {
    expect(existsSync(resolve(REPO_ROOT, 'packages/shared/src/roles/helper.ts'))).toBe(false);
    expect([...DUNE_ROLES]).toEqual(['coordinator', 'worker', 'side_chat', 'oneshot']);
    expect([...AGENT_ROLES]).toEqual(['coordinator', 'worker', 'side_chat', 'oneshot']);
    expect('helper' in DUNE_ROLE_PROFILES).toBe(false);
  });

  it('enforces maxDepth = 1 on Worker role profiles (depth 0 can spawn, depth >= 1 cannot)', () => {
    const topLevel = getRoleProfile('worker');
    expect(topLevel.role).toBe('worker');
    expect(topLevel.canSpawnSubworker).toBe(true);
    expect(topLevel.supportsSubagents).toBe(true);
    expect(topLevel.permissions.canWriteWorkspace).toBe(true);
    expect(topLevel.permissions.canAskOwner).toBe(true);

    const childWorker = getRoleProfile('worker', { depth: 1 });
    expect(childWorker.role).toBe('worker');
    expect(childWorker.canSpawnSubworker).toBe(false);
    expect(childWorker.supportsSubagents).toBe(false);
    expect(childWorker.permissions.canAskOwner).toBe(false);
    expect(childWorker.permissions.canWriteWorkspace).toBe(true);

    const readOnlyChild = getRoleProfile('worker', { depth: 1, readOnly: true });
    expect(readOnlyChild.role).toBe('worker');
    expect(readOnlyChild.canSpawnSubworker).toBe(false);
    expect(readOnlyChild.permissions.canWriteWorkspace).toBe(false);
    expect(readOnlyChild.permissions.allowedTrustTiers).toEqual(['read_only']);
    expect(readOnlyChild.permissions.maxTurns).toBe(8);

    expect(supportsSubagentsForRole('worker', 0)).toBe(true);
    expect(supportsSubagentsForRole('worker', 1)).toBe(false);
    expect(isWorkspaceTaskRole('worker', 0)).toBe(true);
    expect(isWorkspaceTaskRole('worker', 1)).toBe(false);
    expect(isNonSubagentWorkspaceRole('worker', 1)).toBe(true);
  });

  it('strips subworker delegation tools and ask_user from depth-1 child Worker host tools', () => {
    const crew = new HelperCrewManager({
      parentSessionId: 'sess-parent-1',
      parentCwd: '/tmp',
      depth: 0,
      maxDepth: 1,
    });
    const config: DaemonConfig = {
      serverUrl: 'http://127.0.0.1:1',
      name: 'test-dev',
      home: '/tmp/cairn-worker-depth-test',
      workspacesDir: '/tmp/cairn-worker-depth-test/workspaces',
      foreground: true,
      skillsDir: '/tmp/cairn-worker-depth-test/skills',
      hookTimeoutMs: 5_000,
    };
    const paths = statePaths('/tmp/cairn-worker-depth-test');
    const fakeWorker = {
      cwd: '/tmp',
      sessionId: 'sess-1',
      runEpoch: () => 1,
      isClosed: () => false,
      onSessionClosed: () => {},
    };
    const topTools = createOarHostTools(config, paths, fakeWorker, undefined, {
      role: 'worker',
      helperCrew: crew,
    });
    expect(topTools.some((t) => t.name === 'call_helper')).toBe(true);
    expect(topTools.some((t) => t.name === 'ask_user')).toBe(true);

    const childTools = createOarHostTools(config, paths, fakeWorker, undefined, {
      role: 'worker',
      depth: 1,
      helperCrew: crew,
    });
    expect(childTools.some((t) => t.name === 'call_helper')).toBe(false);
    expect(childTools.some((t) => t.name === 'list_helpers')).toBe(false);
    expect(childTools.some((t) => t.name === 'ask_user')).toBe(false);
  });

  it('blocks recursive fan-out at depth >= 1 even when caller passes maxDepth > 1', async () => {
    const childCrew = new HelperCrewManager({
      parentSessionId: 'sess-child-1',
      parentCwd: '/tmp',
      depth: 1,
      maxDepth: 5,
    });
    expect(childCrew.maxDepth).toBe(1);
    const refused = await childCrew.callHelper({
      runtime: 'claude',
      task: 'attempt recursive grandchild spawn',
    });
    expect(refused).toMatchObject({
      ok: false,
      refused: true,
      code: 'max_depth_exceeded',
    });

    const spawnOpts = buildHelperSpawnOptions({
      input: { runtime: 'claude', task: 'read-only review' },
      workspaceMode: 'shared',
      targetCwd: '/tmp',
      depth: 0,
      parentSessionId: 'sess-parent-1',
    });
    expect(spawnOpts.env?.CAIRN_HELPER_DEPTH).toBe('1');
    const policy = resolveRuntimeToolPolicy(
      'claude',
      getRoleProfile('worker', { depth: 1, readOnly: true }),
      undefined,
      true,
      { readOnly: true },
    );
    expect(policy.role).toBe('worker');
    expect(policy.readOnly).toBe(true);
  });
});
