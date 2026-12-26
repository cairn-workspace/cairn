import { afterEach, describe, expect, test } from 'vitest';
import { oarWorkerDispatchOf } from '../src/routes/oar-streams.js';
import {
  buildCoordinatorMcpTools,
  COORDINATOR_ALWAYS_LOAD_TOOL_NAMES,
  COORDINATOR_CORE_TOOL_NAMES,
  coordinatorToolNames,
} from '../src/services/coordinator/oar-coordinator-mcp.js';
import type { ConnectorBrokerDeps } from '../src/services/integrations/connector-broker.js';
import { newMcpOAuthState } from '../src/services/integrations/mcp-servers.js';
import { fakeMcp, insertConnector } from './fake-mcp-connector.js';
import { bootServer, insertMachine } from './helpers.js';

describe('Coordinator MCP strict read-only + orchestration tool surface', () => {
  const disposables: Array<() => void> = [];
  afterEach(() => {
    for (const dispose of disposables.splice(0)) dispose();
  });

  test('excludes attach_file, create_skill, machine_* tools, and non-readOnly external connectors', () => {
    const mcp = fakeMcp();
    const s = bootServer({
      mcpFetch: mcp.fetch,
      mcpDnsLookupFn: async () => [{ address: '93.184.216.34', family: 4 }],
    });
    disposables.push(() => s.dispose());

    insertMachine(s, {
      name: 'macmini-runner',
      capabilities: {
        mcpServers: [],
        skills: [],
        machineTools: [
          {
            name: 'browser_navigate',
            ready: true,
            description: 'Open browser URL',
            inputSchema: { type: 'object', properties: { url: { type: 'string' } } },
          },
          {
            name: 'run_script',
            ready: true,
            description: 'Run script on host',
            inputSchema: { type: 'object', properties: { script: { type: 'string' } } },
          },
        ],
      },
    });

    insertConnector(s, {
      slug: 'github',
      toolsJson: [
        {
          name: 'get_issue',
          description: 'Read issue',
          inputSchema: { type: 'object', properties: { issue_number: { type: 'number' } } },
          annotations: { readOnlyHint: true },
        },
        {
          name: 'list_pull_requests',
          description: 'List PRs',
          inputSchema: { type: 'object', properties: {} },
          annotations: { readOnlyHint: true },
        },
        {
          name: 'push_files',
          description: 'Push files',
          inputSchema: { type: 'object', properties: {} },
          annotations: { readOnlyHint: false },
        },
        {
          name: 'create_or_update_file',
          description: 'Mutate file',
          inputSchema: { type: 'object', properties: {} },
        },
        {
          name: 'merge_pull_request',
          description: 'Merge PR',
          inputSchema: { type: 'object', properties: {} },
          annotations: { destructiveHint: false },
        },
      ],
    });

    const connectorBrokerDeps: ConnectorBrokerDeps = {
      db: s.db,
      mcp: {
        db: s.db,
        box: s.secretBox,
        fetch: mcp.fetch,
        oauthFetch: mcp.fetch,
        oauthState: newMcpOAuthState(),
        dnsLookupFn: async () => [{ address: '93.184.216.34', family: 4 }],
      },
      reposDir: s.reposDir,
      hub: s.hub,
      convHub: s.convHub,
      user: s.user,
    };

    const tools = buildCoordinatorMcpTools({
      db: s.db,
      teamId: s.team.id,
      user: s.user,
      hub: s.hub,
      convHub: s.convHub,
      machineHub: s.machineHub,
      secretBox: s.secretBox,
      store: oarWorkerDispatchOf(s.ctx).store,
      sessionId: 'coord-readonly-test',
      threadId: 'chief-readonly-test',
      dataDir: s.dataDir,
      attachmentsDir: s.dataDir,
      connectorBroker: {
        deps: connectorBrokerDeps,
        mcpGrant: ['github'],
      },
    });

    const names = tools.map((tool) => tool.name);
    expect(names).not.toContain('attach_file');
    expect(names).not.toContain('create_skill');
    expect(names.some((name) => name.startsWith('machine_'))).toBe(false);

    expect(names).toContain('connector_github__get_issue');
    expect(names).toContain('connector_github__list_pull_requests');
    expect(names).not.toContain('connector_github__push_files');
    expect(names).not.toContain('connector_github__create_or_update_file');
    expect(names).not.toContain('connector_github__merge_pull_request');

    for (const connectorName of [
      'connector_github__get_issue',
      'connector_github__list_pull_requests',
    ]) {
      expect(tools.find((t) => t.name === connectorName)?.alwaysLoad).toBe(false);
    }

    expect([...COORDINATOR_CORE_TOOL_NAMES].sort()).toEqual([
      'archive_tasks',
      'ask_user',
      'automations',
      'create_project',
      'dispatch_task',
      'get_runtime_info',
      'inspect_task',
      'list_machines',
      'list_models',
      'list_tasks',
      'memory_search',
      'memory_write',
      'read_attachment',
      'request_project_code',
      'request_secret',
      'send_later',
      'ship_task',
      'steer_task',
      'stop_task',
      'subscribe_pr',
      'unarchive_tasks',
      'unwatch_url',
      'update_project',
      'watch_url',
    ]);
    expect([...COORDINATOR_ALWAYS_LOAD_TOOL_NAMES].sort()).toEqual([
      'ask_user',
      'automations',
      'create_project',
      'dispatch_task',
      'find_thread',
      'get_runtime_info',
      'inspect_task',
      'list_tasks',
      'memory_search',
      'memory_write',
      'read_attachment',
      'read_thread',
      'request_project_code',
      'request_secret',
      'search_history',
      'ship_task',
      'steer_task',
      'stop_task',
    ]);
    expect(coordinatorToolNames(s.db, s.team.id)).toEqual([...COORDINATOR_CORE_TOOL_NAMES]);
  });
});
