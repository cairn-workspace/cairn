import type { McpServer } from '@botiverse/oar';
import { type HostTool, type HostToolResult, serveMcpTools } from '@botiverse/oar/mcp';
import type { HarnessMcpLoadingTier } from '@cairn/shared';
import { ProtocolError } from '@modelcontextprotocol/server';
import { CAIRN_BUILTIN_SKILL_RESOURCES } from '../prompt/skills/index.js';
import {
  type CodeModeOptions,
  executeCodeModeScript,
  MCP_EXECUTE_JS_DESCRIPTOR,
  MCP_EXECUTE_JS_NAME,
  shouldEnableCodeModeForTools,
} from './mcp-codemode.js';
import type { HostToolDefinition, HostToolsSessionAcl } from './mcp-host-helpers.js';
import * as hostHelpers from './mcp-host-helpers.js';
import { type HostResourcesInput, startHttpMcpFacade } from './mcp-http-proxy.js';
import {
  McpResultGate,
  McpResultGateError,
  QUERY_RESULT_TOOL_DESCRIPTOR,
  QUERY_RESULT_TOOL_NAME,
} from './mcp-result-gate.js';
import {
  buildEconomyToolsList,
  MCP_CALL_TOOL_DESCRIPTOR,
  MCP_CALL_TOOL_NAME,
  MCP_SEARCH_TOOLS_DESCRIPTOR,
  MCP_SEARCH_TOOLS_NAME,
  type McpToolDescriptor,
  searchToolsBm25f,
  type ToolEconomyOptions,
} from './mcp-tool-economy.js';

export interface HttpHostToolsBridge {
  readonly server: McpServer;
  readonly serverName: string;
  readonly tools: readonly HostToolDefinition[];
  readonly resources: HostResourcesInput;
  setTools(nextTools: readonly HostToolDefinition[]): Promise<void>;
  resetOpenReadiness(): void;
  lastToolsListCompletedAt(): number | null;
  waitForToolsListReady(timeoutMs: number): Promise<number | null>;
  lastReadinessFailure(): string | null;
  close(): Promise<void>;
}

export interface StartHttpHostToolsBridgeOptions {
  readonly tools: readonly HostToolDefinition[];
  readonly resources?: HostResourcesInput;
  readonly instructions?: string;
  readonly serverName?: string;
  readonly clientName?: string;
  readonly mcpLoadingTier?: HarnessMcpLoadingTier;
  readonly acl?: HostToolsSessionAcl;
  readonly toolEconomy?: ToolEconomyOptions;
  readonly codeMode?: CodeModeOptions;
  readonly signal?: AbortSignal;
  readonly toolCallBudgetMs?: number | null;
}

const errRes = (text: string): HostToolResult => ({
  content: [{ type: 'text', text }],
  isError: true,
});

function toOarAnnotations(
  ann: McpToolDescriptor['annotations'],
): HostTool['annotations'] | undefined {
  if (ann === undefined) return undefined;
  return {
    ...(ann.title !== undefined ? { title: ann.title } : {}),
    ...(ann.readOnlyHint !== undefined ? { readOnlyHint: ann.readOnlyHint } : {}),
    ...(ann.destructiveHint !== undefined ? { destructiveHint: ann.destructiveHint } : {}),
    ...(ann.idempotentHint !== undefined ? { idempotentHint: ann.idempotentHint } : {}),
    ...(ann.openWorldHint !== undefined ? { openWorldHint: ann.openWorldHint } : {}),
  };
}

/**
 * Opens an in-process HTTP MCP host-tools bridge backed by `@botiverse/oar/mcp` `serveMcpTools`.
 * Unifies ACL, validation, secret allowlist, passthrough blocks, 8KB result gating,
 * `toolEconomy` (`mcp_search_tools` / `mcp_call_tool`), and Plan A Code Mode (`mcp_execute_js`).
 */
