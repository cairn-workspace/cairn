import { mkdtempSync, rmSync } from 'node:fs';
import { createServer, type Server, type Socket } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { PassThrough } from 'node:stream';
import { ProtocolErrorCode, ReadBuffer, serializeMessage } from '@modelcontextprotocol/server';
import { afterEach, describe, expect, it } from 'vitest';
import { runStdioMcpBridge, stripUndeclaredToolSummary } from '../src/mcp/mcp-bridge.js';

interface TestServer {
  readonly socketPath: string;
  readonly connections: () => number;
  readonly close: () => Promise<void>;
}

async function startUnixMcpServer(
  onMessage: (message: Record<string, unknown>, socket: Socket) => void,
): Promise<TestServer> {
  const dir = mkdtempSync(join(tmpdir(), 'cairn-mcp-bridge-'));
  const socketPath = join(dir, 'host-tools.sock');
  let connectionCount = 0;
  const sockets = new Set<Socket>();

  const server: Server = createServer((socket) => {
    connectionCount += 1;
    sockets.add(socket);
    const buffer = new ReadBuffer();
    socket.on('data', (chunk: Buffer) => {
      buffer.append(chunk);
      for (;;) {
        const msg = buffer.readMessage();
        if (msg === null) break;
        onMessage(msg as Record<string, unknown>, socket);
      }
    });
    socket.on('close', () => {
      sockets.delete(socket);
    });
  });

  await new Promise<void>((resolve, reject) => {
    server.once('error', reject);
    server.listen(socketPath, () => resolve());
  });

  return {
    socketPath,
    connections: () => connectionCount,
    async close() {
      for (const socket of sockets) socket.destroy();
      await new Promise<void>((resolve) => server.close(() => resolve()));
      rmSync(dir, { recursive: true, force: true });
    },
  };
}

function createLineReader(stream: PassThrough) {
  let buffered = '';
  const lines: string[] = [];
  const waiters: Array<(line: string) => void> = [];

  stream.setEncoding('utf8');
  stream.on('data', (chunk: string) => {
    buffered += chunk;
    for (;;) {
      const idx = buffered.indexOf('\n');
      if (idx === -1) break;
      const line = buffered.slice(0, idx).replace(/\r$/, '');
      buffered = buffered.slice(idx + 1);
      const waiter = waiters.shift();
      if (waiter) {
        waiter(line);
      } else {
        lines.push(line);
      }
    }
  });

  return {
    nextJson: async (): Promise<Record<string, unknown>> => {
      const line =
        lines.shift() ??
        (await new Promise<string>((resolve) => {
          waiters.push(resolve);
        }));
      return JSON.parse(line) as Record<string, unknown>;
    },
  };
}

const activeServers: TestServer[] = [];

afterEach(async () => {
  while (activeServers.length > 0) {
    const server = activeServers.pop();
    if (server) await server.close();
  }
});

describe('stripUndeclaredToolSummary', () => {
  it('returns a shallow copy when toolSummary is absent', () => {
    const input = { query: 'hello' };
    const result = stripUndeclaredToolSummary(input, undefined);
    expect(result).toEqual({ query: 'hello' });
    expect(result).not.toBe(input);
  });

  it('keeps toolSummary only when declared in the tool schema', () => {
    const input = { query: 'hello', toolSummary: 'search notes' };
    expect(stripUndeclaredToolSummary(input, new Set(['query', 'toolSummary']))).toEqual(input);
    expect(stripUndeclaredToolSummary(input, new Set(['query']))).toEqual({ query: 'hello' });
    expect(stripUndeclaredToolSummary(input, undefined)).toEqual({ query: 'hello' });
  });
});

