import { mkdirSync, statSync } from 'node:fs';
import { connect } from 'node:net';
import { join } from 'node:path';
import { PassThrough } from 'node:stream';
import { describe, expect, test } from 'vitest';
import { makeTestTempDir, releaseTestTempDir } from '../../../scripts/testing/test-tmpdir.mjs';
import {
  buildCredentialFreeMcpServers,
  buildHostToolsBridgeMcpServer,
  type HostToolDefinition,
  startHostToolsBridge,
} from '../src/runtime/oar/mcp.js';
import { runStdioMcpBridge } from '../src/runtime/oar/mcp-bridge.js';

interface JsonRpcMessage {
  jsonrpc: '2.0';
  id?: number | string | null;
  method?: string;
  params?: unknown;
  result?: unknown;
  error?: { code: number; message: string };
}

function textOf(message: JsonRpcMessage): string {
  const result = message.result as
    | { content?: ReadonlyArray<{ type?: string; text?: string }> }
    | undefined;
  return result?.content?.[0]?.text ?? '';
}

function createStdioPeer() {
  const input = new PassThrough();
  const output = new PassThrough();
  const responses = new Map<string, (message: JsonRpcMessage) => void>();
  const early = new Map<string, JsonRpcMessage>();
  let buffer = '';

  output.setEncoding('utf8');
  output.on('data', (chunk: string) => {
    buffer += chunk;
    for (;;) {
      const newline = buffer.indexOf('\n');
      if (newline < 0) break;
      const line = buffer.slice(0, newline).trim();
      buffer = buffer.slice(newline + 1);
      if (line === '') continue;
      const message = JSON.parse(line) as JsonRpcMessage;
      if (message.id === undefined || message.id === null) continue;
      const key = String(message.id);
      const waiter = responses.get(key);
      if (waiter === undefined) {
        early.set(key, message);
        continue;
      }
      responses.delete(key);
      waiter(message);
    }
  });

  return {
    input,
    output,
    send(message: JsonRpcMessage): void {
      input.write(`${JSON.stringify(message)}\n`);
    },
    async response(id: number | string): Promise<JsonRpcMessage> {
      const key = String(id);
      const ready = early.get(key);
      if (ready !== undefined) {
        early.delete(key);
        return ready;
      }
      return await new Promise<JsonRpcMessage>((resolve, reject) => {
        const timer = setTimeout(() => {
          responses.delete(key);
          reject(new Error(`no bridge response for id ${key}`));
        }, 5_000);
        responses.set(key, (message) => {
          clearTimeout(timer);
          resolve(message);
        });
      });
    },
    end(): void {
      input.end();
    },
  };
}

async function rawChannelRoundTrip(
  socketPath: string,
  message: JsonRpcMessage,
): Promise<JsonRpcMessage> {
  return await new Promise<JsonRpcMessage>((resolve, reject) => {
    const socket = connect({ path: socketPath });
    let buffer = '';
    const timer = setTimeout(() => {
      socket.destroy();
      reject(new Error('runner channel response timeout'));
    }, 5_000);
    socket.setEncoding('utf8');
    socket.on('data', (chunk: string) => {
      buffer += chunk;
      const newline = buffer.indexOf('\n');
      if (newline < 0) return;
      clearTimeout(timer);
      socket.end();
      resolve(JSON.parse(buffer.slice(0, newline)) as JsonRpcMessage);
    });
    socket.on('error', (error) => {
      clearTimeout(timer);
      reject(error);
    });
    socket.write(`${JSON.stringify(message)}\n`);
  });
}

function probeEchoTool(seen: Array<Record<string, unknown>>): HostToolDefinition {
  return {
    name: 'probe_echo',
    description: 'Echo probe text',
    inputSchema: {
      type: 'object',
      properties: { text: { type: 'string' } },
      required: ['text'],
      additionalProperties: false,
    },
    invoke: (arguments_) => {
      seen.push({ ...arguments_ });
      return `echo:${String(arguments_.text)}`;
    },
  };
}

function askUserTool(answers: string[], seen: Array<Record<string, unknown>>): HostToolDefinition {
  return {
    name: 'ask_user',
    description: 'Ask the owner a question and wait for the answer',
    inputSchema: {
      type: 'object',
      properties: {
        question: { type: 'string' },
        options: { type: 'array', items: { type: 'string' } },
      },
      required: ['question'],
      additionalProperties: false,
    },
    invoke: (arguments_) => {
      seen.push({ ...arguments_ });
      return JSON.stringify({ answer: answers.shift() ?? null });
    },
  };
}

