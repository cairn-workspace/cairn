import { createHash, randomBytes } from 'node:crypto';
import { lstatSync, unlinkSync } from 'node:fs';
import { createServer, type Server as NetServer, type Socket } from 'node:net';
import { isAbsolute, join } from 'node:path';
import type { McpServer } from '@botiverse/oar';
import {
  type HostTool,
  type HostToolResult,
  type ServedMcpTools,
  serveMcpTools,
} from '@botiverse/oar/mcp';
import { chmodPosixSync } from '@cairn/shared/posix-fs';
import type { JSONRPCMessage, ToolAnnotations, Transport } from '@modelcontextprotocol/server';
import {
  ProtocolError,
  ProtocolErrorCode,
  ReadBuffer,
  Server,
  serializeMessage,
} from '@modelcontextprotocol/server';
import {
  McpResultGate,
  McpResultGateError,
  QUERY_RESULT_TOOL_DESCRIPTOR,
  QUERY_RESULT_TOOL_NAME,
  type QueryResultArgs,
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
import {
  CAIRN_BUILTIN_SKILL_INSTRUCTIONS,
  CAIRN_BUILTIN_SKILL_RESOURCES,
  CAIRN_MCP_SERVER_NAME,
} from './skills/index.js';

export interface CredentialFreeMcpServerSpec {
  readonly name: string;
  readonly command: string;
  readonly args?: readonly string[];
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
export function buildCredentialFreeMcpServers(
  specs: readonly CredentialFreeMcpServerSpec[],
): McpServer[] {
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
    };
  });
}

export interface HostToolDefinition {
  readonly name: string;
  readonly description?: string;
  /** JSON Schema object the bridge validates a call's arguments against. */
  readonly inputSchema: Readonly<Record<string, unknown>>;
  readonly annotations?: ToolAnnotations;
  /** When true, Claude Code keeps this tool loaded (`anthropic/alwaysLoad`) and non-Claude deferred mode keeps it in `tools/list`. */
  readonly alwaysLoad?: boolean;
  readonly invoke: (arguments_: Readonly<Record<string, unknown>>) => unknown | Promise<unknown>;
}

export interface HostResourceDefinition {
  readonly uri: string;
  readonly name: string;
  readonly description?: string;
  readonly mimeType?: string;
  readonly text: string;
}

export interface HostToolsSessionAcl {
  /** When set, only tools whose names appear in this set are listed and callable. */
  readonly allowedTools?: ReadonlySet<string>;
  /** When true, only tools with `annotations.readOnlyHint === true` are listed and callable. */
  readonly readOnly?: boolean;
  /** When set, `get_secret` calls are restricted to secret names in this set. */
  readonly allowedSecretNames?: ReadonlySet<string>;
}

export interface HostToolsBridge {
  readonly socketPath: string;
  readonly serverName: string;
  readonly tools: readonly HostToolDefinition[];
  readonly resources:
    | readonly HostResourceDefinition[]
    | (() => readonly HostResourceDefinition[] | Promise<readonly HostResourceDefinition[]>);
  setTools(nextTools: readonly HostToolDefinition[]): Promise<void>;
  close(): Promise<void>;
}

/**
 * Runtimes whose OAR adapters natively accept `serveMcpTools()` HTTP MCP servers on 127.0.0.1.
 * Runtimes that reject HTTP MCP or bearer headers (antigravity, cursor, pi-durable) stay on the
 * Unix-socket stdio bridge.
 */
const HTTP_MCP_HOST_TOOLS_RUNTIMES = new Set<string>(['claude', 'codex', 'opencode', 'pi']);

export function supportsHttpMcpHostTools(runtime: string): boolean {
  return HTTP_MCP_HOST_TOOLS_RUNTIMES.has(runtime);
}

export interface HttpHostToolsBridge {
  readonly server: McpServer;
  readonly serverName: string;
  readonly tools: readonly HostToolDefinition[];
  setTools(nextTools: readonly HostToolDefinition[]): Promise<void>;
  close(): Promise<void>;
}

