import { type ChildProcess, spawn } from 'node:child_process';
import { accessSync, constants, existsSync, statSync } from 'node:fs';
import { join } from 'node:path';
import { CONNECTOR_TOOL_NAME_MAX, connectorToolName, type McpConnectorTool } from '@cairn/shared';
import type { JSONRPCMessage, Transport } from '@modelcontextprotocol/client';
import { Client, ReadBuffer, serializeMessage } from '@modelcontextprotocol/client';
import { getDefaultEnvironment } from '@modelcontextprotocol/client/stdio';
import type { ToolAnnotations } from '@modelcontextprotocol/server';
import type { HostToolDefinition } from './mcp.js';

export interface StdioMcpServerSpec {
  readonly slug: string;
  readonly command: string;
  readonly args?: readonly string[];
  readonly env?: Readonly<Record<string, string>>;
  readonly tools?: readonly McpConnectorTool[];
}

export type StdioMcpProbeResult =
  | { readonly ok: true; readonly tools: readonly McpConnectorTool[] }
  | { readonly ok: false; readonly reason: string };

export interface LazyStdioMcp {
  readonly slug: string;
  readonly tools: readonly HostToolDefinition[];
  discover(): Promise<readonly HostToolDefinition[]>;
  close(): Promise<void>;
}

export interface LazyStdioMcpOptions {
  readonly connectTimeoutMs?: number;
  readonly callTimeoutMs?: number;
}

const DEFAULT_CONNECT_TIMEOUT_MS = 60_000;
const DEFAULT_CALL_TIMEOUT_MS = 120_000;
const EXIT_REPORT_WAIT_MS = 2_000;
const STDERR_TAIL_CHARS = 4_000;
const REASON_MAX_CHARS = 400;
const ANSI_ESCAPE_RE = new RegExp(`${String.fromCharCode(27)}\\[[0-9;]*[A-Za-z]`, 'g');

export function defaultKillProcessTree(pid: number): void {
  if (!Number.isInteger(pid) || pid <= 0) return;
  try {
    if (process.platform === 'win32') {
      process.kill(pid, 'SIGKILL');
    } else {
      process.kill(-pid, 'SIGKILL');
    }
  } catch {
    try {
      process.kill(pid, 'SIGKILL');
    } catch {
      // already exited
    }
  }
}

export class DetachedStdioTransport implements Transport {
  onclose?: () => void;
  onerror?: (error: Error) => void;
  onmessage?: (message: JSONRPCMessage) => void;
  private child: ChildProcess | undefined;
  private processGroupPid: number | undefined;
  private readonly readBuffer = new ReadBuffer();
  private stderr = '';
  private exit: { code: number | null; signal: NodeJS.Signals | null } | null = null;
  private spawnFailure: NodeJS.ErrnoException | null = null;
  private closed = false;
  private pendingStartReject: ((err: Error) => void) | undefined;

  constructor(
    private readonly params: { command: string; args: string[]; env?: Record<string, string> },
  ) {}

  get pid(): number | null {
    return this.child?.pid ?? null;
  }

  spawnErrorCode(): string | null {
    return this.spawnFailure?.code ?? null;
  }

  stderrTail(maxLines = 20): string | null {
    const lines = this.stderr
      .split(/\r?\n/)
      .map((line) => line.trimEnd())
      .filter((line) => line.length > 0);
    if (lines.length === 0) return null;
    return lines.slice(-Math.max(1, maxLines)).join('\n');
  }

  failureReason(): string | null {
    if (this.spawnFailure !== null) {
      return this.spawnFailure.code === 'ENOENT'
        ? `command not found: ${this.params.command}`
        : `could not start ${this.params.command}: ${this.spawnFailure.message}`;
    }
    if (this.exit === null) return null;
    const how =
      this.exit.code !== null
        ? `exited with code ${this.exit.code}`
        : `stopped by ${this.exit.signal ?? 'a signal'}`;
    const headline = stderrHeadline(this.stderr);
    return headline === null ? how : `${how}: ${headline}`;
  }