describe('credential-free host-tools MCP config', () => {
  test('generates a stdio entry with no env, headers, bearer token, or secret in config or argv', async () => {
    const directory = makeTestTempDir('oar-mcp-config-');
    const bridge = await startHostToolsBridge({
      directory,
      sessionId: 'session-1',
      tools: [probeEchoTool([])],
    });
    try {
      const config = buildHostToolsBridgeMcpServer({
        runnerCommand: '/opt/cairn/cairn-runner',
        socketPath: bridge.socketPath,
      });
      expect(config).toEqual({
        name: 'cairn',
        command: '/opt/cairn/cairn-runner',
        args: ['mcp-bridge', '--socket', bridge.socketPath],
        origin: 'hostTools',
      });
      expect(config).not.toHaveProperty('env');
      expect(config).not.toHaveProperty('headers');
      expect(config).not.toHaveProperty('url');
      expect(config).not.toHaveProperty('type');

      const serialized = JSON.stringify(config);
      for (const leaked of [
        /Bearer\s/i,
        /sk-[A-Za-z0-9]/i,
        /\btoken\b/i,
        /\bsecret\b/i,
        /\bapi[_-]?key\b/i,
        /authorization/i,
      ]) {
        expect(serialized).not.toMatch(leaked);
      }
      if (!('args' in config)) throw new Error('expected a stdio MCP server');
      expect((config.args ?? []).some((argument) => /token|secret|bearer/i.test(argument))).toBe(
        false,
      );

      const socket = statSync(bridge.socketPath);
      expect(socket.isSocket()).toBe(true);
      expect(socket.mode & 0o777).toBe(0o600);
      expect(statSync(directory).mode & 0o777).toBe(0o700);
    } finally {
      await bridge.close();
      releaseTestTempDir(directory);
    }
  });

  test('refuses a runner argument prefix that carries credential-shaped values', () => {
    expect(() =>
      buildHostToolsBridgeMcpServer({
        runnerCommand: '/opt/cairn/cairn-runner',
        runnerArgs: ['mcp-bridge', '--token', 'sk-test-secret-value'],
        socketPath: '/tmp/cairn-private/oar.sock',
      }),
    ).toThrow(/credential/i);
    expect(() =>
      buildCredentialFreeMcpServers([
        { name: 'hosttools', command: '/opt/cairn/cairn-runner', args: ['--password=hunter2'] },
      ]),
    ).toThrow(/credential/i);
  });
});

describe('stdio mcp-bridge sanitization', () => {
  test('strips the undeclared toolSummary that agy injects before runner schema validation', async () => {
    const directory = makeTestTempDir('oar-mcp-summary-');
    const seen: Array<Record<string, unknown>> = [];
    const bridge = await startHostToolsBridge({
      directory,
      sessionId: 'session-2',
      tools: [probeEchoTool(seen)],
    });
    const peer = createStdioPeer();
    const running = runStdioMcpBridge({
      socketPath: bridge.socketPath,
      input: peer.input,
      output: peer.output,
    });
    try {
      peer.send({
        jsonrpc: '2.0',
        id: 1,
        method: 'initialize',
        params: {
          protocolVersion: '2024-11-05',
          capabilities: {},
          clientInfo: { name: 'agy', version: '0.1.0' },
        },
      });
      expect((await peer.response(1)).result).toMatchObject({
        protocolVersion: '2024-11-05',
        capabilities: { tools: {} },
        serverInfo: { name: 'cairn' },
      });

      peer.send({ jsonrpc: '2.0', id: 2, method: 'tools/list' });
      expect((await peer.response(2)).result).toMatchObject({
        tools: [{ name: 'probe_echo' }, { name: 'mcp_execute_js' }, { name: 'query_result' }],
      });

      peer.send({
        jsonrpc: '2.0',
        id: 3,
        method: 'tools/call',
        params: {
          name: 'probe_echo',
          arguments: { text: 'agy', toolSummary: 'agy injected summary' },
        },
      });
      const call = await peer.response(3);
      expect(call.error).toBeUndefined();
      expect(textOf(call)).toBe('echo:agy');
      expect(seen).toEqual([{ text: 'agy' }]);
    } finally {
      peer.end();
      await running;
      await bridge.close();
      releaseTestTempDir(directory);
    }
  });

  test('the runner schema still rejects an unsanitized toolSummary sent straight to the socket', async () => {
    const directory = makeTestTempDir('oar-mcp-reject-');
    const seen: Array<Record<string, unknown>> = [];
    const bridge = await startHostToolsBridge({
      directory,
      sessionId: 'session-3',
      tools: [probeEchoTool(seen)],
    });
    try {
      const response = await rawChannelRoundTrip(bridge.socketPath, {
        jsonrpc: '2.0',
        id: 7,
        method: 'tools/call',
        params: {
          name: 'probe_echo',
          arguments: { text: 'agy', toolSummary: 'agy injected summary' },
        },
      });
      expect(response.error?.code).toBe(-32602);
      expect(response.error?.message).toMatch(/toolSummary/);
      expect(seen).toEqual([]);
    } finally {
      await bridge.close();
      releaseTestTempDir(directory);
    }
  });
});

