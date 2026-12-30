import { describe, expect, test } from 'vitest';
import { QUERY_RESULT_TOOL_DESCRIPTOR } from '../src/mcp/mcp-result-gate.js';
import {
  ANTIGRAVITY_CLIENT_NAME,
  buildEconomyToolsList,
  MCP_CALL_TOOL_NAME,
  MCP_SEARCH_TOOLS_NAME,
  searchToolsBm25f,
  type ToolEconomyCandidate,
} from '../src/mcp/mcp-tool-economy.js';

function makeLargeConnectorTool(index: number): ToolEconomyCandidate {
  const longSuffix =
    index < 2 ? '_with_a_very_long_github_action_name_exceeding_sixty_four_chars' : '';
  return {
    name: `connector_github__issue_action_${index}${longSuffix}`,
    description: `GitHub connector operation ${index} for repositories and pull requests`,
    inputSchema: {
      type: 'object',
      properties: {
        owner: { type: 'string', description: 'Repository owner name '.repeat(12) },
        repo: { type: 'string', description: 'Repository name '.repeat(12) },
        number: { type: 'number', description: 'Issue or pull request number '.repeat(10) },
      },
    },
    alwaysLoad: false,
  };
}

describe('Worker cairn-worker MCP tool budget for Antigravity native_lazy_list', () => {
  test('8 alwaysLoad + 89 deferred connector tools switch to lazy search without exposing >64-char names', () => {
    const coreNames = [
      'ask_user',
      'attach_file',
      'request_approval',
      'list_helper_options',
      'call_helper',
      'wait_helpers',
      'resolve_mention',
      'offer_app',
    ];
    const coreTools: ToolEconomyCandidate[] = coreNames.map((name) => ({
      name,
      description: `Core worker tool ${name}`,
      inputSchema: { type: 'object', properties: {} },
      alwaysLoad: true,
    }));
    const connectorTools = Array.from({ length: 89 }, (_, i) => makeLargeConnectorTool(i));
    const listed = buildEconomyToolsList({
      permittedTools: [...coreTools, ...connectorTools],
      clientName: ANTIGRAVITY_CLIENT_NAME,
      mcpLoadingTier: 'native_lazy_list',
      economy: undefined,
      queryResultTool: QUERY_RESULT_TOOL_DESCRIPTOR,
      hasStoredResults: false,
    });
    expect(listed.map((t) => t.name)).toEqual([
      ...coreNames,
      MCP_SEARCH_TOOLS_NAME,
      MCP_CALL_TOOL_NAME,
      QUERY_RESULT_TOOL_DESCRIPTOR.name,
    ]);
    for (const tool of listed) {
      expect(`mcp_cairn-worker_${tool.name}`.length).toBeLessThanOrEqual(64);
    }
    const matches = searchToolsBm25f(connectorTools, 'github issue_action_42', 5);
    expect(matches.some((m) => m.name === 'connector_github__issue_action_42')).toBe(true);
  });

  test('loads every alwaysLoad:true tool deterministically with no 20-tool/30KB cap', () => {
    const alwaysTools: ToolEconomyCandidate[] = Array.from({ length: 25 }, (_, i) => ({
      name: `core_tool_${i}`,
      description: `Core tool ${i} `.repeat(30),
      inputSchema: { type: 'object', properties: { id: { type: 'string' } } },
      alwaysLoad: true,
    }));
    const deferred: ToolEconomyCandidate[] = [
      {
        name: 'connector_github__list_issues',
        description: 'List GitHub issues',
        inputSchema: { type: 'object', properties: {} },
        alwaysLoad: false,
      },
    ];
    for (const tier of ['native_lazy_list', 'eager_needs_search'] as const) {
      const listed = buildEconomyToolsList({
        permittedTools: [...alwaysTools, ...deferred],
        clientName: tier === 'native_lazy_list' ? ANTIGRAVITY_CLIENT_NAME : 'doubao',
        mcpLoadingTier: tier,
        economy: { enabled: true },
        queryResultTool: QUERY_RESULT_TOOL_DESCRIPTOR,
        hasStoredResults: false,
      });
      const names = listed.map((t) => t.name);
      for (const tool of alwaysTools) expect(names).toContain(tool.name);
      expect(names).toContain(MCP_SEARCH_TOOLS_NAME);
      expect(names).toContain(MCP_CALL_TOOL_NAME);
      expect(names).not.toContain('connector_github__list_issues');
    }
  });
});
