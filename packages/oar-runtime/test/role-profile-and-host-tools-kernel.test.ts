import { describe, expect, test } from 'vitest';
import {
  AGENT_ROLES,
  foldsStreamTokenUsageForRole,
  getRoleProfile,
  isNonSubagentWorkspaceRole,
  ROLE_PROFILES,
  resolveRuntimeToolPolicy,
  streamViewKindForRole,
} from '../src/engine/role-profile.js';
import { createHostToolsKernel } from '../src/mcp/host-tools-kernel.js';

describe('issue #8184: unified RoleProfile and HostToolsKernel', () => {
  test('declares all 4 canonical roles with uniform token usage tracking and runtime tool policy', () => {
    expect([...AGENT_ROLES]).toEqual(['coordinator', 'worker', 'side_chat', 'oneshot']);
    for (const role of AGENT_ROLES) {
      const profile = getRoleProfile(role);
      expect(profile).toBe(ROLE_PROFILES[role]);
      expect(profile.tracksTokenUsage).toBe(true);
      expect(profile.streamsToStore).toBe(true);
    }

    const coordPolicy = resolveRuntimeToolPolicy('claude', getRoleProfile('coordinator'), [
      'custom_blocked',
    ]);
    expect(coordPolicy.disallowedTools).toContain('custom_blocked');
    expect(coordPolicy.disallowedTools).toContain('CronCreate');

    expect(coordPolicy.allowRefusedDisallowedTools).toBe(false);

    const readOnlyWorkerPolicy = resolveRuntimeToolPolicy(
      'claude',
      getRoleProfile('worker', { readOnly: true }),
    );
    expect(readOnlyWorkerPolicy.disallowedTools).toContain('CronCreate');
    expect(readOnlyWorkerPolicy.role).toBe('worker');
    expect(readOnlyWorkerPolicy.readOnly).toBe(true);
    expect(readOnlyWorkerPolicy.allowRefusedDisallowedTools).toBe(true);

    const idempotentWorkerPolicy = resolveRuntimeToolPolicy(
      'claude',
      getRoleProfile('worker', { readOnly: true }),
      readOnlyWorkerPolicy.sessionDisallowedTools,
    );
    expect(idempotentWorkerPolicy.allowRefusedDisallowedTools).toBe(true);

    const sideChatPolicy = resolveRuntimeToolPolicy('claude', getRoleProfile('side_chat'));
    expect(sideChatPolicy.readOnly).toBe(true);
    expect(sideChatPolicy.disallowedTools).toContain('Write');
    expect(sideChatPolicy.disallowedTools).toContain('CronCreate');
    expect(sideChatPolicy.allowRefusedDisallowedTools).toBe(true);

    const agyReadOnly = resolveRuntimeToolPolicy(
      'antigravity',
      getRoleProfile('worker'),
      undefined,
      true,
      { readOnly: true },
    );
    expect(agyReadOnly.readOnly).toBe(true);
    expect(agyReadOnly.sessionDisallowedTools).toBeUndefined();
    expect(agyReadOnly.disallowedTools).toEqual([]);
    expect(agyReadOnly.preDroppedReason).toBeDefined();
    expect(agyReadOnly.allowRefusedDisallowedTools).toBe(true);

    expect(foldsStreamTokenUsageForRole('coordinator')).toBe(false);
    expect(foldsStreamTokenUsageForRole('worker')).toBe(true);
    expect(foldsStreamTokenUsageForRole('helper')).toBe(true);
    expect(foldsStreamTokenUsageForRole('side_chat')).toBe(true);
    expect(foldsStreamTokenUsageForRole('oneshot')).toBe(true);
    expect(streamViewKindForRole('coordinator')).toBe('coordinator');
    expect(streamViewKindForRole('worker')).toBe('worker');
    expect(streamViewKindForRole('helper')).toBe('worker');
    expect(isNonSubagentWorkspaceRole('helper')).toBe(true);
    expect(isNonSubagentWorkspaceRole('worker')).toBe(false);
    expect(isNonSubagentWorkspaceRole('coordinator')).toBe(false);
  });

  test('HostToolsKernel provides uniform tools, resources, allowlist filtering, and resetOpenReadiness across Unix and HTTP', async () => {
    let calls = 0;
    const kernel = createHostToolsKernel({
      roleProfile: getRoleProfile('worker'),
      tools: [
        {
          name: 'read_context',
          description: 'Read context',
          inputSchema: { type: 'object', properties: {} },
          handler: async () => {
            calls += 1;
            return { content: [{ type: 'text', text: 'ok' }] };
          },
        },
        {
          name: 'disallowed_admin',
          description: 'Admin only',
          inputSchema: { type: 'object', properties: {} },
          handler: async () => ({ content: [{ type: 'text', text: 'never' }] }),
        },
      ],
      toolAllowlist: ['read_context'],
      resources: [
        {
          uri: 'cairn://skills/index',
          name: 'Skills Index',
          mimeType: 'text/markdown',
          read: async () => '# Skills',
        },
      ],
    });

    expect(kernel.isOpenReady()).toBe(false);

    const listUnix = await kernel.handleRequest({
      transport: 'unix',
      id: 1,
      method: 'tools/list',
    });
    const listHttp = await kernel.handleRequest({
      transport: 'http',
      id: 2,
      method: 'tools/list',
    });
    expect(kernel.isOpenReady()).toBe(true);
    expect(
      (listUnix.result as { tools: Array<{ name: string }> }).tools.map((t) => t.name),
    ).toEqual(['read_context']);
    expect(
      (listHttp.result as { tools: Array<{ name: string }> }).tools.map((t) => t.name),
    ).toEqual(['read_context']);

    const resListHttp = await kernel.handleRequest({
      transport: 'http',
      id: 3,
      method: 'resources/list',
    });
    expect(
      (resListHttp.result as { resources: Array<{ uri: string }> }).resources.map((r) => r.uri),
    ).toEqual(['cairn://skills/index']);

    const resReadHttp = await kernel.handleRequest({
      transport: 'http',
      id: 4,
      method: 'resources/read',
      params: { uri: 'cairn://skills/index' },
    });
    expect((resReadHttp.result as { contents: Array<{ text: string }> }).contents[0]?.text).toBe(
      '# Skills',
    );

    const denied = await kernel.handleRequest({
      transport: 'http',
      id: 5,
      method: 'tools/call',
      params: { name: 'disallowed_admin', arguments: {} },
    });
    expect(denied.error?.code).toBe(-32601);

    const okCall = await kernel.handleRequest({
      transport: 'unix',
      id: 6,
      method: 'tools/call',
      params: { name: 'read_context', arguments: {} },
    });
    expect(okCall.error).toBeUndefined();
    expect(calls).toBe(1);

    kernel.resetOpenReadiness();
    expect(kernel.isOpenReady()).toBe(false);
  });
});

describe('RoleProfile capability predicates (#8184)', () => {
  test('derives subagent support, workspace task ownership, and trace owner kind from RoleProfile', async () => {
    const { AGENT_ROLES, isWorkspaceTaskRole, supportsSubagentsForRole, traceOwnerKindForRole } =
      await import('../src/engine/role-profile.js');
    for (const role of AGENT_ROLES) {
      const isWorker = role === 'worker';
      expect(supportsSubagentsForRole(role)).toBe(isWorker);
      expect(isWorkspaceTaskRole(role)).toBe(isWorker);
      expect(traceOwnerKindForRole(role)).toBe(isWorker ? 'task' : 'coordinator');
    }
  });
});