describe('stdio mcp-bridge Unix-socket round trip', () => {
  test('initialize, tools/list, and tools/call reach host ask_user and probe_echo tools end to end', async () => {
    const directory = makeTestTempDir('oar-mcp-roundtrip-');
    const probeSeen: Array<Record<string, unknown>> = [];
    const askSeen: Array<Record<string, unknown>> = [];
    const bridge = await startHostToolsBridge({
      directory,
      sessionId: 'session/4 unsafe',
      tools: [probeEchoTool(probeSeen), askUserTool(['blue'], askSeen)],
    });
    const peer = createStdioPeer();
    const running = runStdioMcpBridge({
      socketPath: bridge.socketPath,
      input: peer.input,
      output: peer.output,
    });
    try {
      peer.send({
        jsonrpc: '2.0',
        id: 'init',
        method: 'initialize',
        params: {
          protocolVersion: '2025-06-18',
          capabilities: {},
          clientInfo: { name: 'agy', version: '0.1.0' },
        },
      });
      const initialized = await peer.response('init');
      expect(initialized.error).toBeUndefined();
      expect(initialized.result).toMatchObject({ protocolVersion: '2025-06-18' });

      peer.send({ jsonrpc: '2.0', id: 'list', method: 'tools/list' });
      const listed = await peer.response('list');
      const toolNames = (listed.result as { tools: Array<{ name: string }> }).tools.map(
        (tool) => tool.name,
      );
      expect(toolNames).toEqual(['probe_echo', 'ask_user', 'mcp_execute_js', 'query_result']);

      peer.send({
        jsonrpc: '2.0',
        id: 'ask',
        method: 'tools/call',
        params: {
          name: 'ask_user',
          arguments: {
            question: 'Pick a color',
            options: ['red', 'blue'],
            toolSummary: 'agy injected summary',
          },
        },
      });
      const asked = await peer.response('ask');
      expect(asked.error).toBeUndefined();
      expect(textOf(asked)).toBe('{"answer":"blue"}');
      expect(askSeen).toEqual([{ question: 'Pick a color', options: ['red', 'blue'] }]);

      peer.send({
        jsonrpc: '2.0',
        id: 'echo',
        method: 'tools/call',
        params: { name: 'probe_echo', arguments: { text: 'agy' } },
      });
      expect(textOf(await peer.response('echo'))).toBe('echo:agy');
      expect(probeSeen).toEqual([{ text: 'agy' }]);

      const socket = statSync(bridge.socketPath);
      expect(socket.isSocket()).toBe(true);
      expect(socket.mode & 0o777).toBe(0o600);
    } finally {
      peer.end();
      await running;
      await bridge.close();
      releaseTestTempDir(directory);
    }
  });

  test('falls back to a compact private socket directory when the configured bridge directory exceeds sun_path', async () => {
    const root = makeTestTempDir('oar-mcp-deep-');
    const deepDir = join(root, 'nested-a'.repeat(5), 'nested-b'.repeat(5), 'nested-c'.repeat(5));
    mkdirSync(deepDir, { recursive: true, mode: 0o700 });
    const seen: Array<Record<string, unknown>> = [];
    const bridge = await startHostToolsBridge({
      directory: deepDir,
      sessionId: 'deep-session-0123456789abcdef',
      tools: [probeEchoTool(seen)],
    });
    const peer = createStdioPeer();
    const running = runStdioMcpBridge({
      socketPath: bridge.socketPath,
      input: peer.input,
      output: peer.output,
    });
    try {
      const limit = process.platform === 'darwin' ? 103 : 107;
      expect(Buffer.byteLength(bridge.socketPath)).toBeLessThanOrEqual(limit);
      expect(statSync(bridge.socketPath).isSocket()).toBe(true);
      expect(statSync(bridge.socketPath).mode & 0o777).toBe(0o600);
      expect(bridge.socketPath).toMatch(/^\/tmp\/cairn-mcp-[0-9a-f]{16}\.sock$/);

      peer.send({
        jsonrpc: '2.0',
        id: 'init',
        method: 'initialize',
        params: {
          protocolVersion: '2025-06-18',
          capabilities: {},
          clientInfo: { name: 'agy', version: '0.1.0' },
        },
      });
      expect((await peer.response('init')).error).toBeUndefined();

      peer.send({ jsonrpc: '2.0', id: 'list', method: 'tools/list' });
      const listed = await peer.response('list');
      expect(
        (listed.result as { tools: Array<{ name: string }> }).tools.map((t) => t.name),
      ).toEqual(['probe_echo', 'mcp_execute_js', 'query_result']);
    } finally {
      peer.end();
      await running;
      await bridge.close();
      releaseTestTempDir(root);
    }
  });
});

