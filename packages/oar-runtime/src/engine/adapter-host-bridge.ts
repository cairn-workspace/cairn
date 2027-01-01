import { acpToolCallBudgetMs, harnessMcpLoadingTier } from '@cairn/shared';
import type { McpServer, McpStartupStatus } from '../harnesses/runtimes.js';
import {
  buildCredentialFreeMcpServers,
  buildHostToolsBridgeMcpServer,
  type HostToolDefinition,
  type HostToolsBridge,
  type HttpHostToolsBridge,
  startHostToolsBridge,
  startHttpHostToolsBridge,
  supportsHttpMcpHostTools,
} from '../mcp/mcp.js';
import { CLAUDE_CODE_CLIENT_NAME } from '../mcp/mcp-tool-economy.js';
import { type LazyStdioMcp, lazyStdioMcp } from '../mcp/stdio-mcp-proxy.js';
import { CAIRN_BUILTIN_SKILL_INSTRUCTIONS } from '../prompt/skills/index.js';
import { CAIRN_WORKER_DELIVERY_INSTRUCTIONS } from './adapter-control.js';
import {
  filterConflictingStdioMcpServers,
  type OarWorkerAdapterOptions,
  type OarWorkerHostToolsLive,
  type OarWorkerRunInput,
} from './adapter-helpers.js';

export interface AdapterHostBridgeSetup {
  readonly mcpServers: McpServer[];
  readonly hostToolsBridge: HostToolsBridge | HttpHostToolsBridge | undefined;
  readonly stdioMcpServers: LazyStdioMcp[];
  readonly hostToolsCleanups: Array<() => Promise<void> | void>;
  readonly hasDeferredMcpTools: boolean;
}

export async function setupAdapterHostBridge(params: {
  readonly runtime: NonNullable<OarWorkerRunInput['runtime']>;
  readonly input: OarWorkerRunInput & { readonly cwd: string };
  readonly options: OarWorkerAdapterOptions;
  readonly getRunEpoch: () => number;
}): Promise<AdapterHostBridgeSetup> {
  const { runtime, input, options, getRunEpoch } = params;
  const mcpServers: McpServer[] = buildCredentialFreeMcpServers(options.mcpServers ?? []);
  let hostToolsBridge: HostToolsBridge | HttpHostToolsBridge | undefined;
  const stdioMcpServers: LazyStdioMcp[] = [];
  const hostToolsCleanups: Array<() => Promise<void> | void> = [];

  const bridgeOptions = options.hostToolsBridge;
  if (bridgeOptions === undefined) {
    return {
      mcpServers,
      hostToolsBridge,
      stdioMcpServers,
      hostToolsCleanups,
      hasDeferredMcpTools: false,
    };
  }

  let currentStdioTools: HostToolDefinition[] = [];
  const live: OarWorkerHostToolsLive = {
    runEpoch: getRunEpoch,
    isClosed: () => options.control?.closed === true,
    onSessionClosed: () => {
      void options.control?.stopClosed();
    },
    onDispose: (cleanup) => {
      hostToolsCleanups.push(cleanup);
    },
    getStdioMcpTools: () => currentStdioTools,
  };
  const baseTools = (await bridgeOptions.createTools?.(input, live)) ?? bridgeOptions.tools ?? [];
  const stdioSpecs =
    options.resolveStdioMcpServers !== undefined
      ? await options.resolveStdioMcpServers({
          sessionId: input.sessionId,
          runEpoch: input.runEpoch,
        })
      : [];
  const rawRuntimeKey =
    runtime === 'acp' && typeof input.model === 'string'
      ? (input.model.split('/')[0] ?? '')
      : runtime;
  const toolCallBudgetMs = acpToolCallBudgetMs(rawRuntimeKey);
  const allowedStdioSpecs = filterConflictingStdioMcpServers(baseTools, stdioSpecs);
  stdioMcpServers.push(
    ...allowedStdioSpecs.map((spec) =>
      lazyStdioMcp(spec, toolCallBudgetMs !== null ? { callTimeoutMs: toolCallBudgetMs } : {}),
    ),
  );
  const extraTools = stdioMcpServers.flatMap((server) => server.tools);
  currentStdioTools = extraTools;
  const hostTools = extraTools.length > 0 ? [...baseTools, ...extraTools] : baseTools;
  const bridgeInstructions =
    bridgeOptions.instructions ??
    `${CAIRN_BUILTIN_SKILL_INSTRUCTIONS}\n\n${CAIRN_WORKER_DELIVERY_INSTRUCTIONS}`;
  const bridgeAcl =
    input.secretNames !== undefined
      ? { acl: { allowedSecretNames: new Set(input.secretNames) } }
      : {};

  const mcpLoadingTier = harnessMcpLoadingTier(runtime);
  const hasDeferredMcpTools =
    hostTools.some((tool) => tool.alwaysLoad !== true) ||
    stdioMcpServers.some((server) => server.tools.length === 0);

  if (supportsHttpMcpHostTools(runtime) && bridgeOptions.forceStdioBridge !== true) {
    const httpBridge = await startHttpHostToolsBridge({
      tools: hostTools,
      instructions: bridgeInstructions,
      clientName: runtime === 'claude' ? CLAUDE_CODE_CLIENT_NAME : undefined,
      mcpLoadingTier,
      ...bridgeAcl,
      ...(toolCallBudgetMs !== null ? { toolCallBudgetMs } : {}),
      ...(bridgeOptions.serverName !== undefined ? { serverName: bridgeOptions.serverName } : {}),
    });
    hostToolsBridge = httpBridge;
    mcpServers.push(httpBridge.server);
  } else {
    const unixBridge = await startHostToolsBridge({
      directory: bridgeOptions.directory,
      sessionId: input.sessionId,
      tools: hostTools,
      instructions: bridgeInstructions,
      mcpLoadingTier,
      ...bridgeAcl,
      ...(toolCallBudgetMs !== null ? { toolCallBudgetMs } : {}),
      ...(bridgeOptions.serverName !== undefined ? { serverName: bridgeOptions.serverName } : {}),
    });
    hostToolsBridge = unixBridge;
    mcpServers.push(
      buildHostToolsBridgeMcpServer({
        runnerCommand: bridgeOptions.runnerCommand,
        ...(bridgeOptions.runnerArgs !== undefined ? { runnerArgs: bridgeOptions.runnerArgs } : {}),
        socketPath: unixBridge.socketPath,
        ...(bridgeOptions.serverName !== undefined ? { name: bridgeOptions.serverName } : {}),
      }),
    );
  }

  const bridge = hostToolsBridge;
  const uncataloged = stdioMcpServers.filter((server) => server.tools.length === 0);
  if (uncataloged.length > 0) {
    void Promise.allSettled(uncataloged.map((server) => server.discover())).then((results) => {
      const failed = new Map<string, McpStartupStatus>();
      const discovered: HostToolDefinition[] = [];
      results.forEach((result, index) => {
        if (result.status === 'fulfilled') discovered.push(...result.value);
        else failed.set(uncataloged[index]?.slug ?? 'unknown', 'failed');
      });
      if (failed.size > 0) options.onMcpStartupFailure?.(failed);
      if (discovered.length > 0) {
        currentStdioTools = [...currentStdioTools, ...discovered];
        void bridge.setTools([...hostTools, ...discovered]).catch(() => {});
      }
    });
  }

  return { mcpServers, hostToolsBridge, stdioMcpServers, hostToolsCleanups, hasDeferredMcpTools };
}
