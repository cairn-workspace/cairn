import { z } from 'zod';
import { CONNECTOR_TOOL_PREFIX } from '../tools/mcp-connector.js';
import {
  CAIRN_COORDINATOR_MCP_SERVER_NAME,
  CAIRN_MCP_SERVER_NAMES,
  CAIRN_WORKER_MCP_SERVER_NAME,
} from '../tools/tool-call.js';

export const MCP_TIERS = ['coordinator', 'worker'] as const;
export type McpTier = (typeof MCP_TIERS)[number];
export const mcpTierSchema = z.enum(MCP_TIERS);

export const MCP_SERVER_CATEGORIES = [
  'orchestration',
  'memory',
  'watch',
  'owner_interaction',
  'worker_core',
  'external_connectors',
  'browser',
  'desktop_cua',
  'helper_crew',
] as const;
export type McpServerCategory = (typeof MCP_SERVER_CATEGORIES)[number];
export const mcpServerCategorySchema = z.enum(MCP_SERVER_CATEGORIES);

export const BROWSER_MCP_TOOL_NAMES = [
  'browser_navigate',
  'browser_snapshot',
  'browser_act',
] as const;

export const DESKTOP_CUA_TOOL_NAMES = [
  'list_apps',
  'list_windows',
  'launch_app',
  'get_window_state',
  'get_desktop_state',
  'click',
  'double_click',
  'right_click',
  'type_text',
  'set_value',
  'press_key',
  'hotkey',
  'scroll',
  'drag',
  'invoke_menu',
  'set_window_frame',
  'run_steps',
  'run_script',
  'verify_state',
  'get_cursor_position',
  'start_recording',
  'bring_to_front',
  'stop_recording',
  'move_cursor',
  'computer_observe',
  'computer_act',
] as const;

export const COORDINATOR_ONLY_TOOL_NAMES = [
  'dispatch_task',
  'inspect_task',
  'list_tasks',
  'steer_task',
  'cancel_task',
  'ship_task',
  'archive_tasks',
  'create_project',
  'archive_project',
  'unarchive_project',
  'delete_project',
  'list_machines',
  'memory_search',
  'memory_read',
  'memory_write',
  'memory_list',
  'automations',
  'get_runtime_info',
] as const;

export const WORKER_ONLY_CORE_TOOL_NAMES = [
  'attach_file',
  'get_secret',
  'offer_app',
  'request_approval',
  'call_helper',
  'await_helper',
  'cancel_helper',
  'list_helpers',
] as const;

export interface McpTierPolicy {
  readonly tier: McpTier;
  readonly serverName: string;
  readonly allowedCategories: readonly McpServerCategory[];
  readonly forbiddenCategories: readonly McpServerCategory[];
  readonly allowExternalConnectors: boolean;
  readonly allowBrowserMcp: boolean;
  readonly allowDesktopCua: boolean;
}

export const MCP_TIER_POLICIES: Readonly<Record<McpTier, McpTierPolicy>> = Object.freeze({
  coordinator: Object.freeze({
    tier: 'coordinator',
    serverName: CAIRN_COORDINATOR_MCP_SERVER_NAME,
    allowedCategories: Object.freeze([
      'orchestration',
      'memory',
      'watch',
      'owner_interaction',
    ] as const),
    forbiddenCategories: Object.freeze([
      'external_connectors',
      'browser',
      'desktop_cua',
      'worker_core',
      'helper_crew',
    ] as const),
    allowExternalConnectors: false,
    allowBrowserMcp: false,
    allowDesktopCua: false,
  }),
  worker: Object.freeze({
    tier: 'worker',
    serverName: CAIRN_WORKER_MCP_SERVER_NAME,
    allowedCategories: Object.freeze([
      'worker_core',
      'watch',
      'owner_interaction',
      'external_connectors',
      'browser',
      'desktop_cua',
      'helper_crew',
    ] as const),
    forbiddenCategories: Object.freeze(['orchestration', 'memory'] as const),
    allowExternalConnectors: true,
    allowBrowserMcp: true,
    allowDesktopCua: true,
  }),
});

const CAIRN_SERVER_SET: ReadonlySet<string> = new Set(
  CAIRN_MCP_SERVER_NAMES.map((name) => name.toLowerCase()),
);
const BROWSER_TOOL_SET: ReadonlySet<string> = new Set(BROWSER_MCP_TOOL_NAMES);
const DESKTOP_CUA_TOOL_SET: ReadonlySet<string> = new Set(DESKTOP_CUA_TOOL_NAMES);
const COORDINATOR_ONLY_TOOL_SET: ReadonlySet<string> = new Set(COORDINATOR_ONLY_TOOL_NAMES);
const WORKER_ONLY_CORE_TOOL_SET: ReadonlySet<string> = new Set(WORKER_ONLY_CORE_TOOL_NAMES);
const MCP_QUALIFIED_PREFIX = 'mcp__';