  start(): Promise<void> {
    if (this.closed) return Promise.reject(new Error('Transport is closed'));
    return new Promise((resolve, reject) => {
      let settled = false;
      const settleResolve = () => {
        if (settled) return;
        settled = true;
        this.pendingStartReject = undefined;
        resolve();
      };
      const settleReject = (err: Error) => {
        if (settled) return;
        settled = true;
        this.pendingStartReject = undefined;
        reject(err);
      };
      this.pendingStartReject = settleReject;
      const child = spawn(this.params.command, this.params.args, {
        env: { ...getDefaultEnvironment(), ...this.params.env },
        stdio: ['pipe', 'pipe', 'pipe'],
        shell: false,
        detached: process.platform !== 'win32',
        windowsHide: process.platform === 'win32',
      });
      this.child = child;
      this.processGroupPid = child.pid;
      child.once('error', (err: NodeJS.ErrnoException) => {
        this.spawnFailure = err;
        settleReject(err);
        this.onerror?.(err);
      });
      child.once('spawn', () => {
        if (child.pid !== undefined) this.processGroupPid = child.pid;
        if (this.closed) {
          settleReject(new Error('Transport is closed'));
          return;
        }
        settleResolve();
      });
      child.once('exit', (code, signal) => {
        this.exit = { code, signal };
      });
      child.once('close', () => {
        this.child = undefined;
        settleReject(new Error('Transport closed before spawn'));
        this.onclose?.();
      });
      child.stderr?.setEncoding('utf8');
      child.stderr?.on('data', (chunk: string) => {
        this.stderr = (this.stderr + chunk).slice(-STDERR_TAIL_CHARS);
      });
      child.stdin?.on('error', (err) => this.onerror?.(err));
      child.stdout?.on('error', (err) => this.onerror?.(err));
      child.stdout?.on('data', (chunk: Buffer) => {
        try {
          this.readBuffer.append(chunk);
        } catch (err) {
          this.onerror?.(err instanceof Error ? err : new Error(String(err)));
          void this.close().catch(() => {});
          return;
        }
        for (;;) {
          try {
            const message = this.readBuffer.readMessage();
            if (message === null) break;
            this.onmessage?.(message);
          } catch (err) {
            this.onerror?.(err instanceof Error ? err : new Error(String(err)));
            break;
          }
        }
      });
    });
  }

  async send(message: JSONRPCMessage): Promise<void> {
    const child = this.child;
    try {
      await this.write(message);
    } catch (err) {
      if (child) await this.exitReported(child);
      throw err;
    }
  }

  private exitReported(child: ChildProcess): Promise<void> {
    if (this.child !== child) return Promise.resolve();
    return new Promise((resolve) => {
      const done = () => {
        clearTimeout(timer);
        child.off('close', done);
        resolve();
      };
      const timer = setTimeout(done, EXIT_REPORT_WAIT_MS);
      child.once('close', done);
    });
  }

  private write(message: JSONRPCMessage): Promise<void> {
    return new Promise((resolve, reject) => {
      const stdin = this.child?.stdin;
      if (!stdin || stdin.destroyed || stdin.writableEnded) {
        reject(new Error('Not connected'));
        return;
      }
      if (stdin.write(serializeMessage(message))) {
        resolve();
        return;
      }
      const cleanup = () => {
        stdin.off('drain', onDrain);
        stdin.off('error', onError);
        stdin.off('close', onClose);
      };
      const onDrain = () => {
        cleanup();
        resolve();
      };
      const onError = (err: Error) => {
        cleanup();
        reject(err);
      };
      const onClose = () => {
        cleanup();
        reject(new Error('Not connected'));
      };
      stdin.once('drain', onDrain);
      stdin.once('error', onError);
      stdin.once('close', onClose);
    });
  }

  async close(): Promise<void> {
    this.closed = true;
    const rejectStart = this.pendingStartReject;
    this.pendingStartReject = undefined;
    const child = this.child;
    const pgid = this.processGroupPid ?? child?.pid;
    this.child = undefined;
    this.processGroupPid = undefined;
    this.readBuffer.clear();
    child?.stdin?.destroy();
    child?.stdout?.destroy();
    child?.stderr?.destroy();
    if (pgid !== undefined) {
      defaultKillProcessTree(pgid);
    }
    rejectStart?.(new Error('Transport is closed'));
  }
}

const ERROR_HEADLINE_RE = /^(?:\w*error\b|fatal\b|panic\b|thread '.*' panicked)/i;
const RUNTIME_FOOTER_RE = /^node\.js v\d/i;

function stderrHeadline(stderr: string): string | null {
  const lines = stderr
    .replace(ANSI_ESCAPE_RE, '')
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter((line) => line !== '' && !RUNTIME_FOOTER_RE.test(line));
  const headline = lines.findLast((line) => ERROR_HEADLINE_RE.test(line)) ?? lines.at(-1);
  return headline === undefined ? null : headline.slice(0, REASON_MAX_CHARS);
}

async function listAllTools(client: Client): Promise<McpConnectorTool[]> {
  const tools: McpConnectorTool[] = [];
  const seen = new Set<string>();
  let cursor: string | undefined;
  for (let page = 0; page < 20; page += 1) {
    const result = await client.request(
      { method: 'tools/list', params: cursor === undefined ? {} : { cursor } },
      {},
    );
    for (const tool of result.tools ?? []) {
      if (seen.has(tool.name)) continue;
      seen.add(tool.name);
      tools.push({
        name: tool.name,
        ...(typeof tool.description === 'string' ? { description: tool.description } : {}),
        ...(tool.inputSchema && typeof tool.inputSchema === 'object'
          ? { inputSchema: tool.inputSchema as Record<string, unknown> }
          : {}),
        ...(tool.annotations && typeof tool.annotations === 'object'
          ? { annotations: tool.annotations as Record<string, unknown> }
          : {}),
      });
    }
    cursor = result.nextCursor;
    if (cursor === undefined) break;
  }
  return tools;
}

