import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { PassThrough } from 'node:stream';
import { describe, expect, test } from 'vitest';
import { oarWorkerSessionOptions } from '../src/engine/session-options.js';
import { type HostToolDefinition, startHostToolsBridge } from '../src/mcp/mcp.js';
import { runStdioMcpBridge } from '../src/mcp/mcp-bridge.js';
import { MCP_EXECUTE_JS_NAME } from '../src/mcp/mcp-codemode.js';
import { McpResultGate, QUERY_RESULT_TOOL_NAME } from '../src/mcp/mcp-result-gate.js';
import {
  buildEconomyToolsList,
  MCP_CALL_TOOL_DESCRIPTOR,
  MCP_CALL_TOOL_NAME,
  MCP_SEARCH_TOOLS_DESCRIPTOR,
  MCP_SEARCH_TOOLS_NAME,
  searchToolsBm25f,
  tokenizeText,
} from '../src/mcp/mcp-tool-economy.js';

interface JsonRpcMessage {
  jsonrpc: '2.0';
  id?: number | string | null;
  method?: string;
  params?: unknown;
  result?: unknown;
  error?: { code: number; message: string };
}

function tempDir(prefix: string): string {
  return mkdtempSync(join(tmpdir(), prefix));
}

function cleanupTempDir(path: string): void {
  rmSync(path, { recursive: true, force: true });
}

