import { createHash, randomBytes } from 'node:crypto';
import { lstatSync, unlinkSync } from 'node:fs';
import { createServer, type Server as NetServer, type Socket } from 'node:net';
import { isAbsolute, join } from 'node:path';
import type { HarnessMcpLoadingTier, HarnessRuntime } from '@cairn/shared';
import { chmodPosixSync } from '@cairn/shared/posix-fs';
import type { JSONRPCMessage, Transport } from '@modelcontextprotocol/server';
import {
  ProtocolError,
  ProtocolErrorCode,
  ReadBuffer,
  Server,
  serializeMessage,
} from '@modelcontextprotocol/server';
import {
  CAIRN_BUILTIN_SKILL_INSTRUCTIONS,
  CAIRN_BUILTIN_SKILL_RESOURCES,
} from '../prompt/skills/index.js';
import {
  type CodeModeOptions,
  executeCodeModeScript,
  MCP_EXECUTE_JS_DESCRIPTOR,
  MCP_EXECUTE_JS_NAME,
  shouldEnableCodeModeForTools,
} from './mcp-codemode.js';
import {
  assertSecretAcl,
  describeTools,
  HOST_TOOLS_BRIDGE_NAME,
  HOST_TOOLS_BRIDGE_VERSION,
  type HostResourceDefinition,
  type HostToolContentBlock,
  type HostToolDefinition,
  type HostToolsSessionAcl,
  invokeWithBudget,
  isToolPermitted,
  messageOf,
  parseQueryResultArgs,
  passthroughContent,
  toolText,
  validateToolArguments,
} from './mcp-host-helpers.js';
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
  searchToolsBm25f,
  type ToolEconomyOptions,
} from './mcp-tool-economy.js';
import { ensurePrivateDir } from './private-fs.js';

export type { CodeModeOptions } from './mcp-codemode.js';
export type {
  HostResourceDefinition,
  HostToolDefinition,
  HostToolsSessionAcl,
} from './mcp-host-helpers.js';
export type {
  HttpHostToolsBridge,
  StartHttpHostToolsBridgeOptions,
} from './mcp-http-bridge.js';
export { startHttpHostToolsBridge } from './mcp-http-bridge.js';

export interface CredentialFreeMcpServerSpec {
  readonly name: string;
  readonly command: string;
  readonly args?: readonly string[];
  readonly origin?: 'hostTools';
}

const CREDENTIAL_FLAG = /^--(?:token|api[-_]?key|password|secret|auth(?:orization)?)(?:=|$)/i;
const CREDENTIAL_VALUE =
  /(?:\bsk-[A-Za-z0-9_-]{8,}|Bearer\s+[A-Za-z0-9._~-]{8,}|(?:api[_-]?key|token|password|secret)\s*=\s*\S+)/i;
const FORBIDDEN_CONFIG_KEYS = ['env', 'headers', 'type', 'url'] as const;

function assertCredentialFreeValue(label: string, value: string): void {
  if (CREDENTIAL_FLAG.test(value) || CREDENTIAL_VALUE.test(value)) {
    throw new Error(`${label} looks like a credential; credential-free MCP config cannot carry it`);
  }
}

/**
 * Scaffold for the AGY-safe MCP shape measured in the OAR probe: stdio entries
 * whose runtime-visible config carries only routing facts, never env or headers.
 */
export interface CredentialFreeStdioMcpServer {
  readonly name: string;
  readonly command: string;
  readonly args?: readonly string[];
  readonly origin?: 'hostTools';
  readonly env?: never;
  readonly headers?: never;
  readonly type?: never;
  readonly url?: never;
}

