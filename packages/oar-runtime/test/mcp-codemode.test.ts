import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { PassThrough } from 'node:stream';
import { TOOL_NAMES } from '@cairn/shared';
import { describe, expect, test } from 'vitest';
import {
  type HostToolDefinition,
  startHostToolsBridge,
  startHttpHostToolsBridge,
} from '../src/mcp/mcp.js';
import { runStdioMcpBridge } from '../src/mcp/mcp-bridge.js';
import {
  executeCodeModeScript,
  MCP_EXECUTE_JS_DESCRIPTOR,
  MCP_EXECUTE_JS_NAME,
} from '../src/mcp/mcp-codemode.js';
import { McpResultGate, QUERY_RESULT_TOOL_NAME } from '../src/mcp/mcp-result-gate.js';
import {
  CLAUDE_CODE_CLIENT_NAME,
  MCP_CALL_TOOL_NAME,
  MCP_SEARCH_TOOLS_NAME,
} from '../src/mcp/mcp-tool-economy.js';

interface JsonRpcMessage {
  jsonrpc: '2.0';
  id?: number | string | null;
  method?: string;
  params?: unknown;
  result?: unknown;
  error?: { code: number; message: string };
}

function createStdioPeer() {
  const input = new PassThrough();
  const output = new PassThrough();
  const waiters = new Map<string, (message: JsonRpcMessage) => void>();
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
      const waiter = waiters.get(key);
      if (waiter === undefined) early.set(key, message);
      else {
        waiters.delete(key);
        waiter(message);
      }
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
        const timer = setTimeout(() => reject(new Error(`no response for ${key}`)), 10_000);
        waiters.set(key, (message) => {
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

async function postHttpMcp(
  server: { url: string; headers?: Record<string, string> },
  body: Record<string, unknown>,
  sessionId?: string,
): Promise<{ status: number; sessionId?: string; message: JsonRpcMessage }> {
  const res = await fetch(server.url, {
    method: 'POST',
    headers: {
      ...(server.headers ?? {}),
      ...(sessionId ? { 'mcp-session-id': sessionId } : {}),
      'content-type': 'application/json',
      accept: 'application/json, text/event-stream',
    },
    body: JSON.stringify(body),
  });
  const text = await res.text();
  const nextSessionId = res.headers.get('mcp-session-id') ?? sessionId;
  return {
    status: res.status,
    ...(nextSessionId ? { sessionId: nextSessionId } : {}),
    message: JSON.parse(text) as JsonRpcMessage,
  };
}

describe('Plan A Code Mode (mcp_execute_js) QuickJS WASM sandbox', () => {
  test('protocol registers mcp_execute_js descriptor', () => {
    expect(TOOL_NAMES.mcpExecuteJs).toBe('mcp_execute_js');
    expect(MCP_EXECUTE_JS_NAME).toBe('mcp_execute_js');
    expect(MCP_EXECUTE_JS_DESCRIPTOR.alwaysLoad).toBe(true);
    expect(MCP_EXECUTE_JS_DESCRIPTOR.inputSchema.required).toEqual(['code']);
  });

  test('executes concurrent Promise.all multi-tool reads and filters large JSON inside sandbox', async () => {
    let inFlight = 0;
    let maxInFlight = 0;
    const tools: HostToolDefinition[] = [
      {
        name: 'list_machines',
        description: 'List machines',
        annotations: { readOnlyHint: true },
        inputSchema: { type: 'object', properties: {}, additionalProperties: false },
        invoke: async () => {
          inFlight += 1;
          maxInFlight = Math.max(maxInFlight, inFlight);
          await new Promise((r) => setTimeout(r, 40));
          inFlight -= 1;
          return JSON.stringify({
            machines: [
              { id: 'm1', name: 'mac-mini', online: true, freeSlots: 3 },
              { id: 'm2', name: 'tw-dev', online: true, freeSlots: 1 },
              { id: 'm3', name: 'offline-box', online: false, freeSlots: 0 },
            ],
          });
        },
      },
      {
        name: 'connector_gh__list_issues',
        description: 'List issues',
        annotations: { readOnlyHint: true },
        inputSchema: {
          type: 'object',
          properties: { repo: { type: 'string' } },
          required: ['repo'],
          additionalProperties: false,
        },
        invoke: async (args) => {
          inFlight += 1;
          maxInFlight = Math.max(maxInFlight, inFlight);
          await new Promise((r) => setTimeout(r, 40));
          inFlight -= 1;
          // Return >10KB raw payload so in-sandbox filtering proves inner results are NOT 8KB-gated
          return {
            repo: args.repo,
            issues: Array.from({ length: 120 }, (_, i) => ({
              number: i + 1,
              priority: i % 30 === 0 ? 'p0' : 'p2',
              title: `Issue #${i + 1} ${'padding '.repeat(12)}`,
            })),
          };
        },
      },
      {
        name: 'read_plain_note',
        description: 'Returns non-JSON text',
        annotations: { readOnlyHint: true },
        inputSchema: { type: 'object', properties: {} },
        invoke: () => 'plain-text-response',
      },
    ];

    const gate = new McpResultGate();
    const res = await executeCodeModeScript({
      code: `
        const [mRes, iRes, note] = await Promise.all([
          tools.list_machines(),
          tools['connector_gh__list_issues']({ repo: 'cairn-workspace/cairn' }),
          call('read_plain_note', {}),
        ]);
        const online = mRes.machines.filter((m) => m.online).map((m) => m.name);
        const p0 = iRes.issues.filter((it) => it.priority === 'p0').map((it) => it.number);
        return { online, p0, note };
      `,
      getTools: () => tools,
      resultGate: gate,
    });

    expect(res.isError).toBeUndefined();
    expect(maxInFlight).toBeGreaterThanOrEqual(2);
    const parsed = JSON.parse(res.content[0]?.text ?? '{}') as {
      online: string[];
      p0: number[];
      note: string;
    };
    expect(parsed).toEqual({
      online: ['mac-mini', 'tw-dev'],
      p0: [1, 31, 61, 91],
      note: 'plain-text-response',
    });
  });

  test('Plan A permits write/dispatch tools when ACL allows and denies when ACL forbids', async () => {
    const dispatched: Array<Record<string, unknown>> = [];
    const tools: HostToolDefinition[] = [
      {
        name: 'dispatch_task',
        description: 'Dispatch a task to a machine',
        annotations: { destructiveHint: false },
        inputSchema: {
          type: 'object',
          properties: { machine: { type: 'string' }, prompt: { type: 'string' } },
          required: ['machine', 'prompt'],
          additionalProperties: false,
        },
        invoke: (args) => {
          dispatched.push({ ...args });
          return { taskId: 'task-101', machine: args.machine };
        },
      },
      {
        name: 'get_secret',
        description: 'Read a secret',
        annotations: { readOnlyHint: true },
        inputSchema: {
          type: 'object',
          properties: { name: { type: 'string' } },
          required: ['name'],
          additionalProperties: false,
        },
        invoke: (args) => ({ value: `secret:${String(args.name)}` }),
      },
    ];

    const gate = new McpResultGate();
    const okWrite = await executeCodeModeScript({
      code: `
        const secret = await tools.get_secret({ name: 'GITHUB_TOKEN' });
        const task = await tools.dispatch_task({ machine: 'tw-dev', prompt: 'run tests' });
        return { task, hasSecret: secret.value === 'secret:GITHUB_TOKEN' };
      `,
      getTools: () => tools,
      acl: { allowedSecretNames: new Set(['GITHUB_TOKEN']) },
      resultGate: gate,
    });
    expect(okWrite.isError).toBeUndefined();
    expect(JSON.parse(okWrite.content[0]?.text ?? '{}')).toEqual({
      task: { taskId: 'task-101', machine: 'tw-dev' },
      hasSecret: true,
    });
    expect(dispatched).toEqual([{ machine: 'tw-dev', prompt: 'run tests' }]);

    // Denied by readOnly ACL
    const deniedWrite = await executeCodeModeScript({
      code: `return await tools.dispatch_task({ machine: 'tw-dev', prompt: 'blocked' });`,
      getTools: () => tools,
      acl: { readOnly: true },
      resultGate: gate,
    });
    expect(deniedWrite.isError).toBe(true);
    expect(deniedWrite.content[0]?.text).toMatch(/not permitted/i);

    // Denied by secret allowlist
    const deniedSecret = await executeCodeModeScript({
      code: `return await tools.get_secret({ name: 'OPENAI_API_KEY' });`,
      getTools: () => tools,
      acl: { allowedSecretNames: new Set(['GITHUB_TOKEN']) },
      resultGate: gate,
    });
    expect(deniedSecret.isError).toBe(true);
    expect(deniedSecret.content[0]?.text).toMatch(/not permitted/i);
  });

  test('blocks recursive invocation of meta-tools', async () => {
    const tools: HostToolDefinition[] = [
      {
        name: 'echo',
        inputSchema: { type: 'object', properties: {} },
        invoke: () => 'ok',
      },
    ];
    const gate = new McpResultGate();
    for (const meta of [
      MCP_EXECUTE_JS_NAME,
      MCP_CALL_TOOL_NAME,
      MCP_SEARCH_TOOLS_NAME,
      QUERY_RESULT_TOOL_NAME,
    ]) {
      const res = await executeCodeModeScript({
        code: `return await call(${JSON.stringify(meta)}, {});`,
        getTools: () => tools,
        resultGate: gate,
      });
      expect(res.isError).toBe(true);
      expect(res.content[0]?.text).toMatch(/meta-tool|recursively/i);
    }
  });

  test('returns structured validateToolArguments error cleanly', async () => {
    const tools: HostToolDefinition[] = [
      {
        name: 'strict_tool',
        inputSchema: {
          type: 'object',
          properties: { id: { type: 'string' } },
          required: ['id'],
          additionalProperties: false,
        },
        invoke: () => 'ok',
      },
    ];
    const gate = new McpResultGate();
    const res = await executeCodeModeScript({
      code: `return await tools.strict_tool({ extra: 123 });`,
      getTools: () => tools,
      resultGate: gate,
    });
    expect(res.isError).toBe(true);
    expect(res.content[0]?.text).toMatch(/missing required argument id/i);
  });

  test('reports syntax error and runtime throw with line info and captured logs without crashing host', async () => {
    const gate = new McpResultGate();
    const syntaxRes = await executeCodeModeScript({
      code: `const x = 1;\nconst y = ;`,
      getTools: () => [],
      resultGate: gate,
    });
    expect(syntaxRes.isError).toBe(true);
    expect(syntaxRes.content[0]?.text).toMatch(/SyntaxError/i);
    expect(syntaxRes.content[0]?.text).toMatch(/2/);

    const runtimeRes = await executeCodeModeScript({
      code: `console.log('before-crash', { step: 1 });\nconst x = 1;\nthrow new Error('boom-from-script');`,
      getTools: () => [],
      resultGate: gate,
    });
    expect(runtimeRes.isError).toBe(true);
    const runtimeText = runtimeRes.content[0]?.text ?? '';
    expect(runtimeText).toContain('boom-from-script');
    expect(runtimeText).toContain('before-crash');
    expect(runtimeText).toMatch(/line|3/);
  });

  test('hard-kills while(true) CPU infinite loop and async never-resolving Promise by deadline', async () => {
    const gate = new McpResultGate();
    const cpuStart = Date.now();
    const cpuRes = await executeCodeModeScript({
      code: `while (true) {}`,
      timeoutMs: 150,
      getTools: () => [],
      resultGate: gate,
    });
    expect(cpuRes.isError).toBe(true);
    expect(cpuRes.content[0]?.text).toMatch(/timed out|interrupted/i);
    expect(Date.now() - cpuStart).toBeLessThan(3_000);

    const asyncStart = Date.now();
    const asyncRes = await executeCodeModeScript({
      code: `await new Promise(() => {});`,
      timeoutMs: 150,
      getTools: () => [],
      resultGate: gate,
    });
    expect(asyncRes.isError).toBe(true);
    expect(asyncRes.content[0]?.text).toMatch(/timed out/i);
    expect(Date.now() - asyncStart).toBeLessThan(3_000);
  });

  test('stops runaway tool-call loop at maxCalls (25)', async () => {
    let calls = 0;
    const tools: HostToolDefinition[] = [
      {
        name: 'ping',
        annotations: { readOnlyHint: true },
        inputSchema: { type: 'object', properties: { i: { type: 'number' } } },
        invoke: (args) => {
          calls += 1;
          return { n: args.i };
        },
      },
    ];
    const gate = new McpResultGate();
    const res = await executeCodeModeScript({
      code: `
        for (let i = 0; i < 30; i += 1) {
          await tools.ping({ i });
        }
        return 'done';
      `,
      getTools: () => tools,
      resultGate: gate,
    });
    expect(res.isError).toBe(true);
    expect(calls).toBe(25);
    expect(res.content[0]?.text).toMatch(/25|maxCalls|limit/i);
  });

  test('rejects memory bomb via 64MB limit and exposes zero host globals', async () => {
    const gate = new McpResultGate();
    const globalsRes = await executeCodeModeScript({
      code: `
        return {
          process: typeof process,
          fetch: typeof fetch,
          require: typeof require,
          Buffer: typeof Buffer,
          fs: typeof fs,
        };
      `,
      getTools: () => [],
      resultGate: gate,
    });
    expect(globalsRes.isError).toBeUndefined();
    expect(JSON.parse(globalsRes.content[0]?.text ?? '{}')).toEqual({
      process: 'undefined',
      fetch: 'undefined',
      require: 'undefined',
      Buffer: 'undefined',
      fs: 'undefined',
    });

    const memRes = await executeCodeModeScript({
      code: `
        const chunks = [];
        for (let i = 0; i < 200; i += 1) {
          chunks.push('A'.repeat(1024 * 1024));
        }
        return chunks.length;
      `,
      getTools: () => [],
      resultGate: gate,
    });
    expect(memRes.isError).toBe(true);
    expect(memRes.content[0]?.text).toMatch(/memory|out of memory/i);
  });

  test('routes final oversized return value through 8KB McpResultGate', async () => {
    const gate = new McpResultGate();
    const res = await executeCodeModeScript({
      code: `return { items: Array.from({ length: 400 }, (_, i) => ({ id: i, text: 'val-' + i + 'x'.repeat(25) })) };`,
      getTools: () => [],
      resultGate: gate,
    });
    expect(res.isError).toBeUndefined();
    const envelope = JSON.parse(res.content[0]?.text ?? '{}') as {
      truncated?: boolean;
      resultId?: string;
    };
    expect(envelope.truncated).toBe(true);
    expect(typeof envelope.resultId).toBe('string');
    expect(gate.has(envelope.resultId ?? '')).toBe(true);
  });

  test('both Unix Socket and HTTP MCP bridges expose mcp_search_tools + mcp_execute_js and execute scripts end-to-end', async () => {
    const tools: HostToolDefinition[] = Array.from({ length: 22 }, (_, i) => ({
      name: `tool_${String(i + 1).padStart(2, '0')}`,
      description: `Synthetic tool ${i + 1}`,
      alwaysLoad: i === 0,
      annotations: { readOnlyHint: true },
      inputSchema: {
        type: 'object',
        properties: { n: { type: 'number' } },
        additionalProperties: false,
      },
      invoke: (args) => ({ idx: i + 1, doubled: Number(args.n ?? 0) * 2 }),
    }));

    const directory = mkdtempSync(join(tmpdir(), 'oar-codemode-dual-'));
    const unixBridge = await startHostToolsBridge({
      directory,
      sessionId: 'codemode-unix',
      tools,
      codeMode: { enabled: true },
    });
    const httpBridge = await startHttpHostToolsBridge({
      serverName: 'cairn_codemode_http',
      tools,
      codeMode: { enabled: true },
    });
    const claudeHttpBridge = await startHttpHostToolsBridge({
      serverName: 'cairn_codemode_claude',
      clientName: CLAUDE_CODE_CLIENT_NAME,
      tools,
      codeMode: { enabled: true },
    });
    const peer = createStdioPeer();
    const running = runStdioMcpBridge({
      socketPath: unixBridge.socketPath,
      input: peer.input,
      output: peer.output,
    });

    try {
      // 1. Unix Socket bridge (non-Claude over maxDirectTools)
      peer.send({
        jsonrpc: '2.0',
        id: 'init',
        method: 'initialize',
        params: {
          protocolVersion: '2025-03-26',
          capabilities: {},
          clientInfo: { name: 'codex-cli', version: '1.0.0' },
        },
      });
      await peer.response('init');
      peer.send({ jsonrpc: '2.0', method: 'notifications/initialized' });
      peer.send({ jsonrpc: '2.0', id: 'list', method: 'tools/list' });
      const unixListed = (
        (await peer.response('list')).result as { tools: Array<{ name: string }> }
      ).tools.map((t) => t.name);
      expect(unixListed).toEqual([
        'tool_01',
        MCP_SEARCH_TOOLS_NAME,
        MCP_CALL_TOOL_NAME,
        MCP_EXECUTE_JS_NAME,
        QUERY_RESULT_TOOL_NAME,
      ]);

      peer.send({
        jsonrpc: '2.0',
        id: 'exec-unix',
        method: 'tools/call',
        params: {
          name: MCP_EXECUTE_JS_NAME,
          arguments: {
            code: `
              const [a, b] = await Promise.all([tools.tool_02({ n: 5 }), tools.tool_22({ n: 7 })]);
              return { sum: a.doubled + b.doubled, indices: [a.idx, b.idx] };
            `,
          },
        },
      });
      const unixExec = await peer.response('exec-unix');
      expect(unixExec.error).toBeUndefined();
      expect(
        JSON.parse(
          (unixExec.result as { content: Array<{ text: string }> }).content[0]?.text ?? '{}',
        ),
      ).toEqual({ sum: 24, indices: [2, 22] });

      // 2. HTTP bridge (non-Claude over maxDirectTools -> unified toolEconomy + mcp_execute_js)
      const httpServer = httpBridge.server as { url: string; headers?: Record<string, string> };
      const initHttp = await postHttpMcp(httpServer, {
        jsonrpc: '2.0',
        id: 'http-init',
        method: 'initialize',
        params: {
          protocolVersion: '2025-03-26',
          capabilities: {},
          clientInfo: { name: 'opencode', version: '1.0.0' },
        },
      });
      expect(initHttp.status).toBe(200);
      const listHttp = await postHttpMcp(
        httpServer,
        { jsonrpc: '2.0', id: 'http-list', method: 'tools/list' },
        initHttp.sessionId,
      );
      const httpNames = (listHttp.message.result as { tools: Array<{ name: string }> }).tools.map(
        (t) => t.name,
      );
      expect(httpNames).toEqual([
        'tool_01',
        MCP_SEARCH_TOOLS_NAME,
        MCP_CALL_TOOL_NAME,
        MCP_EXECUTE_JS_NAME,
        QUERY_RESULT_TOOL_NAME,
      ]);

      // Search via HTTP mcp_search_tools
      const searchHttp = await postHttpMcp(
        httpServer,
        {
          jsonrpc: '2.0',
          id: 'http-search',
          method: 'tools/call',
          params: { name: MCP_SEARCH_TOOLS_NAME, arguments: { query: 'tool_19', limit: 2 } },
        },
        initHttp.sessionId,
      );
      const searchPayload = JSON.parse(
        (searchHttp.message.result as { content: Array<{ text: string }> }).content[0]?.text ??
          '{}',
      ) as { matches: Array<{ name: string }> };
      expect(searchPayload.matches[0]?.name).toBe('tool_19');

      // Execute via HTTP mcp_execute_js
      const execHttp = await postHttpMcp(
        httpServer,
        {
          jsonrpc: '2.0',
          id: 'http-exec',
          method: 'tools/call',
          params: {
            name: MCP_EXECUTE_JS_NAME,
            arguments: {
              code: `
                const [a, b] = await Promise.all([tools.tool_03({ n: 4 }), tools.tool_19({ n: 10 })]);
                return { total: a.doubled + b.doubled };
              `,
            },
          },
        },
        initHttp.sessionId,
      );
      expect(
        JSON.parse(
          (execHttp.message.result as { content: Array<{ text: string }> }).content[0]?.text ??
            '{}',
        ),
      ).toEqual({ total: 28 });

      // 3. Claude HTTP bridge keeps all permitted tools + mcp_execute_js + query_result
      const claudeServer = claudeHttpBridge.server as {
        url: string;
        headers?: Record<string, string>;
      };
      const initClaude = await postHttpMcp(claudeServer, {
        jsonrpc: '2.0',
        id: 'claude-init',
        method: 'initialize',
        params: {
          protocolVersion: '2025-03-26',
          capabilities: {},
          clientInfo: { name: CLAUDE_CODE_CLIENT_NAME, version: '2.0.0' },
        },
      });
      const listClaude = await postHttpMcp(
        claudeServer,
        { jsonrpc: '2.0', id: 'claude-list', method: 'tools/list' },
        initClaude.sessionId,
      );
      const claudeNames = (
        listClaude.message.result as { tools: Array<{ name: string }> }
      ).tools.map((t) => t.name);
      expect(claudeNames.length).toBe(24); // 22 tools + mcp_execute_js + query_result
      expect(claudeNames).toContain(MCP_EXECUTE_JS_NAME);
      expect(claudeNames).toContain(QUERY_RESULT_TOOL_NAME);
      expect(claudeNames).not.toContain(MCP_SEARCH_TOOLS_NAME);
    } finally {
      peer.end();
      await running;
      await unixBridge.close();
      await httpBridge.close();
      await claudeHttpBridge.close();
      rmSync(directory, { recursive: true, force: true });
    }
  });
});
