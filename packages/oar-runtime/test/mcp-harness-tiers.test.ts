import {
  CAIRN_COORDINATOR_MCP_SERVER_NAME,
  CAIRN_HELPER_MCP_SERVER_NAME,
  CAIRN_HELPER_RO_MCP_SERVER_NAME,
  CAIRN_MCP_SERVER_NAMES,
  CAIRN_WORKER_MCP_SERVER_NAME,
  HARNESS_MCP_LOADING_TIERS,
  harnessMcpLoadingTier,
  isCairnMcpServerName,
  normalizeCairnToolName,
  OAR_HARNESS_CATALOG,
  unwrapCairnToolCall,
} from '@cairn/shared';
import { describe, expect, test } from 'vitest';
import type { HostToolDefinition } from '../src/mcp-host-helpers.js';
import { startHttpHostToolsBridge } from '../src/mcp-http-bridge.js';
import { QUERY_RESULT_TOOL_DESCRIPTOR } from '../src/mcp-result-gate.js';
import {
  ANTIGRAVITY_CLIENT_NAME,
  buildEconomyToolsList,
  CLAUDE_CODE_CLIENT_NAME,
  DEFAULT_LAZY_LIST_SAFETY_CEILING,
  MCP_CALL_TOOL_NAME,
  MCP_SEARCH_TOOLS_NAME,
  type ToolEconomyCandidate,
} from '../src/mcp-tool-economy.js';
import { CLAUDE_TOOL_SEARCH_MODE, oarWorkerSessionOptions } from '../src/session-options.js';

function makeCandidate(name: string, alwaysLoad?: boolean): ToolEconomyCandidate {
  return {
    name,
    description: `Tool ${name}`,
    inputSchema: { type: 'object', properties: { q: { type: 'string' } } },
    ...(alwaysLoad !== undefined ? { alwaysLoad } : {}),
  };
}

describe('OAR_HARNESS_CATALOG 3-tier MCP loading matrix', () => {
  test('every catalog harness declares a valid mcpLoadingTier', () => {
    const validTiers = new Set<string>(HARNESS_MCP_LOADING_TIERS);
    for (const [id, descriptor] of Object.entries(OAR_HARNESS_CATALOG)) {
      expect(validTiers.has(descriptor.mcpLoadingTier)).toBe(true);
      if (id === 'claude') expect(descriptor.mcpLoadingTier).toBe('native_always_load');
      else if (id === 'antigravity') expect(descriptor.mcpLoadingTier).toBe('native_lazy_list');
      else expect(descriptor.mcpLoadingTier).toBe('eager_needs_search');
    }
    expect(harnessMcpLoadingTier('claude')).toBe('native_always_load');
    expect(harnessMcpLoadingTier('antigravity')).toBe('native_lazy_list');
    expect(harnessMcpLoadingTier('codex')).toBe('eager_needs_search');
    expect(harnessMcpLoadingTier(undefined)).toBe('eager_needs_search');
  });
});

describe('Role-scoped Cairn MCP server naming SSOT', () => {
  test('recognizes legacy cairn and all Option A role-scoped server names', () => {
    expect(CAIRN_MCP_SERVER_NAMES).toEqual([
      'cairn',
      CAIRN_COORDINATOR_MCP_SERVER_NAME,
      CAIRN_WORKER_MCP_SERVER_NAME,
      CAIRN_HELPER_MCP_SERVER_NAME,
      CAIRN_HELPER_RO_MCP_SERVER_NAME,
    ]);
    for (const name of CAIRN_MCP_SERVER_NAMES) {
      expect(isCairnMcpServerName(name)).toBe(true);
      expect(isCairnMcpServerName(name.toUpperCase())).toBe(true);
      expect(normalizeCairnToolName(`mcp__${name}__create_task`)).toBe('create_task');
      expect(normalizeCairnToolName(`create_task (${name} MCP Server)`)).toBe('create_task');
      const unwrapped = unwrapCairnToolCall({
        id: `c-${name}`,
        name: 'call_mcp_tool',
        arguments: { ServerName: name, ToolName: 'list_tasks', Arguments: { limit: 5 } },
      });
      expect(unwrapped.name).toBe('list_tasks');
      expect(unwrapped.arguments).toEqual({ limit: 5 });
    }
    expect(isCairnMcpServerName('github')).toBe(false);
    expect(isCairnMcpServerName(undefined)).toBe(false);
  });
});

