import { type ChildProcess, spawn } from 'node:child_process';
import type { JSONRPCMessage, Transport } from '@modelcontextprotocol/client';
import { Client, ReadBuffer, serializeMessage } from '@modelcontextprotocol/client';
import { getDefaultEnvironment } from '@modelcontextprotocol/client/stdio';
import type { HostToolDefinition } from './mcp.js';

export interface StdioMcpServerSpec {
  readonly slug: string;
  readonly command: string;
  readonly args?: readonly string[];
  readonly env?: Readonly<Record<string, string>>;
}

export interface StdioMcpProxy {
  readonly slug: string;
  readonly tools: readonly HostToolDefinition[];
  close(): Promise<void>;
}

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
  private readonly readBuffer = new ReadBuffer();

  constructor(
    private readonly params: { command: string; args: string[]; env?: Record<string, string> },
  ) {}

  get pid(): number | null {
    return this.child?.pid ?? null;
  }

  start(): Promise<void> {
    return new Promise((resolve, reject) => {
      const child = spawn(this.params.command, this.params.args, {
        env: { ...getDefaultEnvironment(), ...this.params.env },
        stdio: ['pipe', 'pipe', 'ignore'],
        shell: false,
        detached: process.platform !== 'win32',
        windowsHide: process.platform === 'win32',
      });
      this.child = child;
      child.once('error', (err) => {
        reject(err);
        this.onerror?.(err);
      });
      child.once('spawn', () => resolve());
      child.once('close', () => {
        this.child = undefined;
        this.onclose?.();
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
          }
        }
      });
    });
  }

  send(message: JSONRPCMessage): Promise<void> {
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
    const child = this.child;
    this.child = undefined;
    this.readBuffer.clear();
    if (child?.pid !== undefined && child.exitCode === null) {
      defaultKillProcessTree(child.pid);
    }
  }
}

function connectorToolName(slug: string, tool: string): string {
  return `connector_${slug}__${tool}`;
}

async function listAllTools(
  client: Client,
): Promise<Array<{ name: string; description?: string; inputSchema?: Record<string, unknown> }>> {
  const tools: Array<{
    name: string;
    description?: string;
    inputSchema?: Record<string, unknown>;
  }> = [];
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
      });
    }
    cursor = result.nextCursor;
    if (cursor === undefined) break;
  }
  return tools;
}

export async function startStdioMcpProxy(
  spec: StdioMcpServerSpec,
  options?: { readonly toolCallBudgetMs?: number | null },
): Promise<StdioMcpProxy> {
  const callTimeoutMs =
    typeof options?.toolCallBudgetMs === 'number' &&
    Number.isFinite(options.toolCallBudgetMs) &&
    options.toolCallBudgetMs > 0
      ? Math.min(120_000, options.toolCallBudgetMs)
      : 120_000;
  const transport = new DetachedStdioTransport({
    command: spec.command,
    args: [...(spec.args ?? [])],
    ...(spec.env ? { env: { ...spec.env } } : {}),
  });
  const client = new Client({ name: 'cairn-runner-mcp-proxy', version: '0.1.0' });
  let closed = false;
  const close = async (): Promise<void> => {
    if (closed) return;
    closed = true;
    await client.close().catch(() => {});
    await transport.close().catch(() => {});
  };

  try {
    await client.connect(transport, { timeout: 30_000 });
    const remoteTools = await listAllTools(client);
    const tools: HostToolDefinition[] = remoteTools.map((tool) => ({
      name: connectorToolName(spec.slug, tool.name),
      description: tool.description ?? `Connector tool ${tool.name} from ${spec.slug}`,
      inputSchema: tool.inputSchema ?? {
        type: 'object',
        properties: {},
        additionalProperties: true,
      },
      invoke: async (arguments_) => {
        if (closed) throw new Error(`stdio MCP connector ${spec.slug} is closed`);
        const result = await client.request(
          {
            method: 'tools/call',
            params: { name: tool.name, arguments: arguments_ as Record<string, unknown> },
          },
          { timeout: callTimeoutMs },
        );
        const content = (result.content ?? []) as Array<{ type?: string; text?: string }>;
        const text = content
          .map((part) => (part.type === 'text' ? (part.text ?? '') : ''))
          .filter((part) => part !== '')
          .join('\n');
        if ((result as { isError?: boolean }).isError === true) {
          throw new Error(text === '' ? `connector tool ${tool.name} failed` : text);
        }
        if (text !== '') return text;
        const structured = (result as { structuredContent?: unknown }).structuredContent;
        return structured === undefined ? '' : JSON.stringify(structured);
      },
    }));
    return { slug: spec.slug, tools, close };
  } catch (err) {
    await close().catch(() => {});
    throw err;
  }
}
