import { describe, expect, it } from 'vitest';
import {
  AGENT_ROLES,
  foldsStreamTokenUsageForRole,
  getRoleProfile,
  isNonSubagentWorkspaceRole,
  isWorkspaceTaskRole,
  ROLE_PROFILES,
  resolveRuntimeToolPolicy,
  streamViewKindForRole,
  supportsSubagentsForRole,
  traceOwnerKindForRole,
  WORKER_MAX_SUBWORKER_DEPTH,
} from '../src/engine/role-profile.js';

describe('role-profile', () => {
  it('exposes frozen canonical base profiles for all agent roles', () => {
    expect(AGENT_ROLES).toEqual(['coordinator', 'worker', 'side_chat', 'oneshot']);
    expect(Object.isFrozen(ROLE_PROFILES)).toBe(true);
    for (const role of AGENT_ROLES) {
      expect(Object.isFrozen(ROLE_PROFILES[role])).toBe(true);
      expect(ROLE_PROFILES[role].role).toBe(role);
      expect(ROLE_PROFILES[role].tracksTokenUsage).toBe(true);
      expect(ROLE_PROFILES[role].streamsToStore).toBe(true);
    }

    expect(ROLE_PROFILES.coordinator.toolTier).toBe('control');
    expect(ROLE_PROFILES.coordinator.supportsHostTools).toBe(true);
    expect(ROLE_PROFILES.coordinator.canSpawnSubworker).toBe(false);

    expect(ROLE_PROFILES.worker.toolTier).toBe('workspace');
    expect(ROLE_PROFILES.worker.canSpawnSubworker).toBe(true);
    expect(ROLE_PROFILES.worker.maxDepth).toBe(WORKER_MAX_SUBWORKER_DEPTH);

    expect(ROLE_PROFILES.side_chat.toolTier).toBe('read_only');
    expect(ROLE_PROFILES.side_chat.supportsHostTools).toBe(true);

    expect(ROLE_PROFILES.oneshot.toolTier).toBe('none');
    expect(ROLE_PROFILES.oneshot.supportsHostTools).toBe(false);
  });

  it('returns base profiles unchanged for non-spawnable roles and depth-0 read-write workers', () => {
    expect(getRoleProfile('coordinator', { depth: 2, readOnly: true })).toBe(
      ROLE_PROFILES.coordinator,
    );
    expect(getRoleProfile('side_chat', { depth: 1 })).toBe(ROLE_PROFILES.side_chat);
    expect(getRoleProfile('oneshot', { readOnly: true })).toBe(ROLE_PROFILES.oneshot);
    expect(getRoleProfile('worker')).toBe(ROLE_PROFILES.worker);
    expect(getRoleProfile('worker', { depth: 0, readOnly: false })).toBe(ROLE_PROFILES.worker);
  });

  it('derives frozen depth-bounded and read-only worker profiles', () => {
    const subworker = getRoleProfile('worker', { depth: WORKER_MAX_SUBWORKER_DEPTH });
    expect(Object.isFrozen(subworker)).toBe(true);
    expect(subworker.depth).toBe(WORKER_MAX_SUBWORKER_DEPTH);
    expect(subworker.toolTier).toBe('workspace');
    expect(subworker.supportsSubagents).toBe(false);
    expect(subworker.canSpawnSubworker).toBe(false);
    expect(subworker.maxDepth).toBe(WORKER_MAX_SUBWORKER_DEPTH);

    const readOnlyWorker = getRoleProfile('worker', { readOnly: true });
    expect(Object.isFrozen(readOnlyWorker)).toBe(true);
    expect(readOnlyWorker.depth).toBe(0);
    expect(readOnlyWorker.toolTier).toBe('read_only');
    expect(readOnlyWorker.supportsSubagents).toBe(true);
    expect(readOnlyWorker.canSpawnSubworker).toBe(true);
  });

  it('resolves read-only tool policy with pre-drop on ACP and merged denylist on built-in runtimes', () => {
    const sideChat = getRoleProfile('side_chat');
    const acpReadOnly = resolveRuntimeToolPolicy('acp', sideChat, ['CustomTool'], true);
    expect(acpReadOnly.readOnly).toBe(true);
    expect(acpReadOnly.preDroppedReason).toBe('ACP adapter does not enforce tool denylists');
    expect(acpReadOnly.disallowedTools).toEqual([]);
    expect(acpReadOnly.sessionDisallowedTools).toBeUndefined();
    expect(acpReadOnly.allowRefusedDisallowedTools).toBe(true);

    const acpCustomRuntime = resolveRuntimeToolPolicy('acp', sideChat, ['CustomTool'], false);
    expect(acpCustomRuntime.readOnly).toBe(true);
    expect(acpCustomRuntime.preDroppedReason).toBeUndefined();
    expect(acpCustomRuntime.disallowedTools).toContain('CustomTool');
    expect(acpCustomRuntime.sessionDisallowedTools).toContain('CustomTool');
    expect(acpCustomRuntime.allowRefusedDisallowedTools).toBe(true);

    const workerReadOnlyOverride = resolveRuntimeToolPolicy(
      'claude',
      getRoleProfile('worker'),
      ['CustomTool'],
      true,
      { readOnly: true },
    );
    expect(workerReadOnlyOverride.readOnly).toBe(true);
    expect(workerReadOnlyOverride.preDroppedReason).toBeUndefined();
    expect(workerReadOnlyOverride.disallowedTools).toContain('CustomTool');
    expect(workerReadOnlyOverride.allowRefusedDisallowedTools).toBe(true);
  });

  it('resolves writable runtime tool policy and tracks explicit custom extra denylist flags', () => {
    const worker = getRoleProfile('worker');

    const defaultBuiltIn = resolveRuntimeToolPolicy('claude', worker, undefined, true);
    expect(defaultBuiltIn.readOnly).toBe(false);
    expect(defaultBuiltIn.preDroppedReason).toBeUndefined();
    expect(defaultBuiltIn.disallowedTools.length).toBeGreaterThan(0);
    expect(defaultBuiltIn.sessionDisallowedTools).toEqual(defaultBuiltIn.disallowedTools);
    expect(defaultBuiltIn.allowRefusedDisallowedTools).toBe(true);

    const withOwnedOnlyExtra = resolveRuntimeToolPolicy(
      'claude',
      worker,
      [defaultBuiltIn.disallowedTools[0] ?? ''],
      true,
    );
    expect(withOwnedOnlyExtra.allowRefusedDisallowedTools).toBe(true);

    const withCustomExtra = resolveRuntimeToolPolicy('claude', worker, ['CustomBlockedTool'], true);
    expect(withCustomExtra.disallowedTools).toContain('CustomBlockedTool');
    expect(withCustomExtra.allowRefusedDisallowedTools).toBe(false);

    const nonBuiltInNoExtras = resolveRuntimeToolPolicy('claude', worker, undefined, false);
    expect(nonBuiltInNoExtras.disallowedTools).toEqual([]);
    expect(nonBuiltInNoExtras.sessionDisallowedTools).toBeUndefined();
    expect(nonBuiltInNoExtras.allowRefusedDisallowedTools).toBe(false);
  });

  it('classifies token folding, stream view kind, workspace task role, and trace owner across session kinds', () => {
    expect(foldsStreamTokenUsageForRole('coordinator')).toBe(false);
    expect(foldsStreamTokenUsageForRole('worker')).toBe(true);
    expect(foldsStreamTokenUsageForRole('helper')).toBe(true);
    expect(foldsStreamTokenUsageForRole('side_chat')).toBe(true);
    expect(foldsStreamTokenUsageForRole('oneshot')).toBe(true);

    expect(streamViewKindForRole('coordinator')).toBe('coordinator');
    expect(streamViewKindForRole('worker')).toBe('worker');
    expect(streamViewKindForRole('helper')).toBe('worker');
    expect(streamViewKindForRole('side_chat')).toBe('worker');
    expect(streamViewKindForRole('oneshot')).toBe('worker');

    expect(supportsSubagentsForRole('worker', 0)).toBe(true);
    expect(supportsSubagentsForRole('worker', WORKER_MAX_SUBWORKER_DEPTH)).toBe(false);
    expect(supportsSubagentsForRole('helper', 0)).toBe(false);
    expect(supportsSubagentsForRole('coordinator')).toBe(false);
    expect(supportsSubagentsForRole('side_chat')).toBe(false);
    expect(supportsSubagentsForRole('oneshot')).toBe(false);

    expect(isWorkspaceTaskRole('worker', 0)).toBe(true);
    expect(isWorkspaceTaskRole('worker', WORKER_MAX_SUBWORKER_DEPTH)).toBe(false);
    expect(isWorkspaceTaskRole('helper')).toBe(false);
    expect(isWorkspaceTaskRole('coordinator')).toBe(false);

    expect(isNonSubagentWorkspaceRole('helper')).toBe(true);
    expect(isNonSubagentWorkspaceRole('worker', WORKER_MAX_SUBWORKER_DEPTH)).toBe(true);
    expect(isNonSubagentWorkspaceRole('worker', 0)).toBe(false);
    expect(isNonSubagentWorkspaceRole('coordinator')).toBe(false);
    expect(isNonSubagentWorkspaceRole('side_chat')).toBe(false);

    expect(traceOwnerKindForRole('worker', 0)).toBe('task');
    expect(traceOwnerKindForRole('worker', WORKER_MAX_SUBWORKER_DEPTH)).toBe('coordinator');
    expect(traceOwnerKindForRole('helper')).toBe('coordinator');
    expect(traceOwnerKindForRole('coordinator')).toBe('coordinator');
    expect(traceOwnerKindForRole('side_chat')).toBe('coordinator');
    expect(traceOwnerKindForRole('oneshot')).toBe('coordinator');
  });
});
