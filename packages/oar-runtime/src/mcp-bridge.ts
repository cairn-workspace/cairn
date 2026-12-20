import { connect, type Socket } from 'node:net';
import process from 'node:process';
import type { Readable, Writable } from 'node:stream';
import type { JSONRPCMessage } from '@modelcontextprotocol/server';
import {
  isJSONRPCRequest,
  isJSONRPCResponse,
  ProtocolErrorCode,
  ReadBuffer,
  serializeMessage,
} from '@modelcontextprotocol/server';
import { StdioServerTransport } from '@modelcontextprotocol/server/stdio';

const DEFAULT_CONNECT_TIMEOUT_MS = 5_000;
/** Field `agy` injects into tool arguments; not part of any declared host tool schema. */
const AGY_INJECTED_FIELD = 'toolSummary';

export interface StdioMcpBridgeOptions {
  /** Runner-private Unix socket opened by `startHostToolsBridge`. */
  readonly socketPath: string;
  readonly input?: NodeJS.ReadableStream;
  readonly output?: NodeJS.WritableStream;
  readonly connectTimeoutMs?: number;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function messageOf(error: unknown): string {
  return error instanceof Error && error.message.trim() !== '' ? error.message : String(error);
}

/**
 * Drops the undeclared `toolSummary` field `agy` injects into tool arguments.
 * A tool that genuinely declares the property keeps it; one whose schema is
 * not cached is treated as undeclared, so AGY noise never reaches validation.
 */
export function stripUndeclaredToolSummary(
  arguments_: Readonly<Record<string, unknown>>,
  declaredProperties: ReadonlySet<string> | undefined,
): Record<string, unknown> {
  if (!(AGY_INJECTED_FIELD in arguments_)) return { ...arguments_ };
  if (declaredProperties?.has(AGY_INJECTED_FIELD) === true) return { ...arguments_ };
  const sanitized = { ...arguments_ };
  delete sanitized[AGY_INJECTED_FIELD];
  return sanitized;
}

function sanitizeToolCallParams(
  params: unknown,
  schemas: ReadonlyMap<string, ReadonlySet<string>>,
): Record<string, unknown> | undefined {
  if (!isRecord(params)) return undefined;
  const sanitized: Record<string, unknown> = { ...params };
  delete sanitized[AGY_INJECTED_FIELD];
  if (isRecord(sanitized.arguments)) {
    const toolName = typeof sanitized.name === 'string' ? sanitized.name : undefined;
    sanitized.arguments = stripUndeclaredToolSummary(
      sanitized.arguments,
      toolName === undefined ? undefined : schemas.get(toolName),
    );
  }
  return sanitized;
}

function rememberToolSchemas(result: unknown, schemas: Map<string, ReadonlySet<string>>): void {
  if (!isRecord(result) || !Array.isArray(result.tools)) return;
  for (const tool of result.tools) {
    if (!isRecord(tool) || typeof tool.name !== 'string') continue;
    const inputSchema = isRecord(tool.inputSchema) ? tool.inputSchema : {};
    const properties = isRecord(inputSchema.properties) ? inputSchema.properties : {};
    schemas.set(tool.name, new Set(Object.keys(properties)));
  }
}

/** Forwards MCP SDK JSON-RPC messages over the runner's private Unix socket. */
class RunnerSocketChannel {
  private socket: Socket | undefined;
  private connecting: Promise<Socket> | undefined;
  private closed = false;
  private readonly readBuffer = new ReadBuffer();
  private readonly pending = new Map<
    string,
    { resolve: (message: JSONRPCMessage) => void; reject: (error: Error) => void }
  >();

  private readonly socketPath: string;
  private readonly connectTimeoutMs: number;
  private readonly onNotification: ((message: JSONRPCMessage) => void) | undefined;

  constructor(
    socketPath: string,
    connectTimeoutMs: number,
    onNotification?: (message: JSONRPCMessage) => void,
  ) {
    this.socketPath = socketPath;
    this.connectTimeoutMs = connectTimeoutMs;
    this.onNotification = onNotification;
  }

  private async connect(): Promise<Socket> {
    if (this.closed) throw new Error('runner host-tools channel closed');
    if (this.socket !== undefined) return this.socket;
    this.connecting ??= new Promise<Socket>((resolve, reject) => {
      const socket = connect({ path: this.socketPath });
      const timer = setTimeout(() => {
        socket.destroy();
        this.connecting = undefined;
        reject(new Error(`timed out connecting to host-tools socket: ${this.socketPath}`));
      }, this.connectTimeoutMs);
      socket.once('connect', () => {
        clearTimeout(timer);
        if (this.closed) {
          socket.destroy();
          reject(new Error('runner host-tools channel closed'));
          return;
        }
        this.socket = socket;
        this.attach(socket);
        resolve(socket);
      });
      socket.once('error', (error) => {
        clearTimeout(timer);
        socket.destroy();
        this.connecting = undefined;
        reject(error instanceof Error ? error : new Error(String(error)));
      });
    });
    try {
      return await this.connecting;
    } finally {
      this.connecting = undefined;
    }
  }