export interface StartHttpHostToolsBridgeOptions {
  readonly tools: readonly HostToolDefinition[];
  readonly instructions?: string;
  readonly serverName?: string;
  readonly acl?: HostToolsSessionAcl;
  readonly signal?: AbortSignal;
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
  readonly acl?: HostToolsSessionAcl;
  readonly toolEconomy?: ToolEconomyOptions;
  readonly signal?: AbortSignal;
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

const HOST_TOOLS_BRIDGE_NAME = CAIRN_MCP_SERVER_NAME;
const HOST_TOOLS_BRIDGE_VERSION = '0.1.0';

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function messageOf(error: unknown): string {
  return error instanceof Error && error.message.trim() !== '' ? error.message : String(error);
}

function toolText(value: unknown): string {
  if (typeof value === 'string') return value;
  if (value === undefined) return '';
  try {
    return JSON.stringify(value);
  } catch {
    return String(value);
  }
}

type HostToolContentBlock =
  | { type: 'text'; text: string }
  | { type: 'image'; data: string; mimeType: string };

/**
 * A host tool may return `{ __mcpContent: [...] }` to emit MCP content blocks
 * (for example a text summary plus an image) instead of one JSON text block.
 * Only text and image blocks are passed through; anything malformed falls back
 * to the normal JSON-string path so the result gate still applies.
 */
function passthroughContent(value: unknown): HostToolContentBlock[] | null {
  if (!isRecord(value)) return null;
  const blocks = value.__mcpContent;
  if (!Array.isArray(blocks) || blocks.length === 0) return null;
  const out: HostToolContentBlock[] = [];
  for (const block of blocks) {
    if (!isRecord(block)) return null;
    if (block.type === 'text' && typeof block.text === 'string') {
      out.push({ type: 'text', text: block.text });
    } else if (
      block.type === 'image' &&
      typeof block.data === 'string' &&
      typeof block.mimeType === 'string'
    ) {
      out.push({ type: 'image', data: block.data, mimeType: block.mimeType });
    } else {
      return null;
    }
  }
  return out;
}

type Validation =
  | { readonly ok: true; readonly arguments: Record<string, unknown> }
  | { readonly ok: false; readonly message: string };

function validateToolArguments(
  toolName: string,
  schema: Readonly<Record<string, unknown>>,
  raw: unknown,
): Validation {
  if (!isRecord(raw)) {
    return { ok: false, message: `tool ${toolName} requires an object arguments payload` };
  }
  const properties = isRecord(schema.properties) ? schema.properties : {};
  const required = Array.isArray(schema.required)
    ? schema.required.filter((key): key is string => typeof key === 'string')
    : [];
  for (const key of required) {
    if (!(key in raw) || raw[key] === undefined) {
      return { ok: false, message: `tool ${toolName} is missing required argument ${key}` };
    }
  }
  if (schema.additionalProperties === false) {
    for (const key of Object.keys(raw)) {
      if (!(key in properties)) {
        return { ok: false, message: `tool ${toolName} received undeclared argument ${key}` };
      }
    }
  }
  return { ok: true, arguments: raw };
}

function isToolPermitted(tool: HostToolDefinition, acl: HostToolsSessionAcl | undefined): boolean {
  if (acl === undefined) return true;
  if (acl.allowedTools !== undefined && !acl.allowedTools.has(tool.name)) return false;
  if (acl.readOnly === true && tool.annotations?.readOnlyHint !== true) return false;
  return true;
}

function assertSecretAcl(
  toolName: string,
  args: Readonly<Record<string, unknown>>,
  acl: HostToolsSessionAcl | undefined,
): void {
  if (toolName !== 'get_secret' || acl?.allowedSecretNames === undefined) return;
  const secretName =
    typeof args.name === 'string'
      ? args.name
      : typeof args.secret === 'string'
        ? args.secret
        : typeof args.key === 'string'
          ? args.key
          : undefined;
  if (secretName === undefined || !acl.allowedSecretNames.has(secretName)) {
    throw new ProtocolError(
      ProtocolErrorCode.InvalidParams,
      `secret ${secretName ?? '<unspecified>'} is not permitted for this session`,
    );
  }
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

function createSessionMcpServer(
  serverName: string,
  getTools: () => readonly HostToolDefinition[],
  acl: HostToolsSessionAcl | undefined,
  resources:
    | readonly HostResourceDefinition[]
    | (() => readonly HostResourceDefinition[] | Promise<readonly HostResourceDefinition[]>),
  instructions: string | undefined,
  toolEconomy: ToolEconomyOptions | undefined,
  resultGate: McpResultGate,
): Server {
  const permittedOf = () => getTools().filter((tool) => isToolPermitted(tool, acl));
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

  server.setRequestHandler('tools/list', async () => ({
    tools: buildEconomyToolsList({
      permittedTools: permittedOf(),
      clientName: server.getClientVersion()?.name,
      economy: toolEconomy,
      queryResultTool: QUERY_RESULT_TOOL_DESCRIPTOR,
      hasStoredResults: resultGate.size > 0,
    }),
  }));

  const parseQueryResultArgs = (raw: Readonly<Record<string, unknown>>): QueryResultArgs => {
    const { resultId, jmespath, startLine, endLine, contains, caseSensitive } = raw;
    if (typeof resultId !== 'string' || resultId.trim() === '') {
      throw new ProtocolError(
        ProtocolErrorCode.InvalidParams,
        'Invalid arguments for query_result: "resultId" must be a non-empty string',
      );
    }
    if (jmespath !== undefined && typeof jmespath !== 'string') {
      throw new ProtocolError(
        ProtocolErrorCode.InvalidParams,
        'Invalid arguments for query_result: "jmespath" must be a string',
      );
    }
    if (startLine !== undefined && (typeof startLine !== 'number' || !Number.isFinite(startLine))) {
      throw new ProtocolError(
        ProtocolErrorCode.InvalidParams,
        'Invalid arguments for query_result: "startLine" must be a finite number',
      );
    }
    if (endLine !== undefined && (typeof endLine !== 'number' || !Number.isFinite(endLine))) {
      throw new ProtocolError(
        ProtocolErrorCode.InvalidParams,
        'Invalid arguments for query_result: "endLine" must be a finite number',
      );
    }
    if (contains !== undefined && typeof contains !== 'string') {
      throw new ProtocolError(
        ProtocolErrorCode.InvalidParams,
        'Invalid arguments for query_result: "contains" must be a string',
      );
    }
    if (caseSensitive !== undefined && typeof caseSensitive !== 'boolean') {
      throw new ProtocolError(
        ProtocolErrorCode.InvalidParams,
        'Invalid arguments for query_result: "caseSensitive" must be a boolean',
      );
    }
    return {
      resultId,
      ...(jmespath !== undefined ? { jmespath } : {}),
      ...(startLine !== undefined ? { startLine } : {}),
      ...(endLine !== undefined ? { endLine } : {}),
      ...(contains !== undefined ? { contains } : {}),
      ...(caseSensitive !== undefined ? { caseSensitive } : {}),
    };
  };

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

    const tool = getTools().find((candidate) => candidate.name === name);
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
      const output = await tool.invoke(validated.arguments);
      const passthrough = passthroughContent(output);
      if (passthrough !== null) return { content: passthrough };
      const gated = resultGate.gate(tool.name, toolText(output));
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
      if (targetName === MCP_CALL_TOOL_NAME || targetName === MCP_SEARCH_TOOLS_NAME) {
        throw new ProtocolError(
          ProtocolErrorCode.InvalidParams,
          `cannot invoke meta-tool ${targetName} recursively`,
        );
      }
      return executeHostTool(targetName, validated.arguments.arguments ?? {});
    }

    return executeHostTool(name, request.params.arguments ?? {});
  });

  return server;
}