interface StdioMcpConnection {
  readonly client: Client;
  readonly transport: DetachedStdioTransport;
}

async function openConnection(
  spec: StdioMcpServerSpec,
  timeoutMs: number,
  onClosed?: () => void,
  signal?: AbortSignal,
): Promise<StdioMcpConnection> {
  if (signal?.aborted) {
    throw new Error(`MCP server ${spec.slug} is closed`);
  }
  const transport = new DetachedStdioTransport({
    command: spec.command,
    args: [...(spec.args ?? [])],
    ...(spec.env ? { env: { ...spec.env } } : {}),
  });
  transport.onclose = () => onClosed?.();
  const client = new Client({ name: 'cairn-runner-mcp-proxy', version: '0.1.0' });
  const onAbort = () => {
    void transport.close().catch(() => {});
    void client.close().catch(() => {});
  };
  signal?.addEventListener('abort', onAbort, { once: true });
  try {
    await client.connect(transport, {
      timeout: timeoutMs,
      ...(signal !== undefined ? { signal } : {}),
    });
    if (signal?.aborted) {
      throw new Error(`MCP server ${spec.slug} is closed`);
    }
    return { client, transport };
  } catch (err) {
    await client.close().catch(() => {});
    await transport.close().catch(() => {});
    const reason = signal?.aborted
      ? `MCP server ${spec.slug} is closed`
      : (transport.failureReason() ??
        (isTimeout(err)
          ? `no answer within ${Math.round(timeoutMs / 1000)}s`
          : err instanceof Error && err.message !== ''
            ? err.message
            : String(err)));
    throw new Error(reason.slice(0, REASON_MAX_CHARS));
  } finally {
    signal?.removeEventListener('abort', onAbort);
  }
}

function isTimeout(err: unknown): boolean {
  return err instanceof Error && /timed? ?out/i.test(err.message);
}

export async function probeStdioMcpServer(
  spec: StdioMcpServerSpec,
  options: { readonly timeoutMs?: number } = {},
): Promise<StdioMcpProbeResult> {
  const timeoutMs = options.timeoutMs ?? DEFAULT_CONNECT_TIMEOUT_MS;
  let connection: StdioMcpConnection;
  try {
    connection = await openConnection(spec, timeoutMs);
  } catch (err) {
    return { ok: false, reason: err instanceof Error ? err.message : String(err) };
  }
  try {
    return { ok: true, tools: await listAllTools(connection.client) };
  } catch (err) {
    const reason =
      connection.transport.failureReason() ??
      (err instanceof Error && err.message !== '' ? err.message : String(err));
    return { ok: false, reason: `tools/list failed: ${reason}`.slice(0, REASON_MAX_CHARS) };
  } finally {
    await connection.client.close().catch(() => {});
    await connection.transport.close().catch(() => {});
  }
}

function resultText(result: unknown, toolName: string): string {
  const content = ((result as { content?: unknown }).content ?? []) as Array<{
    type?: string;
    text?: string;
  }>;
  const text = content
    .map((part) => (part.type === 'text' ? (part.text ?? '') : ''))
    .filter((part) => part !== '')
    .join('\n');
  if ((result as { isError?: boolean }).isError === true) {
    throw new Error(text === '' ? `connector tool ${toolName} failed` : text);
  }
  if (text !== '') return text;
  const structured = (result as { structuredContent?: unknown }).structuredContent;
  return structured === undefined ? '' : JSON.stringify(structured);
}