export function buildCredentialFreeMcpServers(
  specs: readonly CredentialFreeMcpServerSpec[],
): CredentialFreeStdioMcpServer[] {
  return specs.map((spec) => {
    for (const key of FORBIDDEN_CONFIG_KEYS) {
      if (Object.hasOwn(spec, key) || key in spec) {
        throw new Error(`credential-free MCP config cannot carry ${key}`);
      }
    }
    if (spec.name.trim() === '') throw new Error('credential-free MCP config requires a name');
    if (spec.command.trim() === '') {
      throw new Error(`credential-free MCP server ${spec.name} requires a command`);
    }
    assertCredentialFreeValue(`MCP server ${spec.name} command`, spec.command);
    const args = [...(spec.args ?? [])];
    for (const arg of args) assertCredentialFreeValue(`MCP server ${spec.name} argument`, arg);
    return {
      name: spec.name,
      command: spec.command,
      ...(args.length > 0 ? { args } : {}),
      ...(spec.origin !== undefined ? { origin: spec.origin } : {}),
    };
  });
}

export interface SetHostToolsOptions {
  readonly waitForToolsListMs?: number;
}

export interface HostToolsBridge {
  readonly socketPath: string;
  readonly serverName: string;
  readonly tools: readonly HostToolDefinition[];
  readonly resources:
    | readonly HostResourceDefinition[]
    | (() => readonly HostResourceDefinition[] | Promise<readonly HostResourceDefinition[]>);
  setTools(nextTools: readonly HostToolDefinition[], options?: SetHostToolsOptions): Promise<void>;
  resetOpenReadiness?(): void;
  lastToolsListCompletedAt?(): number | null;
  waitForToolsListReady?(timeoutMs: number): Promise<number | null>;
  lastReadinessFailure?(): string | null;
  close(): Promise<void>;
}

/**
 * Runtimes whose OAR adapters natively accept `serveMcpTools()` HTTP MCP servers on 127.0.0.1.
 * Runtimes that reject HTTP MCP or bearer headers (antigravity, cursor) stay on the
 * Unix-socket stdio bridge.
 */
export type PlainTextMcpConfigRuntime = 'antigravity';

const HTTP_MCP_HOST_TOOLS_RUNTIME_LIST = [
  'claude',
  'codex',
  'opencode',
  'pi',
] as const satisfies readonly Exclude<HarnessRuntime, PlainTextMcpConfigRuntime>[];

export type HttpMcpHostToolsRuntime = Exclude<
  (typeof HTTP_MCP_HOST_TOOLS_RUNTIME_LIST)[number],
  PlainTextMcpConfigRuntime
>;

const HTTP_MCP_HOST_TOOLS_RUNTIMES = new Set<string>(HTTP_MCP_HOST_TOOLS_RUNTIME_LIST);

export function supportsHttpMcpHostTools(runtime: string): runtime is HttpMcpHostToolsRuntime {
  return HTTP_MCP_HOST_TOOLS_RUNTIMES.has(runtime);
}

export interface StartHostToolsBridgeOptions {
  /** Runner-private directory; created and enforced as mode 0700. */
  readonly directory: string;
  readonly sessionId: string;
  readonly tools: readonly HostToolDefinition[];
  readonly resources?:
    | readonly HostResourceDefinition[]
    | (() => readonly HostResourceDefinition[] | Promise<readonly HostResourceDefinition[]>);
  readonly instructions?: string;
  readonly serverName?: string;
  readonly mcpLoadingTier?: HarnessMcpLoadingTier;
  readonly acl?: HostToolsSessionAcl;
  readonly toolEconomy?: ToolEconomyOptions;
  readonly codeMode?: CodeModeOptions;
  readonly signal?: AbortSignal;
  readonly toolCallBudgetMs?: number | null;
  readonly toolsListDelayMs?: number;
}

export interface HostToolsBridgeMcpServerOptions {
  /** Runner executable the runtime spawns, e.g. `cairn`. */
  readonly runnerCommand: string;
  /** Arguments before the fixed `--socket <path>` pair; defaults to `["mcp-bridge"]`. */
  readonly runnerArgs?: readonly string[];
  /** Absolute path of the 0600 Unix socket the runner opened. */
  readonly socketPath: string;
  readonly name?: string;
}