  private attach(socket: Socket): void {
    socket.on('data', (chunk: Buffer) => {
      this.readBuffer.append(chunk);
      for (;;) {
        let message: JSONRPCMessage | null;
        try {
          message = this.readBuffer.readMessage();
        } catch {
          break;
        }
        if (message === null) break;
        if (
          !('id' in message) ||
          (typeof message.id !== 'number' && typeof message.id !== 'string')
        ) {
          this.onNotification?.(message);
          continue;
        }
        const pending = this.pending.get(String(message.id));
        if (pending === undefined) continue;
        this.pending.delete(String(message.id));
        pending.resolve(message);
      }
    });
    socket.on('close', () => {
      this.socket = undefined;
      this.readBuffer.clear();
      this.rejectAll(new Error('runner host-tools socket closed'));
    });
    socket.on('error', (error) => {
      this.rejectAll(error instanceof Error ? error : new Error(String(error)));
    });
  }

  private rejectAll(error: Error): void {
    for (const pending of this.pending.values()) pending.reject(error);
    this.pending.clear();
  }

  async request(message: JSONRPCMessage & { id: string | number }): Promise<JSONRPCMessage> {
    const socket = await this.connect();
    const key = String(message.id);
    return await new Promise<JSONRPCMessage>((resolve, reject) => {
      this.pending.set(key, { resolve, reject });
      socket.write(serializeMessage(message), (error) => {
        if (error === undefined || error === null) return;
        this.pending.delete(key);
        reject(error);
      });
    });
  }

  notify(message: JSONRPCMessage): void {
    void this.connect()
      .then((socket) => {
        socket.write(serializeMessage(message));
      })
      .catch(() => {});
  }

  close(): void {
    this.closed = true;
    this.readBuffer.clear();
    this.socket?.end();
    this.socket = undefined;
    this.rejectAll(new Error('runner host-tools channel closed'));
  }
}

/**
 * Runs the credential-free stdio MCP bridge using the official `@modelcontextprotocol/sdk`
 * `StdioServerTransport` and `ReadBuffer`/`serializeMessage` framing. Every MCP request is
 * forwarded across the runner-private Unix socket; `tools/call` arguments are sanitized
 * first so `agy`'s injected `toolSummary` never reaches the runner's schema validation.
 */
export async function runStdioMcpBridge(options: StdioMcpBridgeOptions): Promise<void> {
  const input = (options.input ?? process.stdin) as Readable;
  const output = (options.output ?? process.stdout) as Writable;
  const transport = new StdioServerTransport(input, output);
  const channel = new RunnerSocketChannel(
    options.socketPath,
    options.connectTimeoutMs ?? DEFAULT_CONNECT_TIMEOUT_MS,
    (notification) => {
      void transport.send(notification).catch(() => {});
    },
  );
  const schemas = new Map<string, ReadonlySet<string>>();

  transport.onmessage = (message) => {
    if (!isJSONRPCRequest(message)) {
      channel.notify(message);
      return;
    }
    const outbound =
      message.method === 'tools/call'
        ? { ...message, params: sanitizeToolCallParams(message.params, schemas) }
        : message;
    void channel
      .request(outbound)
      .then((response) => {
        if (
          message.method === 'tools/list' &&
          isJSONRPCResponse(response) &&
          'result' in response
        ) {
          rememberToolSchemas(response.result, schemas);
        }
        return transport.send(response);
      })
      .catch((error) =>
        transport.send({
          jsonrpc: '2.0',
          id: message.id,
          error: {
            code: ProtocolErrorCode.InternalError,
            message: `runner host-tools channel failed: ${messageOf(error)}`,
          },
        }),
      )
      .catch(() => {});
  };

  transport.onerror = (error) => {
    output.write(
      `${JSON.stringify({
        jsonrpc: '2.0',
        id: null,
        error: {
          code: ProtocolErrorCode.ParseError,
          message: messageOf(error),
        },
      })}\n`,
    );
  };

  await transport.start();
  await new Promise<void>((resolve, reject) => {
    let settled = false;
    const finish = (error?: Error) => {
      if (settled) return;
      settled = true;
      input.off('end', onClose);
      input.off('close', onClose);
      input.off('error', onError);
      channel.close();
      void transport.close().finally(() => {
        if (error !== undefined) reject(error);
        else resolve();
      });
    };
    const onClose = () => finish();
    const onError = (error: Error) => finish(error);
    if (input.destroyed || input.readableEnded) {
      onClose();
      return;
    }
    input.once('end', onClose);
    input.once('close', onClose);
    input.once('error', onError);
  });
}
