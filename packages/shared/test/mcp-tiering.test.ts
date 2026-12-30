import { describe, expect, test } from 'vitest';
import {
  assertToolsMatchMcpTier,
  BROWSER_MCP_TOOL_NAMES,
  COORDINATOR_ONLY_TOOL_NAMES,
  classifyMcpToolCategory,
  DESKTOP_CUA_TOOL_NAMES,
  filterToolsForMcpTier,
  findDisallowedMcpTools,
  getMcpTierPolicy,
  isBrowserMcpToolName,
  isDesktopCuaToolName,
  isExternalConnectorToolName,
  isToolAllowedForMcpTier,
  MCP_TIER_POLICIES,
} from '../src/contracts/mcp-tiering.js';

describe('MCP tiering declarative contract', () => {
  test('defines frozen asymmetric coordinator and worker policies', () => {
    const coord = getMcpTierPolicy('coordinator');
    const worker = getMcpTierPolicy('worker');

    expect(Object.isFrozen(MCP_TIER_POLICIES)).toBe(true);
    expect(Object.isFrozen(coord)).toBe(true);
    expect(Object.isFrozen(worker)).toBe(true);

    expect(coord.allowExternalConnectors).toBe(false);
    expect(coord.allowBrowserMcp).toBe(false);
    expect(coord.allowDesktopCua).toBe(false);
    expect(coord.allowedCategories).toEqual([
      'orchestration',
      'memory',
      'watch',
      'owner_interaction',
    ]);

    expect(worker.allowExternalConnectors).toBe(true);
    expect(worker.allowBrowserMcp).toBe(true);
    expect(worker.allowDesktopCua).toBe(true);
    expect(worker.forbiddenCategories).toEqual(['orchestration', 'memory']);
  });

  test('classifies and enforces external connectors, browser MCP, and cua-driver tools', () => {
    expect(isExternalConnectorToolName('connector_github__get_issue')).toBe(true);
    expect(isExternalConnectorToolName('mcp__slack__post_message')).toBe(true);
    expect(isExternalConnectorToolName('mcp__cairn-coordinator__dispatch_task')).toBe(false);

    for (const name of BROWSER_MCP_TOOL_NAMES) {
      expect(isBrowserMcpToolName(name)).toBe(true);
      expect(classifyMcpToolCategory(name)).toBe('browser');
      expect(isToolAllowedForMcpTier('coordinator', name)).toBe(false);
      expect(isToolAllowedForMcpTier('worker', name)).toBe(true);
    }

    for (const name of DESKTOP_CUA_TOOL_NAMES) {
      expect(isDesktopCuaToolName(name)).toBe(true);
      expect(classifyMcpToolCategory(name)).toBe('desktop_cua');
      expect(isToolAllowedForMcpTier('coordinator', name)).toBe(false);
      expect(isToolAllowedForMcpTier('worker', name)).toBe(true);
    }

    for (const name of COORDINATOR_ONLY_TOOL_NAMES) {
      expect(isToolAllowedForMcpTier('coordinator', name)).toBe(true);
      expect(isToolAllowedForMcpTier('worker', name)).toBe(false);
    }
  });

  test('filterToolsForMcpTier and assertToolsMatchMcpTier enforce boundaries cleanly', () => {
    const mixed = [
      { name: 'dispatch_task' },
      { name: 'memory_search' },
      { name: 'ask_user' },
      { name: 'connector_github__get_issue' },
      { name: 'browser_navigate' },
      { name: 'click' },
      { name: 'attach_file' },
    ];

    expect(filterToolsForMcpTier('coordinator', mixed).map((t) => t.name)).toEqual([
      'dispatch_task',
      'memory_search',
      'ask_user',
    ]);
    expect(filterToolsForMcpTier('worker', mixed).map((t) => t.name)).toEqual([
      'ask_user',
      'connector_github__get_issue',
      'browser_navigate',
      'click',
      'attach_file',
    ]);

    expect(
      findDisallowedMcpTools('coordinator', [
        'dispatch_task',
        'connector_github__get_issue',
        'click',
      ]),
    ).toEqual(['connector_github__get_issue', 'click']);
    expect(() =>
      assertToolsMatchMcpTier('coordinator', ['dispatch_task', 'browser_navigate']),
    ).toThrow(/MCP tier "coordinator" forbids tools: browser_navigate/);
    expect(() =>
      assertToolsMatchMcpTier('worker', [
        'ask_user',
        'connector_github__get_issue',
        'browser_navigate',
        'click',
      ]),
    ).not.toThrow();
  });
});