/** Adapts an accepted Unix socket to the official MCP SDK `Transport` interface. */
class UnixSocketServerTransport implements Transport {
  private readonly readBuffer = new ReadBuffer();
  private started = false;
  private closed = false;
  onclose?: () => void;
  onerror?: (error: Error) => void;
  onmessage?: (message: JSONRPCMessage) => void;

  private readonly socket: Socket;

  constructor(socket: Socket) {
    this.socket = socket;
  }

  async start(): Promise<void> {
    if (this.started) return;
    this.started = true;
    this.socket.on('data', (chunk: Buffer) => {
      this.readBuffer.append(chunk);
      for (;;) {
        try {
          const message = this.readBuffer.readMessage();
          if (message === null) break;
          this.onmessage?.(message);
        } catch (error) {
          this.onerror?.(error instanceof Error ? error : new Error(String(error)));
          break;
        }
      }
    });
    this.socket.on('error', (error) => {
      this.onerror?.(error instanceof Error ? error : new Error(String(error)));
    });
    this.socket.on('close', () => {
      if (this.closed) return;
      this.closed = true;
      this.onclose?.();
    });
  }

  async send(message: JSONRPCMessage): Promise<void> {
    if (this.socket.destroyed || !this.socket.writable) return;
    await new Promise<void>((resolve, reject) => {
      this.socket.write(serializeMessage(message), (error) => {
        if (error !== undefined && error !== null) reject(error);
        else resolve();
      });
    });
  }

  async close(): Promise<void> {
    if (this.closed) return;
    this.closed = true;
    this.readBuffer.clear();
    if (!this.socket.destroyed) this.socket.destroy();
    this.onclose?.();
  }
}

interface HostToolSnapshot {
  readonly tools: readonly HostToolDefinition[];
  readonly byName: ReadonlyMap<string, HostToolDefinition>;
}

function buildHostToolSnapshot(tools: readonly HostToolDefinition[]): HostToolSnapshot {
  describeTools(tools);
  const frozenTools = Object.freeze([...tools]);
  const byName = new Map<string, HostToolDefinition>();
  for (const tool of frozenTools) byName.set(tool.name, tool);
  return { tools: frozenTools, byName };
}