function createStdioPeer() {
  const input = new PassThrough();
  const output = new PassThrough();
  const waiters = new Map<string, (message: JsonRpcMessage) => void>();
  const early = new Map<string, JsonRpcMessage>();
  const notifications: JsonRpcMessage[] = [];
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
      if (message.id === undefined || message.id === null) {
        notifications.push(message);
        continue;
      }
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
    notifications,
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
        const timer = setTimeout(() => reject(new Error(`no response for ${key}`)), 5_000);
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

async function initializePeer(
  peer: ReturnType<typeof createStdioPeer>,
  clientName: string,
): Promise<JsonRpcMessage> {
  peer.send({
    jsonrpc: '2.0',
    id: 'init',
    method: 'initialize',
    params: {
      protocolVersion: '2025-03-26',
      capabilities: {},
      clientInfo: { name: clientName, version: '1.0.0' },
    },
  });
  const initResponse = await peer.response('init');
  peer.send({ jsonrpc: '2.0', method: 'notifications/initialized' });
  return initResponse;
}

function makeDummyTools(count: number, alwaysLoadNames = new Set<string>()): HostToolDefinition[] {
  return Array.from({ length: count }, (_, idx) => {
    const name = `tool_${String(idx + 1).padStart(2, '0')}`;
    return {
      name,
      description: `Synthetic tool number ${idx + 1}`,
      alwaysLoad: alwaysLoadNames.has(name),
      annotations: { readOnlyHint: true },
      inputSchema: {
        type: 'object',
        properties: { value: { type: 'string' } },
        required: ['value'],
        additionalProperties: false,
      },
      invoke: (args) => `${name}:${String(args.value)}`,
    };
  });
}

describe('P1-1 dual-path MCP tool economy', () => {
  test('tags alwaysLoad tools with anthropic/alwaysLoad for Claude Code clients', async () => {
    const directory = tempDir('oar-economy-claude-');
    const tools = makeDummyTools(25, new Set(['tool_01', 'tool_15']));
    const bridge = await startHostToolsBridge({
      directory,
      sessionId: 'claude-session',
      tools,
    });
    const peer = createStdioPeer();
    const running = runStdioMcpBridge({
      socketPath: bridge.socketPath,
      input: peer.input,
      output: peer.output,
    });
    try {
      const init = await initializePeer(peer, 'claude-code');
      expect(init.error).toBeUndefined();
      expect(init.result).toMatchObject({
        capabilities: { tools: { listChanged: true } },
      });

      peer.send({ jsonrpc: '2.0', id: 'list', method: 'tools/list' });
      const listed = await peer.response('list');
      expect(listed.error).toBeUndefined();
      const listedTools = (listed.result as { tools: Array<Record<string, unknown>> }).tools;
      expect(listedTools.length).toBe(26); // 25 built-in tools + query_result (no mcp_execute_js without external connectors)

      const tool01 = listedTools.find((t) => t.name === 'tool_01');
      const tool02 = listedTools.find((t) => t.name === 'tool_02');
      const tool15 = listedTools.find((t) => t.name === 'tool_15');
      const executeJs = listedTools.find((t) => t.name === MCP_EXECUTE_JS_NAME);
      const queryResult = listedTools.find((t) => t.name === QUERY_RESULT_TOOL_NAME);

      expect(tool01?._meta).toEqual({ 'anthropic/alwaysLoad': true });
      expect(tool15?._meta).toEqual({ 'anthropic/alwaysLoad': true });
      expect(tool02?._meta).toBeUndefined();
      expect(executeJs).toBeUndefined();
      expect(queryResult?._meta).toEqual({ 'anthropic/alwaysLoad': true });
    } finally {
      peer.end();
      await running;
      await bridge.close();
      cleanupTempDir(directory);
    }
  });

  test('switches non-Claude CLI over maxDirectTools to fixed meta-tools without list_changed', async () => {
    const directory = tempDir('oar-economy-nonclaude-');
    const tools: HostToolDefinition[] = [
      ...makeDummyTools(22, new Set(['tool_01'])),
      {
        name: 'github_create_issue',
        description: 'Create a GitHub issue in a repository',
        annotations: { destructiveHint: true },
        inputSchema: {
          type: 'object',
          properties: {
            repo: { type: 'string' },
            title: { type: 'string' },
            issueBody: { type: 'string' },
          },
          required: ['repo', 'title'],
          additionalProperties: false,
        },
        invoke: (args) => ({ created: `${String(args.repo)}:${String(args.title)}` }),
      },
      {
        name: 'get_secret',
        description: 'Read a session secret',
        annotations: { readOnlyHint: true },
        inputSchema: {
          type: 'object',
          properties: { name: { type: 'string' } },
          required: ['name'],
          additionalProperties: false,
        },
        invoke: (args) => `secret:${String(args.name)}`,
      },
    ];
    const bridge = await startHostToolsBridge({
      directory,
      sessionId: 'codex-session',
      acl: {
        allowedSecretNames: new Set(['GITHUB_TOKEN']),
      },
      tools,
    });
    const peer = createStdioPeer();
    const running = runStdioMcpBridge({
      socketPath: bridge.socketPath,
      input: peer.input,
      output: peer.output,
    });
    try {
      await initializePeer(peer, 'codex-cli');
      peer.send({ jsonrpc: '2.0', id: 'list', method: 'tools/list' });
      const listed = await peer.response('list');
      const listedTools = (listed.result as { tools: Array<{ name: string }> }).tools;
      expect(listedTools.map((t) => t.name)).toEqual([
        'tool_01',
        MCP_SEARCH_TOOLS_NAME,
        MCP_CALL_TOOL_NAME,
        QUERY_RESULT_TOOL_NAME,
      ]);

      // Search by schema property name (`issueBody`) and keyword
      peer.send({
        jsonrpc: '2.0',
        id: 'search',
        method: 'tools/call',
        params: {
          name: MCP_SEARCH_TOOLS_NAME,
          arguments: { query: 'github issueBody', limit: 3 },
        },
      });
      const searchRes = await peer.response('search');
      expect(searchRes.error).toBeUndefined();
      const searchPayload = JSON.parse(
        (searchRes.result as { content: Array<{ text: string }> }).content[0]?.text ?? '{}',
      ) as { matches: Array<{ name: string; score: number }> };
      expect(searchPayload.matches[0]?.name).toBe('github_create_issue');

      // Dispatch via mcp_call_tool
      peer.send({
        jsonrpc: '2.0',
        id: 'call-meta',
        method: 'tools/call',
        params: {
          name: MCP_CALL_TOOL_NAME,
          arguments: {
            name: 'github_create_issue',
            arguments: { repo: 'cairn', title: 'P1' },
          },
        },
      });
      const callMetaRes = await peer.response('call-meta');
      expect(callMetaRes.error).toBeUndefined();
      expect(
        JSON.parse(
          (callMetaRes.result as { content: Array<{ text: string }> }).content[0]?.text ?? '{}',
        ),
      ).toEqual({ created: 'cairn:P1' });

      // Enforce secret ACL through mcp_call_tool
      peer.send({
        jsonrpc: '2.0',
        id: 'call-forbidden-secret',
        method: 'tools/call',
        params: {
          name: MCP_CALL_TOOL_NAME,
          arguments: { name: 'get_secret', arguments: { name: 'OPENAI_API_KEY' } },
        },
      });
      expect((await peer.response('call-forbidden-secret')).error).toBeDefined();

      // Direct tools/call by exact name still works
      peer.send({
        jsonrpc: '2.0',
        id: 'call-direct',
        method: 'tools/call',
        params: { name: 'tool_02', arguments: { value: 'direct-ok' } },
      });
      const directRes = await peer.response('call-direct');
      expect(directRes.error).toBeUndefined();
      expect((directRes.result as { content: Array<{ text: string }> }).content[0]?.text).toBe(
        'tool_02:direct-ok',
      );

      // Never emit notifications/tools/list_changed
      const listChanged = peer.notifications.filter(
        (n) => n.method === 'notifications/tools/list_changed',
      );
      expect(listChanged).toEqual([]);
    } finally {
      peer.end();
      await running;
      await bridge.close();
      cleanupTempDir(directory);
    }
  });

  test('defers alwaysLoad:false tools and keeps alwaysLoad:true direct regardless of schema bytes', async () => {
    const directory = tempDir('oar-economy-bytes-');
    const bigDescription = 'x'.repeat(12 * 1024);
    const tools: HostToolDefinition[] = [
      {
        name: 'heavy_always',
        alwaysLoad: true,
        description: bigDescription,
        inputSchema: { type: 'object', properties: {} },
        invoke: () => 'always',
      },
      {
        name: 'heavy_b',
        alwaysLoad: false,
        description: bigDescription,
        inputSchema: { type: 'object', properties: {} },
        invoke: () => 'b',
      },
      {
        name: 'heavy_c',
        alwaysLoad: false,
        description: bigDescription,
        inputSchema: { type: 'object', properties: {} },
        invoke: () => 'c',
      },
    ];
    const bridge = await startHostToolsBridge({
      directory,
      sessionId: 'bytes-session',
      tools,
    });
    const peer = createStdioPeer();
    const running = runStdioMcpBridge({
      socketPath: bridge.socketPath,
      input: peer.input,
      output: peer.output,
    });
    try {
      await initializePeer(peer, 'opencode');
      peer.send({ jsonrpc: '2.0', id: 'list', method: 'tools/list' });
      const listed = await peer.response('list');
      const names = (listed.result as { tools: Array<{ name: string }> }).tools.map((t) => t.name);
      expect(names).toEqual([
        'heavy_always',
        MCP_SEARCH_TOOLS_NAME,
        MCP_CALL_TOOL_NAME,
        QUERY_RESULT_TOOL_NAME,
      ]);
    } finally {
      peer.end();
      await running;
      await bridge.close();
      cleanupTempDir(directory);
    }
  });

  test('BM25F + exact-match ranking prioritizes exact tool name and respects enabled=false', async () => {
    const candidates = [
      {
        name: 'list_files',
        description: 'List files in directory',
        inputSchema: { type: 'object', properties: { path: { type: 'string' } } },
      },
      {
        name: 'search_files',
        description: 'Search files by pattern',
        inputSchema: { type: 'object', properties: { pattern: { type: 'string' } } },
      },
    ];
    const matches = searchToolsBm25f(candidates, 'search_files');
    expect(matches[0]?.name).toBe('search_files');
    expect(matches[0]?.score ?? 0).toBeGreaterThan(matches[1]?.score ?? 0);

    const directory = tempDir('oar-economy-disabled-');
    const bridge = await startHostToolsBridge({
      directory,
      sessionId: 'disabled-session',
      tools: makeDummyTools(22),
      toolEconomy: { enabled: false },
    });
    const peer = createStdioPeer();
    const running = runStdioMcpBridge({
      socketPath: bridge.socketPath,
      input: peer.input,
      output: peer.output,
    });
    try {
      await initializePeer(peer, 'codex-cli');
      peer.send({ jsonrpc: '2.0', id: 'list', method: 'tools/list' });
      const listed = await peer.response('list');
      const names = (listed.result as { tools: Array<{ name: string }> }).tools.map((t) => t.name);
      expect(names.length).toBe(23);
      expect(names).not.toContain(MCP_EXECUTE_JS_NAME);
      expect(names).toContain(QUERY_RESULT_TOOL_NAME);
    } finally {
      peer.end();
      await running;
      await bridge.close();
      cleanupTempDir(directory);
    }
  });
});

describe('P1-2 8KB MCP result gate + LRU + query_result', () => {
  test('passes <=8KB responses through and gates >8KB JSON/text with 3-level shape and <=2KB UTF-8 sample', () => {
    const gate = new McpResultGate();

    const small = 'hello'.repeat(100);
    expect(gate.gate('echo', small)).toEqual({ gated: false, text: small });
    expect(gate.size).toBe(0);

    const largeJson = JSON.stringify({
      meta: { total: 200, source: 'cairn' },
      items: Array.from({ length: 150 }, (_, i) => ({
        id: i + 1,
        status: i % 2 === 0 ? 'open' : 'closed',
        nested: { deep: { leaf: `值-${i}` } },
      })),
    });
    expect(Buffer.byteLength(largeJson, 'utf8')).toBeGreaterThan(8192);

    const gatedJson = gate.gate('list_items', largeJson);
    expect(gatedJson.gated).toBe(true);
    expect(gatedJson.resultId).toBeDefined();

    const preview = JSON.parse(gatedJson.text) as {
      truncated: boolean;
      resultId: string;
      totalBytes: number;
      format: string;
      shape: {
        meta: Record<string, unknown>;
        items: { type: string; length: number; itemShape: Record<string, unknown> };
      };
      sample: string;
      hint: string;
    };
    expect(preview.truncated).toBe(true);
    expect(preview.format).toBe('json');
    expect(preview.totalBytes).toBe(Buffer.byteLength(largeJson, 'utf8'));
    expect(Buffer.byteLength(preview.sample, 'utf8')).toBeLessThanOrEqual(2048);
    expect(preview.sample.includes('\uFFFD')).toBe(false);
    expect(preview.shape.items.type).toBe('array');
    expect(preview.shape.items.length).toBe(150);

    // JMESPath query: filter + projection
    const openIds = JSON.parse(
      gate.query({
        resultId: preview.resultId,
        jmespath: "items[?status=='open'].id | [0:3]",
      }),
    );
    expect(openIds).toEqual([1, 3, 5]);

    // Text gating + line/contains query
    const largeText = Array.from(
      { length: 400 },
      (_, i) => `line ${i + 1}: ${'A'.repeat(25)}`,
    ).join('\n');
    const gatedText = gate.gate('read_log', largeText);
    const textPreview = JSON.parse(gatedText.text) as {
      format: string;
      shape: { lineCount: number };
    };
    expect(textPreview.format).toBe('text');
    expect(textPreview.shape.lineCount).toBe(400);

    const filtered = gate.query({
      resultId: gatedText.resultId ?? '',
      startLine: 10,
      endLine: 25,
      contains: 'line 15:',
    });
    expect(filtered).toContain('line 15:');
    expect(filtered.split('\n').length).toBe(1);
  });

  test('evicts oldest entries when byte-bounded LRU budget is exceeded and caps query_result at 8KB', () => {
    const gate = new McpResultGate({ maxResultBytes: 8192, maxCacheBytes: 22_000 });
    const payload = (tag: string) => JSON.stringify({ tag, data: 'x'.repeat(9_000) });

    const r1 = gate.gate('t1', payload('first'));
    const r2 = gate.gate('t2', payload('second'));
    const id1 = r1.resultId ?? '';
    const id2 = r2.resultId ?? '';
    expect(gate.has(id1)).toBe(true);
    expect(gate.has(id2)).toBe(true);

    // Touch r1 so r2 becomes the least recently used
    expect(gate.query({ resultId: id1, jmespath: 'tag' })).toBe('first');

    const r3 = gate.gate('t3', payload('third'));
    const id3 = r3.resultId ?? '';
    expect(gate.has(id1)).toBe(true);
    expect(gate.has(id2)).toBe(false);
    expect(gate.has(id3)).toBe(true);
    expect(gate.cachedBytes).toBeLessThanOrEqual(22_000);

    // Querying the full >8KB field must be capped at <= 8192 bytes
    const capped = gate.query({ resultId: id3, jmespath: 'data' });
    expect(Buffer.byteLength(capped, 'utf8')).toBeLessThanOrEqual(8192);
    expect(JSON.parse(capped)).toMatchObject({ truncated: true, resultId: id3 });
  });

  test('gates >8KB tool outputs end-to-end over MCP bridge and exposes query_result', async () => {
    const directory = tempDir('oar-gate-e2e-');
    const bridge = await startHostToolsBridge({
      directory,
      sessionId: 'gate-e2e',
      tools: [
        {
          name: 'fetch_records',
          annotations: { readOnlyHint: true },
          inputSchema: { type: 'object', properties: {} },
          invoke: () => ({
            records: Array.from({ length: 200 }, (_, i) => ({
              id: i + 1,
              name: `item-${i + 1}`,
              active: i % 10 === 0,
            })),
          }),
        },
      ],
    });
    const peer = createStdioPeer();
    const running = runStdioMcpBridge({
      socketPath: bridge.socketPath,
      input: peer.input,
      output: peer.output,
    });
    try {
      await initializePeer(peer, 'generic-cli');
      peer.send({
        jsonrpc: '2.0',
        id: 'fetch',
        method: 'tools/call',
        params: { name: 'fetch_records', arguments: {} },
      });
      const fetchRes = await peer.response('fetch');
      expect(fetchRes.error).toBeUndefined();
      const envelope = JSON.parse(
        (fetchRes.result as { content: Array<{ text: string }> }).content[0]?.text ?? '{}',
      ) as { truncated: boolean; resultId: string };
      expect(envelope.truncated).toBe(true);

      // Subsequent tools/list exposes query_result
      peer.send({ jsonrpc: '2.0', id: 'list-after', method: 'tools/list' });
      const listAfter = await peer.response('list-after');
      const names = (listAfter.result as { tools: Array<{ name: string }> }).tools.map(
        (t) => t.name,
      );
      expect(names).toContain(QUERY_RESULT_TOOL_NAME);

      // Query via query_result
      peer.send({
        jsonrpc: '2.0',
        id: 'query',
        method: 'tools/call',
        params: {
          name: QUERY_RESULT_TOOL_NAME,
          arguments: {
            resultId: envelope.resultId,
            jmespath: 'records[?active].name | [0:3]',
          },
        },
      });
      const queryRes = await peer.response('query');
      expect(queryRes.error).toBeUndefined();
      expect(
        JSON.parse(
          (queryRes.result as { content: Array<{ text: string }> }).content[0]?.text ?? '[]',
        ),
      ).toEqual(['item-1', 'item-11', 'item-21']);
    } finally {
      peer.end();
      await running;
      await bridge.close();
      cleanupTempDir(directory);
    }
  });
});

describe('P1-1 Claude tool search env', () => {
  test('opens claude with ENABLE_TOOL_SEARCH=true and no other runtime with it', () => {
    const claude = oarWorkerSessionOptions({ cwd: '/tmp/p', runtime: 'claude' }, undefined);
    expect(claude.env?.ENABLE_TOOL_SEARCH).toBe('true');
    for (const runtime of ['pi', 'codex', 'devin', 'antigravity'] as const) {
      const opened = oarWorkerSessionOptions({ cwd: '/tmp/p', runtime }, undefined);
      expect(opened.env?.ENABLE_TOOL_SEARCH).toBeUndefined();
    }
  });
});

describe('s61 query_result always listed + shared gate', () => {
  test('lists query_result on first tools/list for generic-cli and claude-code before any gating', async () => {
    for (const clientName of ['generic-cli', 'claude-code']) {
      const directory = tempDir('oar-s61-list-');
      const bridge = await startHostToolsBridge({
        directory,
        sessionId: `s61-list-${clientName}`,
        tools: [
          {
            name: 'small_a',
            description: 'small tool a',
            annotations: { readOnlyHint: true },
            inputSchema: { type: 'object', properties: {}, additionalProperties: false },
            invoke: () => 'a',
          },
          {
            name: 'small_b',
            description: 'small tool b',
            annotations: { readOnlyHint: true },
            inputSchema: { type: 'object', properties: {}, additionalProperties: false },
            invoke: () => 'b',
          },
        ],
      });
      const peer = createStdioPeer();
      const running = runStdioMcpBridge({
        socketPath: bridge.socketPath,
        input: peer.input,
        output: peer.output,
      });
      try {
        await initializePeer(peer, clientName);
        peer.send({ jsonrpc: '2.0', id: 'list', method: 'tools/list' });
        const listed = await peer.response('list');
        expect(listed.error).toBeUndefined();
        const names = (listed.result as { tools: Array<{ name: string }> }).tools.map(
          (t) => t.name,
        );
        expect(names).toContain('small_a');
        expect(names).toContain('small_b');
        expect(names).toContain(QUERY_RESULT_TOOL_NAME);
      } finally {
        peer.end();
        await running;
        await bridge.close();
        cleanupTempDir(directory);
      }
    }
  });

  test('gate returns no resultId when store refuses an over-maxCacheBytes result', () => {
    const gate = new McpResultGate({ maxResultBytes: 8, maxCacheBytes: 16 });
    const gated = gate.gate('t', 'x'.repeat(32));
    expect(gated.gated).toBe(true);
    expect(gated.resultId).toBeUndefined();
    const envelope = JSON.parse(gated.text) as Record<string, unknown>;
    expect(envelope.resultId).toBeUndefined();
    expect(envelope.truncated).toBe(true);
    expect(typeof envelope.hint).toBe('string');
    expect(String(envelope.hint)).not.toMatch(/query_result/);
    expect(String(envelope.hint).toLowerCase()).toMatch(/cache|capacity|maxcachebytes/);
    expect(gate.size).toBe(0);
  });

  test('result gated on one connection is queryable from a second connection to the same bridge', async () => {
    const directory = tempDir('oar-s61-shared-');
    const bridge = await startHostToolsBridge({
      directory,
      sessionId: 's61-shared-session',
      tools: [
        {
          name: 'big_output',
          description: 'returns large json',
          annotations: { readOnlyHint: true },
          inputSchema: { type: 'object', properties: {}, additionalProperties: false },
          invoke: () => ({
            records: Array.from({ length: 400 }, (_, i) => ({
              id: i + 1,
              v: `row-${i + 1}`,
              pad: 'x'.repeat(20),
            })),
          }),
        },
      ],
    });
    const peer1 = createStdioPeer();
    const running1 = runStdioMcpBridge({
      socketPath: bridge.socketPath,
      input: peer1.input,
      output: peer1.output,
    });
    const peer2 = createStdioPeer();
    const running2 = runStdioMcpBridge({
      socketPath: bridge.socketPath,
      input: peer2.input,
      output: peer2.output,
    });
    try {
      await initializePeer(peer1, 'generic-cli');
      await initializePeer(peer2, 'generic-cli');

      peer1.send({
        jsonrpc: '2.0',
        id: 'big',
        method: 'tools/call',
        params: { name: 'big_output', arguments: {} },
      });
      const bigRes = await peer1.response('big');
      expect(bigRes.error).toBeUndefined();
      const envelope = JSON.parse(
        (bigRes.result as { content: Array<{ text: string }> }).content[0]?.text ?? '{}',
      ) as { truncated: boolean; resultId?: string };
      expect(envelope.truncated).toBe(true);
      expect(typeof envelope.resultId).toBe('string');

      peer2.send({
        jsonrpc: '2.0',
        id: 'query',
        method: 'tools/call',
        params: {
          name: QUERY_RESULT_TOOL_NAME,
          arguments: { resultId: envelope.resultId, jmespath: 'records[0].v' },
        },
      });
      const queryRes = await peer2.response('query');
      expect(queryRes.error).toBeUndefined();
      const text = (queryRes.result as { content: Array<{ text: string }> }).content[0]?.text;
      expect(text).toBe('row-1');
    } finally {
      peer1.end();
      peer2.end();
      await Promise.all([running1, running2]);
      await bridge.close();
      cleanupTempDir(directory);
    }
  });
});

describe('P1-1 measured clientInfo names pick the tools/list path', () => {
  // Names each CLI sent in its MCP initialize frame, captured against a stub stdio server:
  // claude 2.1.345, pi 1.9.0, devin (rmcp 3.11.0), agy v1.0.0.
  const cases: Array<{ runtime: string; clientName: string; flatPath: boolean }> = [
    { runtime: 'claude', clientName: 'claude-code', flatPath: true },
    { runtime: 'agy', clientName: 'antigravity-client', flatPath: false },
    { runtime: 'devin', clientName: 'rmcp', flatPath: false },
    { runtime: 'pi', clientName: 'pi', flatPath: false },
    { runtime: 'unmeasured client naming claude', clientName: 'claude-proxy', flatPath: false },
  ];
  for (const { runtime, clientName, flatPath } of cases) {
    test(`${runtime} (${clientName}) lists ${flatPath ? 'all tools directly' : 'deferred meta-tools'}`, async () => {
      const directory = tempDir('oar-economy-names-');
      const bridge = await startHostToolsBridge({
        directory,
        sessionId: 'names-session',
        tools: makeDummyTools(25, new Set(['tool_01'])),
      });
      const peer = createStdioPeer();
      const running = runStdioMcpBridge({
        socketPath: bridge.socketPath,
        input: peer.input,
        output: peer.output,
      });
      try {
        await initializePeer(peer, clientName);
        peer.send({ jsonrpc: '2.0', id: 'list', method: 'tools/list' });
        const listed = await peer.response('list');
        const names = (listed.result as { tools: Array<{ name: string }> }).tools.map(
          (t) => t.name,
        );
        if (flatPath) {
          expect(names.length).toBe(26);
          expect(names).not.toContain(MCP_EXECUTE_JS_NAME);
          expect(names).not.toContain('mcp_search_tools');
        } else {
          expect(names).toContain('mcp_search_tools');
          expect(names).toContain('mcp_call_tool');
          expect(names).not.toContain(MCP_EXECUTE_JS_NAME);
          expect(names).not.toContain('tool_02');
        }
      } finally {
        peer.end();
        await running;
        await bridge.close();
        cleanupTempDir(directory);
      }
    });
  }
});

describe('P1-1 mcp-tool-economy tokenizer, BM25F scoring, and descriptor formatting', () => {
  test('tokenizes single CJK chars, bigrams, and handles non-object schema properties', () => {
    expect(tokenizeText('')).toEqual([]);
    expect(tokenizeText('测')).toEqual(['测']);
    expect(tokenizeText('测试工具')).toEqual(['测试', '试工', '工具']);

    const matches = searchToolsBm25f(
      [
        {
          name: 'array_props_tool',
          inputSchema: {
            type: 'object',
            properties: ['ignored'],
          },
        },
        {
          name: 'null_props_tool',
          inputSchema: { type: 'object', properties: null },
        },
      ],
      '0',
    );
    expect(matches).toEqual([]);
  });

  test('computes BM25F docFreq across name/desc/props, omits absent description, and skips zero-tf terms', () => {
    const tools = [
      {
        name: 'alpha',
        description: 'rare_desc_token',
        inputSchema: { type: 'object', properties: { commonProp: { type: 'string' } } },
      },
      {
        name: 'beta',
        description: 'other text',
        inputSchema: { type: 'object', properties: { commonProp: { type: 'string' } } },
      },
      {
        name: 'gamma_bare',
        inputSchema: { type: 'object', properties: {} },
      },
    ];

    const descMatch = searchToolsBm25f(tools, 'rare_desc_token');
    expect(descMatch).toHaveLength(1);
    expect(descMatch[0]?.name).toBe('alpha');
    expect(descMatch[0]?.description).toBe('rare_desc_token');

    const propMatches = searchToolsBm25f(tools, 'commonProp rare_desc_token');
    expect(propMatches.map((m) => m.name)).toEqual(['alpha', 'beta']);
    expect(propMatches[0]?.score ?? 0).toBeGreaterThan(propMatches[1]?.score ?? 0);

    const bareMatches = searchToolsBm25f(tools, 'gamma_bare');
    expect(bareMatches).toHaveLength(1);
    expect(Object.hasOwn(bareMatches[0] ?? {}, 'description')).toBe(false);
  });

  test('preserves meta-tool schema flags and keeps anthropic/alwaysLoad off non-Claude tool lists', () => {
    expect(MCP_SEARCH_TOOLS_DESCRIPTOR.inputSchema.additionalProperties).toBe(false);
    expect(MCP_SEARCH_TOOLS_DESCRIPTOR.annotations?.readOnlyHint).toBe(true);
    expect(MCP_CALL_TOOL_DESCRIPTOR.inputSchema.additionalProperties).toBe(false);

    const queryResultTool = {
      name: QUERY_RESULT_TOOL_NAME,
      description: 'Query stored result',
      inputSchema: { type: 'object', properties: {} },
      alwaysLoad: true,
    };
    const alwaysTool = {
      name: 'pinned_tool',
      description: 'Always loaded',
      inputSchema: { type: 'object', properties: {} },
      annotations: { readOnlyHint: true },
      alwaysLoad: true,
    };
    const plainTool = {
      name: 'plain_tool',
      inputSchema: { type: 'object', properties: {} },
    };

    const directGeneric = buildEconomyToolsList({
      permittedTools: [alwaysTool, plainTool],
      clientName: 'codex-cli',
      economy: { enabled: true, maxDirectTools: 10 },
      queryResultTool,
      hasStoredResults: false,
    });
    expect(directGeneric.find((t) => t.name === 'pinned_tool')?._meta).toBeUndefined();
    expect(directGeneric.find((t) => t.name === 'pinned_tool')?.annotations).toEqual({
      readOnlyHint: true,
    });
    expect(
      Object.hasOwn(directGeneric.find((t) => t.name === 'plain_tool') ?? {}, 'annotations'),
    ).toBe(false);
    expect(directGeneric.find((t) => t.name === QUERY_RESULT_TOOL_NAME)?._meta).toBeUndefined();

    const deferredGeneric = buildEconomyToolsList({
      permittedTools: [alwaysTool, plainTool],
      clientName: 'codex-cli',
      economy: { enabled: true, maxDirectTools: 1 },
      queryResultTool,
      hasStoredResults: false,
    });
    expect(deferredGeneric.map((t) => t.name)).toEqual([
      'pinned_tool',
      MCP_SEARCH_TOOLS_NAME,
      MCP_CALL_TOOL_NAME,
      QUERY_RESULT_TOOL_NAME,
    ]);
    expect(deferredGeneric.find((t) => t.name === 'pinned_tool')?._meta).toBeUndefined();
    expect(deferredGeneric.find((t) => t.name === QUERY_RESULT_TOOL_NAME)?._meta).toBeUndefined();
  });

  test('setTools updates tools/list and emits notifications/tools/list_changed', async () => {
    const directory = tempDir('oar-economy-list-changed-');
    const initialTools = makeDummyTools(2, new Set(['tool_01', 'tool_02']));
    const bridge = await startHostToolsBridge({
      directory,
      sessionId: 'list-changed-session',
      tools: initialTools,
    });
    const peer = createStdioPeer();
    const running = runStdioMcpBridge({
      socketPath: bridge.socketPath,
      input: peer.input,
      output: peer.output,
    });
    try {
      const init = await initializePeer(peer, 'pi');
      expect(init.result).toMatchObject({
        capabilities: { tools: { listChanged: true } },
      });

      const updatedTools = [
        ...initialTools,
        {
          name: 'dynamic_new_tool',
          description: 'Added dynamically',
          alwaysLoad: true,
          inputSchema: { type: 'object', properties: {} },
          invoke: () => ({ added: true }),
        },
      ];
      await bridge.setTools(updatedTools);

      for (let attempt = 0; attempt < 20; attempt += 1) {
        if (peer.notifications.some((n) => n.method === 'notifications/tools/list_changed')) {
          break;
        }
        await new Promise((resolve) => setTimeout(resolve, 15));
      }
      expect(peer.notifications.some((n) => n.method === 'notifications/tools/list_changed')).toBe(
        true,
      );

      peer.send({ jsonrpc: '2.0', id: 'list-after', method: 'tools/list' });
      const listedAfter = await peer.response('list-after');
      const names = (listedAfter.result as { tools: Array<{ name: string }> }).tools.map(
        (t) => t.name,
      );
      expect(names).toContain('dynamic_new_tool');
    } finally {
      peer.end();
      await running;
      await bridge.close();
      cleanupTempDir(directory);
    }
  });

  test('buildEconomyToolsList summarizes deferred tool namespaces inside mcp_search_tools description', () => {
    const schema = { type: 'object', properties: {} };
    const result = buildEconomyToolsList({
      permittedTools: [
        { name: 'dispatch_task', alwaysLoad: true, inputSchema: schema },
        { name: 'connector_github__get_pull_request', alwaysLoad: false, inputSchema: schema },
        { name: 'connector_github__list_issues', alwaysLoad: false, inputSchema: schema },
        { name: 'machine_list_windows', alwaysLoad: false, inputSchema: schema },
        { name: 'create_skill', alwaysLoad: false, inputSchema: schema },
        { name: 'archive_tasks', alwaysLoad: false, inputSchema: schema },
      ],
      clientName: 'pi',
      economy: { enabled: true, maxDirectTools: 1 },
      queryResultTool: { name: QUERY_RESULT_TOOL_NAME, alwaysLoad: true, inputSchema: schema },
      hasStoredResults: false,
    });
    const searchDesc = result.find((t) => t.name === MCP_SEARCH_TOOLS_NAME)?.description ?? '';
    expect(searchDesc).toContain('5 available');
    expect(searchDesc).toContain('connector_github__* (2)');
    expect(searchDesc).toContain('machine_* (1)');
    expect(searchDesc).toContain('create_skill');
    expect(searchDesc).toContain('archive_tasks');
  });

  test('buildEconomyToolsList lists all standalone deferred tools without a 12-item truncation cap', () => {
    const schema = { type: 'object', properties: {} };
    const standaloneNames = Array.from(
      { length: 18 },
      (_, idx) => `builtin_tool_${String(idx + 1).padStart(2, '0')}`,
    );
    const result = buildEconomyToolsList({
      permittedTools: [
        { name: 'dispatch_task', alwaysLoad: true, inputSchema: schema },
        ...standaloneNames.map((name) => ({ name, alwaysLoad: false, inputSchema: schema })),
        { name: 'connector_github__get_issue', alwaysLoad: false, inputSchema: schema },
        { name: 'machine_list_windows', alwaysLoad: false, inputSchema: schema },
      ],
      clientName: 'agy',
      economy: { enabled: true, maxDirectTools: 1 },
      queryResultTool: { name: QUERY_RESULT_TOOL_NAME, alwaysLoad: true, inputSchema: schema },
      hasStoredResults: false,
    });
    const searchDesc = result.find((t) => t.name === MCP_SEARCH_TOOLS_NAME)?.description ?? '';
    expect(searchDesc).not.toMatch(/\+\d+ more/);
    expect(searchDesc).toContain('connector_github__* (1)');
    expect(searchDesc).toContain('machine_* (1)');
    for (const name of standaloneNames) {
      expect(searchDesc).toContain(name);
    }
  });

  test('buildEconomyToolsList adds no search tool when every tool is always loaded', () => {
    const schema = { type: 'object', properties: {} };
    const names = Array.from({ length: 30 }, (_, idx) => `builtin_tool_${idx}`);
    const result = buildEconomyToolsList({
      permittedTools: names.map((name) => ({ name, alwaysLoad: true, inputSchema: schema })),
      clientName: 'agy',
      economy: { enabled: true },
      queryResultTool: { name: QUERY_RESULT_TOOL_NAME, alwaysLoad: true, inputSchema: schema },
      hasStoredResults: false,
    });
    expect(result.map((tool) => tool.name)).toEqual([...names, QUERY_RESULT_TOOL_NAME]);
  });
});