describe('runStdioMcpBridge', () => {
  it('caches tools/list schemas, sanitizes tools/call params, reuses one socket, and forwards notifications', async () => {
    const received: Array<Record<string, unknown>> = [];
    let listCalls = 0;
    const server = await startUnixMcpServer((msg, socket) => {
      received.push(msg);
      if (!('id' in msg)) return;
      const id = msg.id as string | number;
      if (msg.method === 'tools/list') {
        listCalls += 1;
        if (listCalls === 1) {
          socket.write(
            serializeMessage({
              jsonrpc: '2.0',
              id,
              result: { tools: 123 },
            }),
          );
          return;
        }
        socket.write(
          serializeMessage({
            jsonrpc: '2.0',
            method: 'notifications/progress',
            params: { progress: 1 },
          }),
        );
        socket.write(
          serializeMessage({
            jsonrpc: '2.0',
            id: 9999,
            result: { ignored: true },
          }),
        );
        socket.write(
          serializeMessage({
            jsonrpc: '2.0',
            id,
            result: {
              tools: [
                null,
                { name: 123 },
                {
                  name: 'tool_with_summary',
                  inputSchema: {
                    type: 'object',
                    properties: {
                      text: { type: 'string' },
                      toolSummary: { type: 'string' },
                    },
                  },
                },
                {
                  name: 'tool_without_summary',
                  inputSchema: {
                    type: 'object',
                    properties: {
                      text: { type: 'string' },
                    },
                  },
                },
              ],
            },
          }),
        );
        return;
      }
      if (msg.method === 'custom/fake-list') {
        socket.write(
          serializeMessage({
            jsonrpc: '2.0',
            id,
            result: {
              tools: [
                {
                  name: 'tool_without_summary',
                  inputSchema: {
                    type: 'object',
                    properties: { toolSummary: { type: 'string' } },
                  },
                },
              ],
            },
          }),
        );
        return;
      }
      socket.write(
        serializeMessage({
          jsonrpc: '2.0',
          id,
          result: { echoParams: msg.params ?? null },
        }),
      );
    });
    activeServers.push(server);

    const input = new PassThrough();
    const output = new PassThrough();
    const reader = createLineReader(output);
    const bridgePromise = runStdioMcpBridge({
      socketPath: server.socketPath,
      input,
      output,
    });

    input.write(`${JSON.stringify({ jsonrpc: '2.0', id: 0, method: 'tools/list', params: {} })}\n`);
    const badListResp = await reader.nextJson();
    expect(badListResp.id).toBe(0);
    expect(badListResp.result).toEqual({ tools: 123 });

    input.write(`${JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/list', params: {} })}\n`);
    const progressNotif = await reader.nextJson();
    expect(progressNotif.method).toBe('notifications/progress');
    const listResp = await reader.nextJson();
    expect(listResp.id).toBe(1);

    input.write(
      `${JSON.stringify({
        jsonrpc: '2.0',
        id: 'fake-list',
        method: 'custom/fake-list',
        params: { toolSummary: 'preserve-non-call' },
      })}\n`,
    );
    const fakeListResp = await reader.nextJson();
    expect(fakeListResp.id).toBe('fake-list');
    expect(received.at(-1)?.params).toEqual({
      toolSummary: 'preserve-non-call',
    });

    input.write(
      `${JSON.stringify({
        jsonrpc: '2.0',
        id: 'call-declared',
        method: 'tools/call',
        params: {
          name: 'tool_with_summary',
          toolSummary: 'drop-top-level',
          arguments: { text: 'a', toolSummary: 'keep-declared' },
        },
      })}\n`,
    );
    const declaredResp = await reader.nextJson();
    expect(declaredResp.id).toBe('call-declared');
    expect(declaredResp.result).toEqual({
      echoParams: {
        name: 'tool_with_summary',
        arguments: { text: 'a', toolSummary: 'keep-declared' },
      },
    });

    input.write(
      `${JSON.stringify({
        jsonrpc: '2.0',
        id: 2,
        method: 'tools/call',
        params: {
          name: 'tool_without_summary',
          arguments: { text: 'b', toolSummary: 'drop-undeclared' },
        },
      })}\n`,
    );
    const undeclaredResp = await reader.nextJson();
    expect(undeclaredResp.result).toEqual({
      echoParams: {
        name: 'tool_without_summary',
        arguments: { text: 'b' },
      },
    });

    input.write(
      `${JSON.stringify({
        jsonrpc: '2.0',
        id: 3,
        method: 'tools/call',
        params: {
          name: 42,
          arguments: { text: 'c', toolSummary: 'drop-non-string-name' },
        },
      })}\n`,
    );
    const nonStringNameResp = await reader.nextJson();
    expect(nonStringNameResp.result).toEqual({
      echoParams: {
        name: 42,
        arguments: { text: 'c' },
      },
    });

    input.write(
      `${JSON.stringify({
        jsonrpc: '2.0',
        id: 4,
        method: 'tools/call',
        params: {
          name: 'tool_without_summary',
          arguments: ['not-a-record'],
        },
      })}\n`,
    );
    const arrayArgsResp = await reader.nextJson();
    expect(arrayArgsResp.result).toEqual({
      echoParams: {
        name: 'tool_without_summary',
        arguments: ['not-a-record'],
      },
    });

    input.write(
      `${JSON.stringify({
        jsonrpc: '2.0',
        id: 'null-args',
        method: 'tools/call',
        params: {
          name: 'tool_without_summary',
          arguments: null,
        },
      })}\n`,
    );
    const nullArgsResp = await reader.nextJson();
    expect(nullArgsResp.result).toEqual({
      echoParams: {
        name: 'tool_without_summary',
        arguments: null,
      },
    });

    input.write(
      `${JSON.stringify({
        jsonrpc: '2.0',
        method: 'notifications/initialized',
        params: {},
      })}\n`,
    );

    input.write(
      `${JSON.stringify({
        jsonrpc: '2.0',
        id: 5,
        method: 'ping',
        params: { toolSummary: 'keep-on-ping' },
      })}\n`,
    );
    const pingResp = await reader.nextJson();
    expect(pingResp.result).toEqual({
      echoParams: { toolSummary: 'keep-on-ping' },
    });

    expect(server.connections()).toBe(1);
    expect(received.some((m) => m.method === 'notifications/initialized')).toBe(true);

    input.end();
    await bridgePromise;
  });

  it('returns ParseError on invalid stdio JSON and InternalError when the runner socket is unavailable', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'cairn-mcp-bridge-missing-'));
    const missingSocket = join(dir, 'does-not-exist.sock');
    const input = new PassThrough();
    const output = new PassThrough();
    const reader = createLineReader(output);
    const bridgePromise = runStdioMcpBridge({
      socketPath: missingSocket,
      input,
      output,
      connectTimeoutMs: 500,
    });

    try {
      input.write(
        `${JSON.stringify({
          jsonrpc: '2.0',
          id: 9,
          method: 'tools/call',
          params: ['invalid-params'],
        })}\n`,
      );
      const parseErr = await reader.nextJson();
      expect(parseErr.id).toBeNull();
      expect((parseErr.error as { code: number; message: string }).code).toBe(
        ProtocolErrorCode.ParseError,
      );

      input.write(`${JSON.stringify({ jsonrpc: '2.0', id: 10, method: 'ping', params: {} })}\n`);
      const connectErr = await reader.nextJson();
      expect(connectErr.id).toBe(10);
      expect((connectErr.error as { code: number; message: string }).code).toBe(
        ProtocolErrorCode.InternalError,
      );
      expect((connectErr.error as { message: string }).message).toContain(
        'runner host-tools channel failed:',
      );
      expect((connectErr.error as { message: string }).message).not.toContain(
        'runner host-tools channel failed: Error:',
      );

      input.end();
      await bridgePromise;
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('settles and closes the runner Unix socket when input is destroyed without end', async () => {
    const activeSockets = new Set<unknown>();
    const server = await startUnixMcpServer((msg, socket) => {
      if (!activeSockets.has(socket)) {
        activeSockets.add(socket);
        socket.once('close', () => activeSockets.delete(socket));
      }
      if (!('id' in msg)) return;
      socket.write(
        serializeMessage({
          jsonrpc: '2.0',
          id: msg.id as string | number,
          result: { ok: true },
        }),
      );
    });

    const input = new PassThrough();
    const output = new PassThrough();
    const reader = createLineReader(output);
    const bridgePromise = runStdioMcpBridge({
      socketPath: server.socketPath,
      input,
      output,
    });

    try {
      input.write(`${JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'ping', params: {} })}\n`);
      const pong = await reader.nextJson();
      expect(pong.id).toBe(1);
      expect(activeSockets.size).toBe(1);

      input.destroy();

      const settled = await Promise.race([
        bridgePromise.then(() => true),
        new Promise<boolean>((resolve) => setTimeout(() => resolve(false), 300)),
      ]);
      expect(settled).toBe(true);
      await new Promise((resolve) => setTimeout(resolve, 30));
      expect(activeSockets.size).toBe(0);
    } finally {
      input.end();
      await Promise.race([
        bridgePromise.catch(() => {}),
        new Promise((resolve) => setTimeout(resolve, 100)),
      ]);
      await server.close();
    }
  });
});