function createSessionMcpServer(
  serverName: string,
  getSnapshot: () => HostToolSnapshot,
  acl: HostToolsSessionAcl | undefined,
  resources:
    | readonly HostResourceDefinition[]
    | (() => readonly HostResourceDefinition[] | Promise<readonly HostResourceDefinition[]>),
  instructions: string | undefined,
  toolEconomy: ToolEconomyOptions | undefined,
  codeMode: CodeModeOptions | undefined,
  resultGate: McpResultGate,
  toolCallBudgetMs?: number | null,
  mcpLoadingTier?: HarnessMcpLoadingTier,
  onToolsListCompleted?: (at: number) => void,
  toolsListDelayMs?: number,
): Server {
  const getTools = () => getSnapshot().tools;
  const permittedOf = () => getTools().filter((tool) => isToolPermitted(tool, acl));
  const codeModeEnabledFor = (tools: readonly HostToolDefinition[]) =>
    shouldEnableCodeModeForTools(codeMode, tools);
  const isDynamicResources = typeof resources === 'function';
  const staticResources = isDynamicResources ? [] : resources;
  const hasResources = isDynamicResources || staticResources.length > 0;
  const server = new Server(
    { name: serverName, version: HOST_TOOLS_BRIDGE_VERSION },
    {
      capabilities: {
        tools: { listChanged: true },
        ...(hasResources ? { resources: { listChanged: false } } : {}),
      },
      ...(instructions !== undefined && instructions.trim() !== '' ? { instructions } : {}),
    },
  );

  if (hasResources) {
    server.setRequestHandler('resources/list', async () => {
      const resList =
        typeof resources === 'function' ? await Promise.resolve(resources()) : resources;
      return {
        resources: resList.map(({ uri, name, description, mimeType }) => ({
          uri,
          name,
          ...(description !== undefined ? { description } : {}),
          ...(mimeType !== undefined ? { mimeType } : {}),
        })),
      };
    });

    server.setRequestHandler('resources/templates/list', () => ({ resourceTemplates: [] }));

    server.setRequestHandler('resources/read', async (request) => {
      const uri = request.params.uri;
      if (typeof uri !== 'string' || uri.trim() === '') {
        throw new ProtocolError(
          ProtocolErrorCode.InvalidParams,
          'resources/read requires a resource uri',
        );
      }
      const resList =
        typeof resources === 'function' ? await Promise.resolve(resources()) : resources;
      const resource = resList.find((candidate) => candidate.uri === uri);
      if (resource === undefined) {
        throw new ProtocolError(ProtocolErrorCode.InvalidParams, `unknown resource: ${uri}`);
      }
      return {
        contents: [
          {
            uri: resource.uri,
            ...(resource.mimeType !== undefined ? { mimeType: resource.mimeType } : {}),
            text: resource.text,
          },
        ],
      };
    });
  }

  server.setRequestHandler('tools/list', async () => {
    const envDelay = Number(process.env.CAIRN_TEST_HOST_TOOLS_LIST_DELAY_MS ?? '0');
    const delayMs =
      toolsListDelayMs !== undefined && toolsListDelayMs > 0
        ? toolsListDelayMs
        : Number.isFinite(envDelay) && envDelay > 0
          ? envDelay
          : 0;
    if (delayMs > 0) {
      await new Promise((resolve) => setTimeout(resolve, delayMs));
    }
    const permitted = permittedOf();
    const tools = buildEconomyToolsList({
      permittedTools: permitted,
      clientName: server.getClientVersion()?.name,
      ...(mcpLoadingTier !== undefined ? { mcpLoadingTier } : {}),
      economy: toolEconomy,
      queryResultTool: QUERY_RESULT_TOOL_DESCRIPTOR,
      hasStoredResults: resultGate.size > 0,
      ...(codeModeEnabledFor(permitted) ? { codeModeTool: MCP_EXECUTE_JS_DESCRIPTOR } : {}),
    });
    onToolsListCompleted?.(Date.now());
    return { tools };
  });

  const executeHostTool = async (
    name: string,
    rawArguments: unknown,
  ): Promise<{ content: HostToolContentBlock[]; isError?: boolean }> => {
    if (name === QUERY_RESULT_TOOL_NAME) {
      const validated = validateToolArguments(
        QUERY_RESULT_TOOL_NAME,
        QUERY_RESULT_TOOL_DESCRIPTOR.inputSchema,
        rawArguments ?? {},
      );
      if (!validated.ok) {
        throw new ProtocolError(ProtocolErrorCode.InvalidParams, validated.message);
      }
      const queryArgs = parseQueryResultArgs(validated.arguments);
      try {
        const output = resultGate.query(queryArgs);
        return { content: [{ type: 'text', text: output }] };
      } catch (error) {
        if (error instanceof McpResultGateError) {
          throw new ProtocolError(ProtocolErrorCode.InvalidParams, error.message);
        }
        throw error;
      }
    }

    const tool = getSnapshot().byName.get(name);
    if (tool === undefined) {
      throw new ProtocolError(ProtocolErrorCode.InvalidParams, `unknown tool: ${name}`);
    }
    if (!isToolPermitted(tool, acl)) {
      throw new ProtocolError(
        ProtocolErrorCode.InvalidParams,
        `tool ${name} is not permitted for this session`,
      );
    }
    const validated = validateToolArguments(tool.name, tool.inputSchema, rawArguments ?? {});
    if (!validated.ok) {
      throw new ProtocolError(ProtocolErrorCode.InvalidParams, validated.message);
    }
    assertSecretAcl(tool.name, validated.arguments, acl);
    try {
      const output = await invokeWithBudget(
        tool.name,
        () => tool.invoke(validated.arguments),
        toolCallBudgetMs,
      );
      const passthrough = passthroughContent(output);
      if (passthrough !== null) return { content: passthrough };
      const text = toolText(output);
      const gated = resultGate.gate(tool.name, text);
      return { content: [{ type: 'text', text: gated.text }] };
    } catch (error) {
      if (error instanceof ProtocolError) throw error;
      return {
        content: [{ type: 'text', text: messageOf(error) }],
        isError: true,
      };
    }
  };

  server.setRequestHandler('tools/call', async (request) => {
    const name = request.params.name;
    if (typeof name !== 'string' || name.trim() === '') {
      throw new ProtocolError(ProtocolErrorCode.InvalidParams, 'tools/call requires a tool name');
    }

    if (name === MCP_SEARCH_TOOLS_NAME) {
      const validated = validateToolArguments(
        MCP_SEARCH_TOOLS_NAME,
        MCP_SEARCH_TOOLS_DESCRIPTOR.inputSchema,
        request.params.arguments ?? {},
      );
      if (!validated.ok) {
        throw new ProtocolError(ProtocolErrorCode.InvalidParams, validated.message);
      }
      const query = String(validated.arguments.query ?? '');
      const limit =
        typeof validated.arguments.limit === 'number' ? validated.arguments.limit : undefined;
      const matches = searchToolsBm25f(permittedOf(), query, limit);
      return { content: [{ type: 'text', text: JSON.stringify({ matches }) }] };
    }

    if (name === MCP_CALL_TOOL_NAME) {
      const validated = validateToolArguments(
        MCP_CALL_TOOL_NAME,
        MCP_CALL_TOOL_DESCRIPTOR.inputSchema,
        request.params.arguments ?? {},
      );
      if (!validated.ok) {
        throw new ProtocolError(ProtocolErrorCode.InvalidParams, validated.message);
      }
      const targetName = String(validated.arguments.name ?? '');
      if (targetName.trim() === '') {
        throw new ProtocolError(
          ProtocolErrorCode.InvalidParams,
          `${MCP_CALL_TOOL_NAME} requires a target tool name`,
        );
      }
      if (
        targetName === MCP_CALL_TOOL_NAME ||
        targetName === MCP_SEARCH_TOOLS_NAME ||
        targetName === MCP_EXECUTE_JS_NAME
      ) {
        throw new ProtocolError(
          ProtocolErrorCode.InvalidParams,
          `cannot invoke meta-tool ${targetName} recursively`,
        );
      }
      return executeHostTool(targetName, validated.arguments.arguments ?? {});
    }

    if (name === MCP_EXECUTE_JS_NAME) {
      if (!codeModeEnabledFor(permittedOf())) {
        throw new ProtocolError(ProtocolErrorCode.InvalidParams, `unknown tool: ${name}`);
      }
      const validated = validateToolArguments(
        MCP_EXECUTE_JS_NAME,
        MCP_EXECUTE_JS_DESCRIPTOR.inputSchema,
        request.params.arguments ?? {},
      );
      if (!validated.ok) {
        throw new ProtocolError(ProtocolErrorCode.InvalidParams, validated.message);
      }
      const code = String(validated.arguments.code ?? '');
      const timeoutMs =
        typeof validated.arguments.timeoutMs === 'number'
          ? validated.arguments.timeoutMs
          : undefined;
      return executeCodeModeScript({
        code,
        ...(timeoutMs !== undefined ? { timeoutMs } : {}),
        getTools,
        acl,
        resultGate,
        toolCallBudgetMs,
        options: codeMode,
      });
    }

    return executeHostTool(name, request.params.arguments ?? {});
  });

  return server;
}