function parseQueryResultArgsForBridge(raw: Readonly<Record<string, unknown>>): QueryResultArgs {
  const { resultId, jmespath, startLine, endLine, contains, caseSensitive } = raw;
  if (typeof resultId !== 'string' || resultId.trim() === '') {
    throw new ProtocolError(
      ProtocolErrorCode.InvalidParams,
      'Invalid arguments for query_result: "resultId" must be a non-empty string',
    );
  }
  if (jmespath !== undefined && typeof jmespath !== 'string') {
    throw new ProtocolError(
      ProtocolErrorCode.InvalidParams,
      'Invalid arguments for query_result: "jmespath" must be a string',
    );
  }
  if (startLine !== undefined && (typeof startLine !== 'number' || !Number.isFinite(startLine))) {
    throw new ProtocolError(
      ProtocolErrorCode.InvalidParams,
      'Invalid arguments for query_result: "startLine" must be a finite number',
    );
  }
  if (endLine !== undefined && (typeof endLine !== 'number' || !Number.isFinite(endLine))) {
    throw new ProtocolError(
      ProtocolErrorCode.InvalidParams,
      'Invalid arguments for query_result: "endLine" must be a finite number',
    );
  }
  if (contains !== undefined && typeof contains !== 'string') {
    throw new ProtocolError(
      ProtocolErrorCode.InvalidParams,
      'Invalid arguments for query_result: "contains" must be a string',
    );
  }
  if (caseSensitive !== undefined && typeof caseSensitive !== 'boolean') {
    throw new ProtocolError(
      ProtocolErrorCode.InvalidParams,
      'Invalid arguments for query_result: "caseSensitive" must be a boolean',
    );
  }
  return {
    resultId,
    ...(jmespath !== undefined ? { jmespath } : {}),
    ...(startLine !== undefined ? { startLine } : {}),
    ...(endLine !== undefined ? { endLine } : {}),
    ...(contains !== undefined ? { contains } : {}),
    ...(caseSensitive !== undefined ? { caseSensitive } : {}),
  };
}

