import { DUNE_ROLES } from '@cairn/shared';
import { describe, expect, test } from 'vitest';
import { createOarHostTools } from '../src/engine/cli-worker-tools.js';
import type { DaemonConfig } from '../src/machine/config.js';
import { statePaths } from '../src/machine/state.js';
import type { MachineToolService } from '../src/machine/tools/service.js';

const FAKE_CONFIG: DaemonConfig = {
  serverUrl: 'http://127.0.0.1:4100',
  name: 'role-test-machine',
  home: '/tmp/cairn-role-test',
  workspacesDir: '/tmp/cairn-role-test/workspaces',
  foreground: true,
  skillsDir: '/tmp/cairn-role-test/skills',
  hookTimeoutMs: 5_000,
};

const FAKE_PATHS = statePaths('/tmp/cairn-role-test');

const FAKE_WORKER = {
  cwd: '/tmp/cairn-role-test/wt',
  sessionId: 'sess-role-test',
  runEpoch: () => 1,
  isClosed: () => false,
  onSessionClosed: () => {},
};

const FAKE_MACHINE_TOOLS: Pick<MachineToolService, 'hostTools'> = {
  hostTools: () => [
    {
      name: 'browser_navigate',
      description: 'Navigate browser',
      inputSchema: { type: 'object', properties: {} },
      invoke: async () => 'ok',
    },
  ],
};

const FAKE_CONNECTORS = [
  {
    name: 'connector_github__get_issue',
    description: 'Get GitHub issue',
    inputSchema: { type: 'object', properties: {} },
  },
];

describe('RoleProfile host-tools enforcement (#8542)', () => {
  test('enforces RoleProfile capabilities, trust tiers, subagent support, and host-tools support across all roles', () => {
    const byRole = Object.fromEntries(
      DUNE_ROLES.map((role) => [
        role,
        createOarHostTools(
          FAKE_CONFIG,
          FAKE_PATHS,
          FAKE_WORKER,
          FAKE_MACHINE_TOOLS as MachineToolService,
          {
            role,
            connectorTools: FAKE_CONNECTORS,
          },
        ).map((t) => t.name),
      ]),
    );

    expect(byRole.worker).toContain('ask_user');
    expect(byRole.worker).toContain('request_approval');
    expect(byRole.worker).toContain('attach_file');
    expect(byRole.worker).toContain('connector_github__get_issue');
    expect(byRole.worker).toContain('browser_navigate');
    expect(byRole.worker).toContain('get_secret');
    expect(byRole.worker?.filter((name) => name.includes('helper'))).toEqual([]);

    expect(byRole.coordinator).toContain('ask_user');
    expect(byRole.coordinator).toContain('request_approval');
    expect(byRole.coordinator).not.toContain('attach_file');
    expect(byRole.coordinator).not.toContain('connector_github__get_issue');
    expect(byRole.coordinator).not.toContain('browser_navigate');
    expect(byRole.coordinator).not.toContain('get_secret');

    for (const restricted of ['side_chat'] as const) {
      expect(byRole[restricted]).toContain('web_search');
      expect(byRole[restricted]).not.toContain('ask_user');
      expect(byRole[restricted]).not.toContain('request_approval');
      expect(byRole[restricted]).not.toContain('attach_file');
      expect(byRole[restricted]).not.toContain('connector_github__get_issue');
      expect(byRole[restricted]).not.toContain('browser_navigate');
      expect(byRole[restricted]).not.toContain('get_secret');
    }

    expect(byRole.oneshot).toEqual([]);

    const readOnlyWorkerTools = createOarHostTools(
      FAKE_CONFIG,
      FAKE_PATHS,
      FAKE_WORKER,
      FAKE_MACHINE_TOOLS as MachineToolService,
      {
        role: 'worker',
        readOnly: true,
        connectorTools: FAKE_CONNECTORS,
      },
    ).map((t) => t.name);
    expect(readOnlyWorkerTools).toContain('web_search');
    expect(readOnlyWorkerTools).not.toContain('get_secret');
    expect(readOnlyWorkerTools).not.toContain('attach_file');
    expect(readOnlyWorkerTools).not.toContain('offer_app');
    expect(readOnlyWorkerTools).not.toContain('ask_user');
    expect(readOnlyWorkerTools).not.toContain('request_approval');
    expect(readOnlyWorkerTools).not.toContain('connector_github__get_issue');
    expect(readOnlyWorkerTools).not.toContain('browser_navigate');
  });
});
