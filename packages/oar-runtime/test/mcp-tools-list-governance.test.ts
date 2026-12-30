import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { PassThrough } from 'node:stream';
import { TOOL_NAMES } from '@cairn/shared';
import { describe, expect, test } from 'vitest';
import { type HostToolDefinition, startHostToolsBridge } from '../src/mcp/mcp.js';
import { runStdioMcpBridge } from '../src/mcp/mcp-bridge.js';
import { MCP_EXECUTE_JS_DESCRIPTOR, MCP_EXECUTE_JS_NAME } from '../src/mcp/mcp-codemode.js';
import { startHttpHostToolsBridge } from '../src/mcp/mcp-http-bridge.js';
import {
  QUERY_RESULT_TOOL_DESCRIPTOR,
  QUERY_RESULT_TOOL_NAME,
} from '../src/mcp/mcp-result-gate.js';
import {
  buildEconomyToolsList,
  MCP_CALL_TOOL_NAME,
  MCP_SEARCH_TOOLS_NAME,
} from '../src/mcp/mcp-tool-economy.js';

function makeTool(name: string, alwaysLoad = true): HostToolDefinition {
  return {
    name,
    description: `Synthetic tool ${name}`,
    alwaysLoad,
    annotations: { readOnlyHint: true },
    inputSchema: { type: 'object', properties: {}, additionalProperties: false },
    invoke: () => ({ ok: true, name }),
  };
}

function createStdioPeer() {
  const input = new PassThrough();
  const output = new PassThrough();
  let buf = '';
  const pending = new Map<string | number, (msg: Record<string, unknown>) => void>();
  output.on('data', (chunk) => {
    buf += String(chunk);
    const lines = buf.split('\n');
    buf = lines.pop() ?? '';
    for (const line of lines) {
      if (line.trim() === '') continue;
      const msg = JSON.parse(line) as Record<string, unknown>;
      const id = msg.id as string | number | undefined;
      if (id !== undefined && pending.has(id)) {
        const resolveFn = pending.get(id);
        pending.delete(id);
        resolveFn?.(msg);
      }
    }
  });
  return {
    input,
    output,
    send: (payload: Record<string, unknown>) => input.write(`${JSON.stringify(payload)}\n`),
    response: (id: string | number) =>
      new Promise<Record<string, unknown>>((resolveFn) => {
        pending.set(id, resolveFn);
      }),
    end: () => input.end(),
  };
}

async function listUnixTools(
  tools: readonly HostToolDefinition[],
  codeMode?: { enabled?: boolean },
) {
  const dir = mkdtempSync(join(tmpdir(), 'oar-gov-'));
  const bridge = await startHostToolsBridge({
    directory: dir,
    sessionId: 'gov-session',
    tools,
    ...(codeMode !== undefined ? { codeMode } : {}),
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
        protocolVersion: '2025-03-26',
        capabilities: {},
        clientInfo: { name: 'codex-cli', version: '1.0.0' },
      },
    });
    await peer.response('init');
    peer.send({ jsonrpc: '2.0', method: 'notifications/initialized' });
    peer.send({ jsonrpc: '2.0', id: 'list', method: 'tools/list' });
    const listed = await peer.response('list');
    return (listed.result as { tools: Array<{ name: string }> }).tools.map((t) => t.name);
  } finally {
    peer.end();
    await running;
    await bridge.close();
    rmSync(dir, { recursive: true, force: true });
  }
}

async function listHttpTools(tools: readonly HostToolDefinition[]) {
  const bridge = await startHttpHostToolsBridge({ serverName: 'gov_http', tools });
  const server = bridge.server as { url: string; headers?: Record<string, string> };
  const post = async (body: Record<string, unknown>, sessionId?: string) => {
    const res = await fetch(server.url, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        accept: 'application/json, text/event-stream',
        ...(server.headers ?? {}),
        ...(sessionId ? { 'mcp-session-id': sessionId } : {}),
      },
      body: JSON.stringify(body),
    });
    const text = await res.text();
    const sid = res.headers.get('mcp-session-id') ?? undefined;
    const jsonLine = text
      .split('\n')
      .find((line) => line.startsWith('data: '))
      ?.slice(6);
    const message = JSON.parse(jsonLine ?? text) as {
      result?: { tools?: Array<{ name: string }> };
    };
    return { message, sessionId: sid };
  };
  try {
    const init = await post({
      jsonrpc: '2.0',
      id: 'init',
      method: 'initialize',
      params: {
        protocolVersion: '2025-03-26',
        capabilities: {},
        clientInfo: { name: 'opencode', version: '1.0.0' },
      },
    });
    const listed = await post({ jsonrpc: '2.0', id: 'list', method: 'tools/list' }, init.sessionId);
    return (listed.message.result?.tools ?? []).map((t) => t.name);
  } finally {
    await bridge.close();
  }
}

describe('MCP tools/list Code Mode gating and governance contract (#8617)', () => {
  test('omits mcp_execute_js by default on Coordinator and built-in-only sessions across both bridges', async () => {
    const coordinatorTools = [
      makeTool('dispatch_task'),
      makeTool('list_tasks'),
      makeTool('reply_to_owner'),
      makeTool('ask_user'),
    ];
    expect(await listUnixTools(coordinatorTools)).not.toContain(MCP_EXECUTE_JS_NAME);
    expect(await listHttpTools(coordinatorTools)).not.toContain(MCP_EXECUTE_JS_NAME);
  });

  test('exposes mcp_execute_js by default when external connector MCP tools are mounted across both bridges', async () => {
    const workerTools = [makeTool('ask_user'), makeTool('connector_linear__LIST_ISSUES', false)];
    expect(await listUnixTools(workerTools)).toContain(MCP_EXECUTE_JS_NAME);
    expect(await listHttpTools(workerTools)).toContain(MCP_EXECUTE_JS_NAME);
  });

  test('every bridge-injected meta-tool emitted across loading tiers is registered in TOOL_NAMES and docs/architecture/17-coordination-tool-routing.md', () => {
    const permitted = Array.from({ length: 24 }, (_, i) =>
      makeTool(i === 0 ? 'ask_user' : `connector_linear__TOOL_${i}`, i === 0),
    );
    const permittedSet = new Set(permitted.map((t) => t.name));
    const tiers = ['native_always_load', 'native_lazy_list', 'eager_needs_search'] as const;
    const metaTools = new Set<string>();
    for (const mcpLoadingTier of tiers) {
      const listed = buildEconomyToolsList({
        permittedTools: permitted,
        clientName: undefined,
        economy: undefined,
        mcpLoadingTier,
        queryResultTool: QUERY_RESULT_TOOL_DESCRIPTOR,
        hasStoredResults: true,
        codeModeTool: MCP_EXECUTE_JS_DESCRIPTOR,
      });
      for (const tool of listed) {
        if (!permittedSet.has(tool.name)) metaTools.add(tool.name);
      }
    }

    expect([...metaTools].sort()).toEqual([
      MCP_CALL_TOOL_NAME,
      MCP_EXECUTE_JS_NAME,
      MCP_SEARCH_TOOLS_NAME,
      QUERY_RESULT_TOOL_NAME,
    ]);

    const registeredNames = new Set<string>(Object.values(TOOL_NAMES));
    const docPath = resolve(
      import.meta.dirname,
      '../../../docs/architecture/17-coordination-tool-routing.md',
    );
    const docText = readFileSync(docPath, 'utf8');
    for (const meta of metaTools) {
      expect(registeredNames.has(meta)).toBe(true);
      expect(docText).toContain(`\`${meta}\``);
    }
  });
});
