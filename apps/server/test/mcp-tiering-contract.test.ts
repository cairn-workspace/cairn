import {
  assertToolsMatchMcpTier,
  BROWSER_MCP_TOOL_NAMES,
  DESKTOP_CUA_TOOL_NAMES,
  isExternalConnectorToolName,
  MCP_TIER_POLICIES,
} from '@cairn/shared';
import { afterEach, describe, expect, test } from 'vitest';
import { oarWorkerDispatchOf } from '../src/routes/oar-streams.js';
import { buildCoordinatorMcpTools } from '../src/services/coordinator/oar-coordinator-mcp.js';
import { insertConnector } from './fake-mcp-connector.js';
import { bootServer, insertMachine } from './helpers.js';

describe('asymmetric MCP tiering contract (Coordinator)', () => {
  const disposables: Array<() => void> = [];

  afterEach(() => {
    for (const fn of disposables.splice(0).reverse()) fn();
  });

  test('Coordinator mounts only orchestration, memory, watch, and owner-interaction MCP tools', () => {
    const s = bootServer({ authToken: null });
    disposables.push(() => s.dispose());

    insertMachine(s, {
      name: 'macmini-runner',
      capabilities: {
        mcpServers: [],
        skills: [],
        machineTools: [
          ...BROWSER_MCP_TOOL_NAMES.map((name) => ({
            name,
            ready: true,
            description: `Browser tool ${name}`,
            inputSchema: { type: 'object', properties: {} },
          })),
          ...DESKTOP_CUA_TOOL_NAMES.slice(0, 5).map((name) => ({
            name,
            ready: true,
            description: `Desktop CUA tool ${name}`,
            inputSchema: { type: 'object', properties: {} },
          })),
        ],
      },
    });

    insertConnector(s, {
      slug: 'github',
      toolsJson: [
        {
          name: 'get_issue',
          description: 'Read issue',
          inputSchema: { type: 'object', properties: {} },
          annotations: { readOnlyHint: true },
        },
        {
          name: 'push_files',
          description: 'Write files',
          inputSchema: { type: 'object', properties: {} },
          annotations: { readOnlyHint: false },
        },
      ],
    });

    insertConnector(s, {
      slug: 'slack',
      toolsJson: [
        {
          name: 'list_channels',
          description: 'List channels',
          inputSchema: { type: 'object', properties: {} },
          annotations: { readOnlyHint: true },
        },
      ],
    });

    const tools = buildCoordinatorMcpTools({
      db: s.db,
      teamId: s.team.id,
      user: s.user,
      hub: s.hub,
      convHub: s.convHub,
      machineHub: s.machineHub,
      secretBox: s.secretBox,
      store: oarWorkerDispatchOf(s.ctx).store,
      sessionId: 'coord-tiering-test',
      threadId: 'chief-tiering-test',
      dataDir: s.dataDir,
      attachmentsDir: s.dataDir,
    });

    const names = tools.map((tool) => tool.name);
    expect(MCP_TIER_POLICIES.coordinator.allowExternalConnectors).toBe(false);
    expect(MCP_TIER_POLICIES.coordinator.allowBrowserMcp).toBe(false);
    expect(MCP_TIER_POLICIES.coordinator.allowDesktopCua).toBe(false);

    expect(() => assertToolsMatchMcpTier('coordinator', names)).not.toThrow();
    expect(names.some((name) => isExternalConnectorToolName(name))).toBe(false);
    for (const browserTool of BROWSER_MCP_TOOL_NAMES) {
      expect(names).not.toContain(browserTool);
    }
    for (const cuaTool of DESKTOP_CUA_TOOL_NAMES) {
      expect(names).not.toContain(cuaTool);
    }

    expect(names).toContain('dispatch_task');
    expect(names).toContain('memory_search');
    expect(names).toContain('ask_user');
    expect(names).toContain('automations');
  });
});
