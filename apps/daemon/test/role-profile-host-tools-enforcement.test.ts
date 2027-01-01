import { DUNE_ROLES } from '@cairn/shared';
import { describe, expect, test } from 'vitest';
import { createOarHostTools } from '../src/engine/cli-worker-tools.js';
import type { HelperCrewManager } from '../src/engine/oar/helper-crew.js';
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

const FAKE_HELPER_CREW: Pick<HelperCrewManager, 'listHelpers' | 'closeAll'> = {
  listHelpers: () => [],
  closeAll: async () => {},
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
            helperCrew: FAKE_HELPER_CREW as HelperCrewManager,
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
    expect(byRole.worker).toContain('call_helper');

    expect(byRole.coordinator).toContain('ask_user');
    expect(byRole.coordinator).toContain('request_approval');
    expect(byRole.coordinator).not.toContain('attach_file');
    expect(byRole.coordinator).not.toContain('connector_github__get_issue');
    expect(byRole.coordinator).not.toContain('browser_navigate');
    expect(byRole.coordinator).not.toContain('get_secret');
    expect(byRole.coordinator).not.toContain('call_helper');

    for (const restricted of ['side_chat'] as const) {
      expect(byRole[restricted]).toContain('web_search');
      expect(byRole[restricted]).not.toContain('ask_user');
      expect(byRole[restricted]).not.toContain('request_approval');
      expect(byRole[restricted]).not.toContain('attach_file');
      expect(byRole[restricted]).not.toContain('connector_github__get_issue');
      expect(byRole[restricted]).not.toContain('browser_navigate');
      expect(byRole[restricted]).not.toContain('get_secret');
      expect(byRole[restricted]).not.toContain('call_helper');
    }

    expect(byRole.oneshot).toEqual([]);

    const readOnlyChildTools = createOarHostTools(
      FAKE_CONFIG,
      FAKE_PATHS,
      FAKE_WORKER,
      FAKE_MACHINE_TOOLS as MachineToolService,
      {
        role: 'worker',
        depth: 1,
        readOnly: true,
        connectorTools: FAKE_CONNECTORS,
        helperCrew: FAKE_HELPER_CREW as HelperCrewManager,
      },
    ).map((t) => t.name);
    expect(readOnlyChildTools).toContain('web_search');
    expect(readOnlyChildTools).not.toContain('get_secret');
    expect(readOnlyChildTools).not.toContain('attach_file');
    expect(readOnlyChildTools).not.toContain('offer_app');
    expect(readOnlyChildTools).not.toContain('ask_user');
    expect(readOnlyChildTools).not.toContain('request_approval');
    expect(readOnlyChildTools).not.toContain('connector_github__get_issue');
    expect(readOnlyChildTools).not.toContain('browser_navigate');
    expect(readOnlyChildTools).not.toContain('call_helper');

    const writableChildTools = createOarHostTools(
      FAKE_CONFIG,
      FAKE_PATHS,
      FAKE_WORKER,
      FAKE_MACHINE_TOOLS as MachineToolService,
      {
        role: 'worker',
        depth: 1,
        readOnly: false,
        connectorTools: FAKE_CONNECTORS,
        helperCrew: FAKE_HELPER_CREW as HelperCrewManager,
      },
    ).map((t) => t.name);
    expect(writableChildTools).toContain('get_secret');
    expect(writableChildTools).toContain('attach_file');
    expect(writableChildTools).not.toContain('ask_user');
    expect(writableChildTools).not.toContain('call_helper');
  });
});