const MAX_UNIX_SOCKET_PATH_BYTES = process.platform === 'darwin' ? 103 : 107;
const CONFIGURED_SOCKET_PATH_LIMIT_BYTES = 100;
const WINDOWS_NAMED_PIPE_RE = /^\\\\[.?]\\pipe\\[^\\/\0]+$/i;

export function isWindowsNamedPipePath(socketPath: string): boolean {
  return WINDOWS_NAMED_PIPE_RE.test(socketPath);
}

export function hostToolsFallbackSocketPath(
  directory: string,
  sessionId: string,
  platform: NodeJS.Platform = process.platform,
): string {
  const hash = createHash('sha256')
    .update(directory)
    .update('\0')
    .update(sessionId)
    .digest('hex')
    .slice(0, 16);
  if (platform === 'win32') {
    return `\\\\.\\pipe\\cairn-mcp-${hash}`;
  }
  return join('/tmp', `cairn-mcp-${hash}.sock`);
}

export function resolveHostToolsSocketLocation(
  directory: string,
  sessionId: string,
  platform: NodeJS.Platform = process.platform,
): {
  readonly socketDir: string | undefined;
  readonly socketPath: string;
} {
  if (platform === 'win32') {
    const basePipe = hostToolsFallbackSocketPath(directory, sessionId, 'win32');
    const nonce = randomBytes(6).toString('hex');
    return {
      socketDir: undefined,
      socketPath: `${basePipe}-${nonce}`,
    };
  }
  const fileName = `s-${randomBytes(6).toString('hex')}.sock`;
  const configuredPath = join(directory, fileName);
  if (Buffer.byteLength(configuredPath) <= CONFIGURED_SOCKET_PATH_LIMIT_BYTES) {
    return { socketDir: directory, socketPath: configuredPath };
  }
  const socketPath = hostToolsFallbackSocketPath(directory, sessionId, platform);
  if (Buffer.byteLength(socketPath) <= MAX_UNIX_SOCKET_PATH_BYTES) {
    return { socketDir: undefined, socketPath };
  }
  throw new Error(
    `host-tools socket path exceeds ${MAX_UNIX_SOCKET_PATH_BYTES} bytes (${Buffer.byteLength(socketPath)})`,
  );
}