describe('worker connector host tools', () => {
  test('lists connector tools from provided descriptors and invokes via machine-authenticated gateway route', async () => {
    const { createServer } = await import('node:http');
    const { createOarHostTools } = await import('../src/cli.js');
    const { saveMachineJson, statePaths } = await import('../src/machine/state.js');

    const home = makeTestTempDir('oar-connector-home-');
    const paths = statePaths(home);
    saveMachineJson(paths, {
      machineId: 'machine-1',
      token: 'a'.repeat(64),
      teamId: 'team-1',
      serverUrl: 'http://127.0.0.1:9',
    });

    const requests: Array<{
      method: string;
      url: string;
      auth: string | undefined;
      body: unknown;
    }> = [];
    const server = createServer((req, res) => {
      let raw = '';
      req.setEncoding('utf8');
      req.on('data', (chunk) => {
        raw += chunk;
      });
      req.on('end', () => {
        requests.push({
          method: req.method ?? '',
          url: req.url ?? '',
          auth: req.headers.authorization,
          body: raw ? JSON.parse(raw) : null,
        });
        res.setHeader('content-type', 'application/json');
        res.end(JSON.stringify({ output: 'connector-ok' }));
      });
    });
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    const address = server.address();
    if (address === null || typeof address === 'string') throw new Error('no address');
    const baseUrl = `http://127.0.0.1:${address.port}`;

    try {
      const tools = createOarHostTools(
        {
          serverUrl: baseUrl,
          foreground: true,
          teamId: 'team-1',
          name: 'runner',
          workspacesDir: join(home, 'workspaces'),
        } as never,
        paths,
        {
          cwd: home,
          sessionId: 'sess-1',
          runEpoch: () => 7,
          isClosed: () => false,
          onSessionClosed: () => {},
        },
        undefined,
        {
          connectorTools: [
            {
              name: 'connector_gmail__GMAIL_FETCH',
              description: 'Read mail',
              inputSchema: {
                type: 'object',
                properties: { max: { type: 'integer' } },
                required: ['max'],
              },
              annotations: { readOnlyHint: true },
            },
          ],
        },
      );

      const connector = tools.find((tool) => tool.name === 'connector_gmail__GMAIL_FETCH');
      expect(connector).toBeDefined();
      expect(connector?.inputSchema).toMatchObject({
        type: 'object',
        properties: { max: { type: 'integer' } },
      });
      expect(connector?.annotations).toMatchObject({ readOnlyHint: true });

      const serialized = JSON.stringify(tools);
      expect(serialized).not.toContain('a'.repeat(64));
      expect(serialized).not.toMatch(/Bearer\s/i);
      expect(serialized).not.toMatch(/mcp-secret-token/i);
      expect(serialized).not.toMatch(/api[_-]?key/i);

      const result = await connector?.invoke({ max: 5 });
      expect(result).toBe('connector-ok');
      expect(requests).toHaveLength(1);
      expect(requests[0]).toMatchObject({
        method: 'POST',
        url: '/api/machine/oar/connectors/call',
        auth: `Bearer ${'a'.repeat(64)}`,
      });
      expect(requests[0]?.body).toMatchObject({
        sessionId: 'sess-1',
        runEpoch: 7,
        toolName: 'connector_gmail__GMAIL_FETCH',
        arguments: { max: 5 },
      });
      const body = requests[0]?.body as { requestId?: unknown };
      expect(typeof body.requestId).toBe('string');
      expect((body.requestId as string).length).toBeGreaterThan(0);
    } finally {
      await new Promise<void>((resolve) => server.close(() => resolve()));
      releaseTestTempDir(home);
    }
  });
});