export function parseQualifiedMcpToolName(name: string): {
  readonly server: string | null;
  readonly bare: string;
} {
  const lower = name.trim().toLowerCase();
  if (!lower.startsWith(MCP_QUALIFIED_PREFIX)) {
    return { server: null, bare: lower };
  }
  const rest = lower.slice(MCP_QUALIFIED_PREFIX.length);
  if (rest.length === 0 || rest.startsWith('_')) {
    return { server: null, bare: lower };
  }
  const sepIndex = rest.indexOf('__');
  if (sepIndex <= 0) {
    return { server: null, bare: lower };
  }
  const server = rest.slice(0, sepIndex);
  const bare = rest.slice(sepIndex + 2);
  if (server.includes('/') || bare.length === 0) {
    return { server: null, bare: lower };
  }
  return { server, bare };
}

export function isExternalConnectorToolName(name: string): boolean {
  const { server, bare } = parseQualifiedMcpToolName(name);
  if (bare.startsWith(CONNECTOR_TOOL_PREFIX) && bare.includes('__')) {
    return true;
  }
  if (server !== null && !CAIRN_SERVER_SET.has(server)) {
    return true;
  }
  return false;
}

export function isBrowserMcpToolName(name: string): boolean {
  const { server, bare } = parseQualifiedMcpToolName(name);
  if (server === 'browsermcp' || server?.startsWith('browsermcp-') === true) {
    return true;
  }
  return (
    BROWSER_TOOL_SET.has(bare) ||
    bare.startsWith('browser_') ||
    bare === 'browsermcp' ||
    bare.startsWith('browsermcp_') ||
    bare.startsWith('browsermcp-')
  );
}

export function isDesktopCuaToolName(name: string): boolean {
  const { server, bare } = parseQualifiedMcpToolName(name);
  if (server === 'cua-driver' || server === 'cua_driver') {
    return true;
  }
  return (
    DESKTOP_CUA_TOOL_SET.has(bare) ||
    bare.startsWith('desktop_') ||
    bare.startsWith('cua_') ||
    bare.startsWith('cua-driver')
  );
}

export function classifyMcpToolCategory(name: string): McpServerCategory | null {
  const { bare } = parseQualifiedMcpToolName(name);
  if (bare === '') return null;
  if (isBrowserMcpToolName(name)) return 'browser';
  if (isDesktopCuaToolName(name)) return 'desktop_cua';
  if (isExternalConnectorToolName(name)) return 'external_connectors';
  if (bare.startsWith('memory_')) return 'memory';
  if (COORDINATOR_ONLY_TOOL_SET.has(bare)) return 'orchestration';
  if (bare.endsWith('_helper') || bare === 'list_helpers') return 'helper_crew';
  if (WORKER_ONLY_CORE_TOOL_SET.has(bare)) return 'worker_core';
  if (
    bare === 'send_later' ||
    bare === 'subscribe_pr' ||
    bare === 'watch_url' ||
    bare === 'unwatch_url' ||
    bare === 'cancel_wake' ||
    bare === 'list_wakes'
  ) {
    return 'watch';
  }
  if (bare === 'ask_user' || bare === 'no_action_needed') {
    return 'owner_interaction';
  }
  return null;
}

export function getMcpTierPolicy(tier: McpTier): McpTierPolicy {
  return MCP_TIER_POLICIES[tier];
}

export function isToolAllowedForMcpTier(tier: McpTier, toolName: string): boolean {
  const policy = MCP_TIER_POLICIES[tier];
  if (!policy.allowExternalConnectors && isExternalConnectorToolName(toolName)) {
    return false;
  }
  if (!policy.allowBrowserMcp && isBrowserMcpToolName(toolName)) {
    return false;
  }
  if (!policy.allowDesktopCua && isDesktopCuaToolName(toolName)) {
    return false;
  }
  const category = classifyMcpToolCategory(toolName);
  if (category === null) return true;
  return !policy.forbiddenCategories.includes(category);
}

export function filterToolsForMcpTier<T extends { readonly name: string }>(
  tier: McpTier,
  tools: readonly T[],
): T[] {
  return tools.filter((tool) => isToolAllowedForMcpTier(tier, tool.name));
}

export function findDisallowedMcpTools(tier: McpTier, toolNames: readonly string[]): string[] {
  return toolNames.filter((name) => !isToolAllowedForMcpTier(tier, name));
}

export function assertToolsMatchMcpTier(tier: McpTier, toolNames: readonly string[]): void {
  const disallowed = findDisallowedMcpTools(tier, toolNames);
  if (disallowed.length > 0) {
    throw new Error(`MCP tier "${tier}" forbids tools: ${disallowed.join(', ')}`);
  }
}