function removeStaleSocket(socketPath: string): void {
  try {
    if (!lstatSync(socketPath).isSocket()) {
      throw new Error(`refusing to replace a non-socket path: ${socketPath}`);
    }
    unlinkSync(socketPath);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return;
    throw error;
  }
}

/**
 * Opens the host-private host-tools channel backed by the official MCP SDK `Server`.
 * The normal path is a `s-<nonce>.sock` Unix socket inside a `0700` directory; the
 * mandated long-path fallback is a direct `/tmp/cairn-mcp-<hash>.sock`. In both
 * cases the socket is chmod `0600` and filesystem permissions + session ACLs are the
 * only access-control boundary, so no bearer token ever reaches MCP config, argv, or
 * the runtime's inherited environment.
 */
export async function startHostToolsBridge(
  options: StartHostToolsBridgeOptions,
): Promise<HostToolsBridge> {
  if (options.signal?.aborted) {
    throw options.signal.reason instanceof Error
      ? options.signal.reason
      : new Error('host-tools bridge aborted before open');
  }
  let currentSnapshot = buildHostToolSnapshot(options.tools);
  const serverName = options.serverName ?? HOST_TOOLS_BRIDGE_NAME;
  const resourcesOpt = options.resources ?? CAIRN_BUILTIN_SKILL_RESOURCES;
  const hasResCap = typeof resourcesOpt === 'function' ? true : resourcesOpt.length > 0;
  const baseInstructions =
    options.instructions ?? (hasResCap ? CAIRN_BUILTIN_SKILL_INSTRUCTIONS : undefined);
  const inlineToolLines: string[] = [];
  if (options.tools.some((tool) => tool.name === 'ask_user')) {
    inlineToolLines.push(
      'ask_user({ questions: [{ header, question, options: [{ label, description?, recommended? }], multiSelect? }], attachmentIds? })',
    );
  }
  if (options.tools.some((tool) => tool.name === 'attach_file')) {
    inlineToolLines.push('attach_file({ path, label? })');
  }
  const instructions =
    inlineToolLines.length > 0
      ? [baseInstructions, `Core host tools: ${inlineToolLines.join('; ')}`]
          .filter((part): part is string => part !== undefined && part.trim() !== '')
          .join('\n')
      : baseInstructions;
  const { socketDir, socketPath } = resolveHostToolsSocketLocation(
    options.directory,
    options.sessionId,
  );
  const isNamedPipe = isWindowsNamedPipePath(socketPath);
  if (socketDir !== undefined) ensurePrivateDir(socketDir);
  if (!isNamedPipe) removeStaleSocket(socketPath);

  const activeServers = new Set<Server>();
  const connections = new Set<Socket>();
  const resultGate = new McpResultGate();
  let toolsListCompletedAt: number | null = null;
  let lastFailureReason: string | null = null;
  let toolsListSeq = 0;
  const toolsListWaiters = new Set<{ readonly targetSeq: number; readonly resolve: () => void }>();
  const flushToolsListWaiters = (force = false): void => {
    for (const waiter of [...toolsListWaiters]) {
      if (force || toolsListSeq >= waiter.targetSeq) {
        toolsListWaiters.delete(waiter);
        waiter.resolve();
      }
    }
  };
  const server: NetServer = createServer((socket) => {
    connections.add(socket);
    const transport = new UnixSocketServerTransport(socket);
    const mcpServer = createSessionMcpServer(
      serverName,
      () => currentSnapshot,
      options.acl,
      resourcesOpt,
      instructions,
      options.toolEconomy,
      options.codeMode,
      resultGate,
      options.toolCallBudgetMs,
      options.mcpLoadingTier,
      (at) => {
        toolsListCompletedAt = at;
        toolsListSeq += 1;
        flushToolsListWaiters(false);
      },
      options.toolsListDelayMs,
    );
    activeServers.add(mcpServer);
    socket.on('close', () => {
      connections.delete(socket);
      activeServers.delete(mcpServer);
      void mcpServer.close().catch(() => {});
    });
    socket.on('error', () => socket.destroy());
    void mcpServer.connect(transport).catch(() => socket.destroy());
  });

  const cleanupMidOpen = async (): Promise<void> => {
    flushToolsListWaiters(true);
    for (const mcpServer of activeServers) await mcpServer.close().catch(() => {});
    activeServers.clear();
    for (const socket of connections) socket.destroy();
    if (server.listening) {
      await new Promise<void>((resolve) => server.close(() => resolve()));
    } else {
      server.close();
    }
    if (!isNamedPipe) {
      try {
        unlinkSync(socketPath);
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
      }
    }
  };

  try {
    await new Promise<void>((resolve, reject) => {
      const cleanupListeners = (): void => {
        server.off('error', onError);
        server.off('listening', onListening);
        options.signal?.removeEventListener('abort', onAbort);
      };
      const onError = (error: Error): void => {
        cleanupListeners();
        reject(error);
      };
      const onListening = (): void => {
        cleanupListeners();
        resolve();
      };
      const onAbort = (): void => {
        cleanupListeners();
        reject(
          options.signal?.reason instanceof Error
            ? options.signal.reason
            : new Error('host-tools bridge aborted while opening'),
        );
      };
      server.once('error', onError);
      server.once('listening', onListening);
      options.signal?.addEventListener('abort', onAbort, { once: true });
      server.listen(socketPath);
    });
    if (options.signal?.aborted) {
      throw options.signal.reason instanceof Error
        ? options.signal.reason
        : new Error('host-tools bridge aborted after listen');
    }
    if (!isNamedPipe) chmodPosixSync(socketPath, 0o600);
  } catch (error) {
    await cleanupMidOpen().catch(() => {});
    throw error;
  }

  let closed = false;
  return {
    socketPath,
    serverName,
    get tools() {
      return currentSnapshot.tools;
    },
    resources: resourcesOpt,
    async setTools(
      nextTools: readonly HostToolDefinition[],
      setOptions?: SetHostToolsOptions,
    ): Promise<void> {
      const nextSnapshot = buildHostToolSnapshot(nextTools);
      const targetSeq = toolsListSeq + 1;
      currentSnapshot = nextSnapshot;
      if (closed) return;
      const servers = [...activeServers];
      if (servers.length === 0) return;
      const waitMs = setOptions?.waitForToolsListMs ?? 0;
      let waitPromise: Promise<void> | undefined;
      let timer: ReturnType<typeof setTimeout> | undefined;
      let waiterEntry: { readonly targetSeq: number; readonly resolve: () => void } | undefined;
      if (Number.isFinite(waitMs) && waitMs > 0) {
        waitPromise = new Promise<void>((resolve) => {
          const done = () => {
            if (timer !== undefined) {
              clearTimeout(timer);
              timer = undefined;
            }
            if (waiterEntry !== undefined) {
              toolsListWaiters.delete(waiterEntry);
              waiterEntry = undefined;
            }
            resolve();
          };
          waiterEntry = { targetSeq, resolve: done };
          toolsListWaiters.add(waiterEntry);
          timer = setTimeout(done, waitMs);
          timer.unref?.();
        });
      }
      await Promise.allSettled(servers.map((srv) => srv.sendToolListChanged()));
      if (waitPromise !== undefined && !closed && toolsListSeq < targetSeq) {
        await waitPromise;
      } else if (waiterEntry !== undefined) {
        if (timer !== undefined) clearTimeout(timer);
        toolsListWaiters.delete(waiterEntry);
      }
    },
    resetOpenReadiness(): void {
      toolsListCompletedAt = null;
      lastFailureReason = null;
    },
    lastToolsListCompletedAt(): number | null {
      return toolsListCompletedAt;
    },
    waitForToolsListReady(timeoutMs: number): Promise<number | null> {
      if (toolsListCompletedAt !== null) return Promise.resolve(toolsListCompletedAt);
      if (closed || timeoutMs <= 0) return Promise.resolve(null);
      const targetSeq = toolsListSeq + 1;
      return new Promise<number | null>((resolve) => {
        let settled = false;
        let timer: ReturnType<typeof setTimeout> | undefined;
        const finish = (): void => {
          if (settled) return;
          settled = true;
          if (timer !== undefined) clearTimeout(timer);
          toolsListWaiters.delete(waiter);
          resolve(toolsListCompletedAt);
        };
        const waiter = { targetSeq, resolve: finish };
        toolsListWaiters.add(waiter);
        timer = setTimeout(finish, timeoutMs);
        timer.unref?.();
      });
    },
    lastReadinessFailure(): string | null {
      return lastFailureReason;
    },
    async close(): Promise<void> {
      if (closed) return;
      closed = true;
      await cleanupMidOpen();
    },
  };
}

/**
 * Builds the stdio entry AGY sees: `runner mcp-bridge --socket <path>`. The
 * socket path is only a routing fact; credentials live in neither config nor
 * argv, and the builder refuses a prefix that carries any.
 */
export function buildHostToolsBridgeMcpServer(
  options: HostToolsBridgeMcpServerOptions,
): CredentialFreeStdioMcpServer {
  if (!isAbsolute(options.socketPath) && !isWindowsNamedPipePath(options.socketPath)) {
    throw new Error('the host-tools bridge socket path must be absolute');
  }
  const [server] = buildCredentialFreeMcpServers([
    {
      name: options.name ?? HOST_TOOLS_BRIDGE_NAME,
      command: options.runnerCommand,
      args: [...(options.runnerArgs ?? ['mcp-bridge']), '--socket', options.socketPath],
      origin: 'hostTools',
    },
  ]);
  if (server === undefined) throw new Error('failed to build the host-tools bridge MCP server');
  return server;
}