describe('Harness-aware 3-tier buildEconomyToolsList', () => {
  test('Type A (native_always_load) lists all tools with anthropic/alwaysLoad meta', () => {
    const listed = buildEconomyToolsList({
      permittedTools: [
        makeCandidate('builtin_a', true),
        makeCandidate('connector_gh__list', false),
      ],
      clientName: undefined,
      mcpLoadingTier: 'native_always_load',
      economy: undefined,
      queryResultTool: QUERY_RESULT_TOOL_DESCRIPTOR,
      hasStoredResults: false,
    });
    expect(listed.map((t) => t.name)).toEqual([
      'builtin_a',
      'connector_gh__list',
      QUERY_RESULT_TOOL_DESCRIPTOR.name,
    ]);
    expect(listed.find((t) => t.name === 'builtin_a')?._meta).toEqual({
      'anthropic/alwaysLoad': true,
    });
    expect(listed.find((t) => t.name === 'connector_gh__list')?._meta).toBeUndefined();
    expect(listed.some((t) => t.name === MCP_SEARCH_TOOLS_NAME)).toBe(false);
  });

  test('Type B (native_lazy_list) returns flat list for small all-direct sets and collapses deferred connectors to search/call', () => {
    const smallDirect = [makeCandidate('builtin_a', true), makeCandidate('builtin_b', true)];
    const flat = buildEconomyToolsList({
      permittedTools: smallDirect,
      clientName: ANTIGRAVITY_CLIENT_NAME,
      mcpLoadingTier: 'native_lazy_list',
      economy: undefined,
      queryResultTool: QUERY_RESULT_TOOL_DESCRIPTOR,
      hasStoredResults: false,
    });
    expect(flat.length).toBe(3);
    expect(flat.some((t) => t.name === MCP_SEARCH_TOOLS_NAME)).toBe(false);
    expect(flat.every((t) => t._meta === undefined)).toBe(true);

    const tools = [
      makeCandidate('builtin_a', true),
      ...Array.from({ length: 30 }, (_, i) => makeCandidate(`connector_linear__t_${i}`, false)),
    ];
    const lazy = buildEconomyToolsList({
      permittedTools: tools,
      clientName: ANTIGRAVITY_CLIENT_NAME,
      mcpLoadingTier: 'native_lazy_list',
      economy: undefined,
      queryResultTool: QUERY_RESULT_TOOL_DESCRIPTOR,
      hasStoredResults: false,
    });
    expect(lazy.map((t) => t.name)).toEqual([
      'builtin_a',
      MCP_SEARCH_TOOLS_NAME,
      MCP_CALL_TOOL_NAME,
      QUERY_RESULT_TOOL_DESCRIPTOR.name,
    ]);

    const overflow = [
      makeCandidate('builtin_a', true),
      ...Array.from({ length: DEFAULT_LAZY_LIST_SAFETY_CEILING + 5 }, (_, i) =>
        makeCandidate(`connector_big__t_${i}`, false),
      ),
    ];
    const capped = buildEconomyToolsList({
      permittedTools: overflow,
      clientName: ANTIGRAVITY_CLIENT_NAME,
      mcpLoadingTier: 'native_lazy_list',
      economy: undefined,
      queryResultTool: QUERY_RESULT_TOOL_DESCRIPTOR,
      hasStoredResults: false,
    });
    expect(capped.map((t) => t.name)).toEqual([
      'builtin_a',
      MCP_SEARCH_TOOLS_NAME,
      MCP_CALL_TOOL_NAME,
      QUERY_RESULT_TOOL_DESCRIPTOR.name,
    ]);
  });

  test('Type C (eager_needs_search) splits L1/L2 deterministically even below 20 tools and skips search when L2=0', () => {
    const split = buildEconomyToolsList({
      permittedTools: [
        makeCandidate('builtin_a', true),
        makeCandidate('builtin_b', true),
        makeCandidate('connector_slack__post', false),
      ],
      clientName: 'codex-cli',
      mcpLoadingTier: 'eager_needs_search',
      economy: undefined,
      queryResultTool: QUERY_RESULT_TOOL_DESCRIPTOR,
      hasStoredResults: false,
    });
    expect(split.map((t) => t.name)).toEqual([
      'builtin_a',
      'builtin_b',
      MCP_SEARCH_TOOLS_NAME,
      MCP_CALL_TOOL_NAME,
      QUERY_RESULT_TOOL_DESCRIPTOR.name,
    ]);

    const direct = buildEconomyToolsList({
      permittedTools: [makeCandidate('builtin_a', true), makeCandidate('builtin_b', true)],
      clientName: 'codex-cli',
      mcpLoadingTier: 'eager_needs_search',
      economy: undefined,
      queryResultTool: QUERY_RESULT_TOOL_DESCRIPTOR,
      hasStoredResults: false,
    });
    expect(direct.map((t) => t.name)).toEqual([
      'builtin_a',
      'builtin_b',
      QUERY_RESULT_TOOL_DESCRIPTOR.name,
    ]);
  });
});

