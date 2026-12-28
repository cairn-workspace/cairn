import { randomUUID } from 'node:crypto';
import {
  buildHostToolsBridgeMcpServer,
  type HostToolDefinition,
  type HostToolsBridge,
  type HttpHostToolsBridge,
  type McpServer,
  startHostToolsBridge,
  startHttpHostToolsBridge,
  supportsHttpMcpHostTools,
} from '@cairn/oar-runtime';
import type { HostToolsSessionAcl } from '@cairn/oar-runtime/mcp';
import {
  acpToolCallBudgetMs,
  CAIRN_HELPER_MCP_SERVER_NAME,
  CAIRN_HELPER_RO_MCP_SERVER_NAME,
  type HarnessRuntime,
  harnessMcpLoadingTier,
  TOOL_NAMES,
} from '@cairn/shared';
import type { HelperWorkspaceMode } from './types.js';

const CLAUDE_CODE_CLIENT_NAME = 'claude-code';

export const HELPER_EXCLUDED_TOOL_NAMES: ReadonlySet<string> = new Set([
  'ask_user',
  'request_approval',
  TOOL_NAMES.offerApp,
  'list_helper_options',
  'call_helper',
  'wait_helpers',
  'send_helper',
  'answer_helper',
  'merge_helper',
  'stop_helper',
  'list_helpers',
]);

export interface HelperMcpMountConfig {
  readonly directory: string;
  readonly runnerCommand: string;
  readonly runnerArgs?: readonly string[];
  readonly getTools: () => readonly HostToolDefinition[];
  readonly secretNames?: readonly string[];
  readonly forceStdioBridge?: boolean;
}

export interface MountedHelperMcp {
  readonly serverName: string;
  readonly server: McpServer;
  readonly bridge: HostToolsBridge | HttpHostToolsBridge;
  readonly extraEnv: Readonly<Record<string, string>>;
  close(): Promise<void>;
}

export function helperMcpServerName(workspaceMode: HelperWorkspaceMode): string {
  return workspaceMode === 'shared'
    ? CAIRN_HELPER_RO_MCP_SERVER_NAME
    : CAIRN_HELPER_MCP_SERVER_NAME;
}

export function filterHelperHostTools(
  tools: readonly HostToolDefinition[],
): readonly HostToolDefinition[] {
  return tools.filter((tool) => !HELPER_EXCLUDED_TOOL_NAMES.has(tool.name));
}

export async function startHelperMcpBridge(params: {
  readonly runtime: HarnessRuntime;
  readonly workspaceMode: HelperWorkspaceMode;
  readonly sessionId?: string;
  readonly tools: readonly HostToolDefinition[];
  readonly directory: string;
  readonly runnerCommand: string;
  readonly runnerArgs?: readonly string[];
  readonly secretNames?: readonly string[];
  readonly forceStdioBridge?: boolean;
}): Promise<MountedHelperMcp> {
  const serverName = helperMcpServerName(params.workspaceMode);
  const filteredTools = filterHelperHostTools(params.tools);
  const readOnly = params.workspaceMode === 'shared';
  const acl: HostToolsSessionAcl = {
    ...(readOnly ? { readOnly: true } : {}),
    ...(params.secretNames !== undefined
      ? { allowedSecretNames: new Set(params.secretNames) }
      : {}),
  };
  const mcpLoadingTier = harnessMcpLoadingTier(params.runtime);
  const toolCallBudgetMs = acpToolCallBudgetMs(params.runtime);
  const permittedTools = readOnly
    ? filteredTools.filter((tool) => tool.annotations?.readOnlyHint === true)
    : filteredTools;
  const hasDeferredMcpTools = permittedTools.some((tool) => tool.alwaysLoad !== true);
  const extraEnv: Record<string, string> =
    mcpLoadingTier === 'native_always_load' && hasDeferredMcpTools
      ? { ENABLE_TOOL_SEARCH: 'true' }
      : {};

  if (supportsHttpMcpHostTools(params.runtime) && params.forceStdioBridge !== true) {
    const httpBridge = await startHttpHostToolsBridge({
      tools: filteredTools,
      serverName,
      mcpLoadingTier,
      clientName: params.runtime === 'claude' ? CLAUDE_CODE_CLIENT_NAME : undefined,
      acl,
      ...(toolCallBudgetMs !== null ? { toolCallBudgetMs } : {}),
    });
    return {
      serverName,
      server: httpBridge.server,
      bridge: httpBridge,
      extraEnv,
      close: () => httpBridge.close(),
    };
  }

  const unixBridge = await startHostToolsBridge({
    directory: params.directory,
    sessionId: params.sessionId ?? `helper-${randomUUID()}`,
    tools: filteredTools,
    serverName,
    mcpLoadingTier,
    acl,
    ...(toolCallBudgetMs !== null ? { toolCallBudgetMs } : {}),
  });
  const server = buildHostToolsBridgeMcpServer({
    runnerCommand: params.runnerCommand,
    ...(params.runnerArgs !== undefined ? { runnerArgs: params.runnerArgs } : {}),
    socketPath: unixBridge.socketPath,
    name: serverName,
  });
  return {
    serverName,
    server,
    bridge: unixBridge,
    extraEnv,
    close: () => unixBridge.close(),
  };
}