export async function startHttpHostToolsBridge(
  options: StartHttpHostToolsBridgeOptions,
): Promise<HttpHostToolsBridge> {
  if (options.signal?.aborted) {
    throw options.signal.reason instanceof Error
      ? options.signal.reason
      : new Error('http host-tools bridge aborted before open');
  }
  hostHelpers.describeTools(options.tools);
  const serverName = options.serverName ?? hostHelpers.HOST_TOOLS_BRIDGE_NAME;
  const resultGate = new McpResultGate();
  const codeModeEnabledFor = (tools: readonly HostToolDefinition[]) =>
    shouldEnableCodeModeForTools(options.codeMode, tools);
  let currentTools: readonly HostToolDefinition[] = [...options.tools];
  const permittedOf = () =>
    currentTools.filter((tool) => hostHelpers.isToolPermitted(tool, options.acl));

  const executeHostTool = async (name: string, rawInput: unknown): Promise<HostToolResult> => {
    if (name === QUERY_RESULT_TOOL_NAME) {
      const v = hostHelpers.validateToolArguments(
        name,
        QUERY_RESULT_TOOL_DESCRIPTOR.inputSchema,
        rawInput ?? {},
      );
      if (!v.ok) return errRes(v.message);
      try {
        return resultGate.query(hostHelpers.parseQueryResultArgs(v.arguments));
      } catch (error) {
        return errRes(
          error instanceof McpResultGateError || error instanceof ProtocolError
            ? error.message
            : hostHelpers.messageOf(error),
        );
      }
    }
    const tool = currentTools.find((c) => c.name === name);
    if (tool === undefined) return errRes(`unknown tool: ${name}`);
    if (!hostHelpers.isToolPermitted(tool, options.acl))
      return errRes(`tool ${name} is not permitted for this session`);
    const v = hostHelpers.validateToolArguments(tool.name, tool.inputSchema, rawInput ?? {});
    if (!v.ok) return errRes(v.message);
    try {
      hostHelpers.assertSecretAcl(tool.name, v.arguments, options.acl);
      const output = await hostHelpers.invokeWithBudget(
        tool.name,
        () => tool.invoke(v.arguments),
        options.toolCallBudgetMs,
      );
      const passthrough = hostHelpers.passthroughContent(output);
      return passthrough !== null
        ? { content: passthrough }
        : resultGate.gate(tool.name, hostHelpers.toolText(output)).text;
    } catch (error) {
      return errRes(hostHelpers.messageOf(error));
    }
  };

  const makeHandler = (descriptor: McpToolDescriptor): HostTool['handler'] => {
    if (descriptor.name === MCP_SEARCH_TOOLS_NAME) {
      return async (input) => {
        const v = hostHelpers.validateToolArguments(
          MCP_SEARCH_TOOLS_NAME,
          MCP_SEARCH_TOOLS_DESCRIPTOR.inputSchema,
          input ?? {},
        );
        if (!v.ok) return errRes(v.message);
        const limit = typeof v.arguments.limit === 'number' ? v.arguments.limit : undefined;
        return JSON.stringify({
          matches: searchToolsBm25f(permittedOf(), String(v.arguments.query ?? ''), limit),
        });
      };
    }
    if (descriptor.name === MCP_CALL_TOOL_NAME) {
      return async (input) => {
        const v = hostHelpers.validateToolArguments(
          MCP_CALL_TOOL_NAME,
          MCP_CALL_TOOL_DESCRIPTOR.inputSchema,
          input ?? {},
        );
        if (!v.ok) return errRes(v.message);
        const target = String(v.arguments.name ?? '');
        if (target.trim() === '')
          return errRes(`${MCP_CALL_TOOL_NAME} requires a target tool name`);
        if (
          target === MCP_CALL_TOOL_NAME ||
          target === MCP_SEARCH_TOOLS_NAME ||
          target === MCP_EXECUTE_JS_NAME
        ) {
          return errRes(`cannot invoke meta-tool ${target} recursively`);
        }
        return executeHostTool(target, v.arguments.arguments ?? {});
      };
    }
    if (descriptor.name === MCP_EXECUTE_JS_NAME) {
      return async (input) => {
        if (!codeModeEnabledFor(permittedOf())) {
          return errRes(`unknown tool: ${MCP_EXECUTE_JS_NAME}`);
        }
        const v = hostHelpers.validateToolArguments(
          MCP_EXECUTE_JS_NAME,
          MCP_EXECUTE_JS_DESCRIPTOR.inputSchema,
          input ?? {},
        );
        if (!v.ok) return errRes(v.message);
        const timeoutMs =
          typeof v.arguments.timeoutMs === 'number' ? v.arguments.timeoutMs : undefined;
        return executeCodeModeScript({
          code: String(v.arguments.code ?? ''),
          ...(timeoutMs !== undefined ? { timeoutMs } : {}),
          getTools: () => currentTools,
          acl: options.acl,
          resultGate,
          toolCallBudgetMs: options.toolCallBudgetMs,
          options: options.codeMode,
        });
      };
    }
    return async (input) => executeHostTool(descriptor.name, input ?? {});
  };

  const buildOarTools = (): HostTool[] => {
    const permitted = permittedOf();
    return buildEconomyToolsList({
      permittedTools: permitted,
      clientName: options.clientName,
      ...(options.mcpLoadingTier !== undefined ? { mcpLoadingTier: options.mcpLoadingTier } : {}),
      economy: options.toolEconomy,
      queryResultTool: QUERY_RESULT_TOOL_DESCRIPTOR,
      hasStoredResults: resultGate.size > 0,
      ...(codeModeEnabledFor(permitted) ? { codeModeTool: MCP_EXECUTE_JS_DESCRIPTOR } : {}),
    }).map((d) => {
      const annotations = toOarAnnotations(d.annotations);
      return {
        name: d.name,
        ...(d.description !== undefined ? { description: d.description } : {}),
        inputSchema: d.inputSchema,
        ...(annotations !== undefined ? { annotations } : {}),
        ...(d._meta !== undefined ? { _meta: d._meta } : {}),
        handler: makeHandler(d),
      };
    });
  };

  const served = await serveMcpTools({
    name: serverName,
    tools: buildOarTools(),
    ...(options.instructions !== undefined && options.instructions.trim() !== ''
      ? { instructions: options.instructions }
      : {}),
  });
  const resources: HostResourcesInput = options.resources ?? CAIRN_BUILTIN_SKILL_RESOURCES;
  if (served.server.type !== 'http') {
    await served.close().catch(() => {});
    throw new Error('serveMcpTools did not return an http McpServer');
  }
  const facade = await startHttpMcpFacade({
    upstreamUrl: served.server.url,
    expectedAuthorization: served.server.headers?.Authorization,
    resources,
  });
  if (options.signal?.aborted) {
    await facade.close().catch(() => {});
    await served.close().catch(() => {});
    throw options.signal.reason instanceof Error
      ? options.signal.reason
      : new Error('http host-tools bridge aborted after open');
  }
  let closed = false;
  return {
    server: { ...served.server, url: facade.url },
    serverName,
    get tools() {
      return currentTools;
    },
    resources,
    async setTools(nextTools: readonly HostToolDefinition[]): Promise<void> {
      hostHelpers.describeTools(nextTools);
      currentTools = [...nextTools];
      if (!closed) served.setTools(buildOarTools());
    },
    resetOpenReadiness(): void {
      facade.resetOpenReadiness();
    },
    lastToolsListCompletedAt(): number | null {
      return facade.lastToolsListCompletedAt();
    },
    waitForToolsListReady(timeoutMs: number): Promise<number | null> {
      return facade.waitForToolsListReady(timeoutMs);
    },
    lastReadinessFailure(): string | null {
      return facade.lastReadinessFailure();
    },
    async close(): Promise<void> {
      if (closed) return;
      closed = true;
      await Promise.allSettled([facade.close(), served.close()]);
    },
  };
}