describe('HTTP MCP bridge _meta["anthropic/alwaysLoad"] passthrough', () => {
  test('preserves _meta["anthropic/alwaysLoad"] in HTTP tools/list for Claude Code', async () => {
    const tools: HostToolDefinition[] = [
      {
        name: 'cairn_core_tool',
        description: 'Core',
        alwaysLoad: true,
        inputSchema: { type: 'object', properties: {} },
        invoke: () => 'ok',
      },
      {
        name: 'connector_gh__list_prs',
        description: 'Conn',
        alwaysLoad: false,
        inputSchema: { type: 'object', properties: {} },
        invoke: () => 'prs',
      },
    ];
    const bridge = await startHttpHostToolsBridge({
      tools,
      clientName: CLAUDE_CODE_CLIENT_NAME,
      mcpLoadingTier: 'native_always_load',
      serverName: CAIRN_WORKER_MCP_SERVER_NAME,
    });
    try {
      if (!('url' in bridge.server)) throw new Error('expected http server');
      const server = bridge.server;
      const headers = {
        'content-type': 'application/json',
        accept: 'application/json, text/event-stream',
        ...(server.headers ?? {}),
      };
      const initRes = await fetch(server.url, {
        method: 'POST',
        headers,
        body: JSON.stringify({
          jsonrpc: '2.0',
          id: 1,
          method: 'initialize',
          params: {
            protocolVersion: '2025-03-26',
            capabilities: {},
            clientInfo: { name: CLAUDE_CODE_CLIENT_NAME, version: '1.0.0' },
          },
        }),
      });
      const sessionId = initRes.headers.get('mcp-session-id');
      const listRes = await fetch(server.url, {
        method: 'POST',
        headers: { ...headers, ...(sessionId ? { 'mcp-session-id': sessionId } : {}) },
        body: JSON.stringify({ jsonrpc: '2.0', id: 2, method: 'tools/list', params: {} }),
      });
      const payload = (await listRes.json()) as {
        result: { tools: Array<{ name: string; _meta?: Record<string, unknown> }> };
      };
      expect(payload.result.tools.find((t) => t.name === 'cairn_core_tool')?._meta).toEqual({
        'anthropic/alwaysLoad': true,
      });
      expect(
        payload.result.tools.find((t) => t.name === 'connector_gh__list_prs')?._meta,
      ).toBeUndefined();
    } finally {
      await bridge.close();
    }
  });
});

describe('Claude ENABLE_TOOL_SEARCH session env', () => {
  test('sets ENABLE_TOOL_SEARCH=true when L2 deferred tools exist and omits when zero L2 tools exist', () => {
    expect(CLAUDE_TOOL_SEARCH_MODE).toBe('true');
    expect(
      oarWorkerSessionOptions(
        { cwd: '/tmp/p', runtime: 'claude', hasDeferredMcpTools: true },
        undefined,
      ).env?.ENABLE_TOOL_SEARCH,
    ).toBe('true');
    expect(
      oarWorkerSessionOptions(
        { cwd: '/tmp/p', runtime: 'claude', hasDeferredMcpTools: false },
        undefined,
      ).env?.ENABLE_TOOL_SEARCH,
    ).toBeUndefined();
    expect(
      oarWorkerSessionOptions(
        { cwd: '/tmp/p', runtime: 'codex', hasDeferredMcpTools: true },
        undefined,
      ).env?.ENABLE_TOOL_SEARCH,
    ).toBeUndefined();
  });
});