/**
 * Opens an in-process HTTP MCP host-tools bridge backed by `@botiverse/oar/mcp` `serveMcpTools`.
 * Eliminates the `cairn mcp-bridge` subprocess hop for runtimes that accept 127.0.0.1 HTTP MCP
 * entries (`claude`, `codex`, `opencode`, `pi`) while preserving Cairn's ACL, argument validation,
 * secret allowlist, passthrough content blocks, and result gating.
 */
export async function startHttpHostToolsBridge(
  options: StartHttpHostToolsBridgeOptions,
): Promise<HttpHostToolsBridge> {
  if (options.signal?.aborted) {
    throw options.signal.reason instanceof Error
      ? options.signal.reason
      : new Error('http host-tools bridge aborted before open');
  }
  describeTools(options.tools);
  const serverName = options.serverName ?? HOST_TOOLS_BRIDGE_NAME;
  const resultGate = new McpResultGate();

  const buildOarTools = (toolsList: readonly HostToolDefinition[]): HostTool[] => {
    const permittedTools = toolsList.filter((tool) => isToolPermitted(tool, options.acl));
    const oarTools: HostTool[] = permittedTools.map((tool) => ({
      name: tool.name,
      ...(tool.description !== undefined ? { description: tool.description } : {}),
      inputSchema: tool.inputSchema,
      ...(tool.annotations !== undefined
        ? {
            annotations: {
              ...(tool.annotations.title !== undefined ? { title: tool.annotations.title } : {}),
              ...(tool.annotations.readOnlyHint !== undefined
                ? { readOnlyHint: tool.annotations.readOnlyHint }
                : {}),
              ...(tool.annotations.destructiveHint !== undefined
                ? { destructiveHint: tool.annotations.destructiveHint }
                : {}),
              ...(tool.annotations.idempotentHint !== undefined
                ? { idempotentHint: tool.annotations.idempotentHint }
                : {}),
              ...(tool.annotations.openWorldHint !== undefined
                ? { openWorldHint: tool.annotations.openWorldHint }
                : {}),
            },
          }
        : {}),
      handler: async (input): Promise<HostToolResult> => {
        const validated = validateToolArguments(tool.name, tool.inputSchema, input ?? {});
        if (!validated.ok) {
          return { content: [{ type: 'text', text: validated.message }], isError: true };
        }
        try {
          assertSecretAcl(tool.name, validated.arguments, options.acl);
          const output = await tool.invoke(validated.arguments);
          const passthrough = passthroughContent(output);
          if (passthrough !== null) return { content: passthrough };
          const gated = resultGate.gate(tool.name, toolText(output));
          return gated.text;
        } catch (error) {
          return {
            content: [{ type: 'text', text: messageOf(error) }],
            isError: true,
          };
        }
      },
    }));

    oarTools.push({
      name: QUERY_RESULT_TOOL_NAME,
      description: QUERY_RESULT_TOOL_DESCRIPTOR.description,
      inputSchema: QUERY_RESULT_TOOL_DESCRIPTOR.inputSchema,
      annotations: { readOnlyHint: true, idempotentHint: true },
      handler: async (input): Promise<HostToolResult> => {
        const validated = validateToolArguments(
          QUERY_RESULT_TOOL_NAME,
          QUERY_RESULT_TOOL_DESCRIPTOR.inputSchema,
          input ?? {},
        );
        if (!validated.ok) {
          return { content: [{ type: 'text', text: validated.message }], isError: true };
        }
        try {
          const queryArgs = parseQueryResultArgsForBridge(validated.arguments);
          return resultGate.query(queryArgs);
        } catch (error) {
          if (error instanceof McpResultGateError || error instanceof ProtocolError) {
            return { content: [{ type: 'text', text: error.message }], isError: true };
          }
          return { content: [{ type: 'text', text: messageOf(error) }], isError: true };
        }
      },
    });

    return oarTools;
  };

  let currentTools: readonly HostToolDefinition[] = [...options.tools];
  const served: ServedMcpTools = await serveMcpTools({
    name: serverName,
    tools: buildOarTools(currentTools),
    ...(options.instructions !== undefined && options.instructions.trim() !== ''
      ? { instructions: options.instructions }
      : {}),
  });

  if (options.signal?.aborted) {
    await served.close().catch(() => {});
    throw options.signal.reason instanceof Error
      ? options.signal.reason
      : new Error('http host-tools bridge aborted after open');
  }

  let closed = false;
  return {
    server: served.server,
    serverName,
    get tools() {
      return currentTools;
    },
    async setTools(nextTools: readonly HostToolDefinition[]): Promise<void> {
      describeTools(nextTools);
      currentTools = [...nextTools];
      if (!closed) {
        served.setTools(buildOarTools(currentTools));
      }
    },
    async close(): Promise<void> {
      if (closed) return;
      closed = true;
      await served.close();
    },
  };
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
    // The mandated emergency fallback is a direct `/tmp/cairn-mcp-<hash>.sock` file.
    // Its parent is the shared sticky temp directory, so only the socket itself can be
    // permissioned; chmod 0600 below is therefore the access-control boundary.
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

function describeTools(tools: readonly HostToolDefinition[]): void {
  const names = new Set<string>();
  for (const tool of tools) {
    if (!/^[A-Za-z0-9][A-Za-z0-9_.-]*$/.test(tool.name)) {
      throw new Error(`host tool name is not MCP-safe: ${tool.name}`);
    }
    if (names.has(tool.name)) throw new Error(`duplicate host tool name: ${tool.name}`);
    names.add(tool.name);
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
  describeTools(options.tools);
  const serverName = options.serverName ?? HOST_TOOLS_BRIDGE_NAME;
  const resourcesOpt = options.resources ?? CAIRN_BUILTIN_SKILL_RESOURCES;
  const hasResCap = typeof resourcesOpt === 'function' ? true : resourcesOpt.length > 0;
  const instructions =
    options.instructions ?? (hasResCap ? CAIRN_BUILTIN_SKILL_INSTRUCTIONS : undefined);
  const { socketDir, socketPath } = resolveHostToolsSocketLocation(
    options.directory,
    options.sessionId,
  );
  const isNamedPipe = isWindowsNamedPipePath(socketPath);
  if (socketDir !== undefined) ensurePrivateDir(socketDir);
  if (!isNamedPipe) removeStaleSocket(socketPath);

  let currentTools: readonly HostToolDefinition[] = [...options.tools];
  const activeServers = new Set<Server>();
  const connections = new Set<Socket>();
  const resultGate = new McpResultGate();
  const server: NetServer = createServer((socket) => {
    connections.add(socket);
    const transport = new UnixSocketServerTransport(socket);
    const mcpServer = createSessionMcpServer(
      serverName,
      () => currentTools,
      options.acl,
      resourcesOpt,
      instructions,
      options.toolEconomy,
      resultGate,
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
      return currentTools;
    },
    resources: resourcesOpt,
    async setTools(nextTools: readonly HostToolDefinition[]): Promise<void> {
      describeTools(nextTools);
      currentTools = [...nextTools];
      if (closed) return;
      await Promise.allSettled([...activeServers].map((srv) => srv.sendToolListChanged()));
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
export function buildHostToolsBridgeMcpServer(options: HostToolsBridgeMcpServerOptions): McpServer {
  if (!isAbsolute(options.socketPath) && !isWindowsNamedPipePath(options.socketPath)) {
    throw new Error('the host-tools bridge socket path must be absolute');
  }
  const [server] = buildCredentialFreeMcpServers([
    {
      name: options.name ?? HOST_TOOLS_BRIDGE_NAME,
      command: options.runnerCommand,
      args: [...(options.runnerArgs ?? ['mcp-bridge']), '--socket', options.socketPath],
    },
  ]);
  if (server === undefined) throw new Error('failed to build the host-tools bridge MCP server');
  return server;
}