export function lazyStdioMcp(
  spec: StdioMcpServerSpec,
  options: LazyStdioMcpOptions = {},
): LazyStdioMcp {
  const connectTimeoutMs = options.connectTimeoutMs ?? DEFAULT_CONNECT_TIMEOUT_MS;
  const callTimeoutMs = options.callTimeoutMs ?? DEFAULT_CALL_TIMEOUT_MS;
  let connection: Promise<StdioMcpConnection> | null = null;
  let closed = false;
  const closeController = new AbortController();

  const connect = (): Promise<StdioMcpConnection> => {
    if (closed) return Promise.reject(new Error(`MCP server ${spec.slug} is closed`));
    if (connection !== null) return connection;
    const attempt = openConnection(
      spec,
      connectTimeoutMs,
      () => {
        if (connection === attempt) connection = null;
      },
      closeController.signal,
    );
    connection = attempt;
    attempt.catch(() => {
      if (connection === attempt) connection = null;
    });
    return attempt;
  };

  const toHostTool = (tool: McpConnectorTool): HostToolDefinition => ({
    name: connectorToolName(spec.slug, tool.name),
    alwaysLoad: false,
    description: tool.description ?? `Connector tool ${tool.name} from ${spec.slug}`,
    inputSchema:
      tool.inputSchema !== null && typeof tool.inputSchema === 'object'
        ? (tool.inputSchema as Record<string, unknown>)
        : { type: 'object', properties: {}, additionalProperties: true },
    ...(tool.annotations !== undefined ? { annotations: tool.annotations as ToolAnnotations } : {}),
    invoke: async (arguments_) => {
      let live: StdioMcpConnection;
      try {
        live = await connect();
      } catch (err) {
        const reason = err instanceof Error ? err.message : String(err);
        throw new Error(`MCP server ${spec.slug} could not start: ${reason}`);
      }
      const result = await live.client.request(
        {
          method: 'tools/call',
          params: { name: tool.name, arguments: arguments_ as Record<string, unknown> },
        },
        { timeout: callTimeoutMs },
      );
      return resultText(result, tool.name);
    },
  });

  const toHostTools = (catalog: readonly McpConnectorTool[]): HostToolDefinition[] =>
    catalog
      .filter((tool) => connectorToolName(spec.slug, tool.name).length <= CONNECTOR_TOOL_NAME_MAX)
      .map(toHostTool);

  return {
    slug: spec.slug,
    tools: toHostTools(spec.tools ?? []),
    async discover() {
      const live = await connect();
      return toHostTools(await listAllTools(live.client));
    },
    async close() {
      closed = true;
      closeController.abort();
      const current = connection;
      connection = null;
      if (current === null) return;
      const live = await current.catch(() => null);
      if (live === null) return;
      await live.client.close().catch(() => {});
      await live.transport.close().catch(() => {});
    },
  };
}

function windowsCandidateSuffixes(command: string, env: NodeJS.ProcessEnv): string[] {
  const pathextRaw = env.PATHEXT ?? env.PathExt ?? '.COM;.EXE;.BAT;.CMD';
  const rawExts = pathextRaw
    .split(';')
    .map((entry) => entry.trim())
    .filter(Boolean);
  const suffixes = new Set<string>(['']);
  for (const ext of rawExts) {
    const dotted = ext.startsWith('.') ? ext : `.${ext}`;
    suffixes.add(dotted);
    suffixes.add(dotted.toLowerCase());
    suffixes.add(dotted.toUpperCase());
  }
  const lower = command.toLowerCase();
  if (
    rawExts.some((ext) =>
      lower.endsWith(ext.startsWith('.') ? ext.toLowerCase() : `.${ext.toLowerCase()}`),
    )
  ) {
    return ['', ...suffixes];
  }
  return [...suffixes];
}

function isWindowsExecutableFile(candidate: string): boolean {
  try {
    return statSync(candidate).isFile();
  } catch {
    return false;
  }
}

export function checkStdioCommandAvailable(
  command: string,
  opts?: { platform?: NodeJS.Platform; env?: NodeJS.ProcessEnv },
): {
  available: boolean;
  reason: string | null;
} {
  const trimmed = command.trim();
  if (!trimmed) return { available: false, reason: 'command_not_found' };
  const platform = opts?.platform ?? process.platform;
  const env = opts?.env ?? process.env;
  if (trimmed.includes('/') || trimmed.includes('\\')) {
    if (platform === 'win32') {
      for (const suffix of windowsCandidateSuffixes(trimmed, env)) {
        if (isWindowsExecutableFile(`${trimmed}${suffix}`)) {
          return { available: true, reason: null };
        }
      }
      return { available: false, reason: 'command_not_found' };
    }
    try {
      const st = statSync(trimmed);
      if (st.isFile()) return { available: true, reason: null };
    } catch {
      return { available: false, reason: 'command_not_found' };
    }
    return { available: false, reason: 'command_not_found' };
  }
  if (platform === 'win32') {
    const pathValue = env.PATH ?? env.Path ?? '';
    const pathDirs = pathValue.split(';').filter(Boolean);
    const suffixes = windowsCandidateSuffixes(trimmed, env);
    for (const dir of pathDirs) {
      for (const suffix of suffixes) {
        if (isWindowsExecutableFile(join(dir, `${trimmed}${suffix}`))) {
          return { available: true, reason: null };
        }
      }
    }
    return { available: false, reason: 'command_not_found' };
  }
  const pathDirs = (env.PATH ?? '').split(':').filter(Boolean);
  for (const dir of pathDirs) {
    const candidate = join(dir, trimmed);
    if (!existsSync(candidate)) continue;
    try {
      accessSync(candidate, constants.X_OK);
      return { available: true, reason: null };
    } catch {}
  }
  return { available: false, reason: 'command_not_found' };
}
