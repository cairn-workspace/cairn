import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createAcpOarClient, createHomeAcpRuntime } from '@cairn/oar-runtime/acp';
import { afterEach, expect, test } from 'vitest';

const tempDirs: string[] = [];
afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir !== undefined) rmSync(dir, { recursive: true, force: true });
  }
});

function setupMcpRawOutputFixture() {
  const dir = mkdtempSync(join(tmpdir(), 'cairn-acp-unwrap-'));
  tempDirs.push(dir);
  const home = join(dir, 'home');
  mkdirSync(home, { recursive: true });
  const scriptPath = join(dir, 'mcp-rawoutput-agent.mjs');
  const lines = [
    "import { createInterface } from 'node:readline';",
    'const send = (msg) => process.stdout.write(JSON.stringify(msg) + "\\n");',
    'const rl = createInterface({ input: process.stdin, crlfDelay: Infinity });',
    'rl.on("line", (raw) => {',
    '  if (!raw.trim()) return;',
    '  const msg = JSON.parse(raw);',
    '  if (msg.method === "initialize") {',
    '    send({ jsonrpc: "2.0", id: msg.id, result: { protocolVersion: 1, agentInfo: { name: "doubao", version: "2.41.1" }, agentCapabilities: {} } });',
    '    return;',
    '  }',
    '  if (msg.method === "session/new") {',
    '    send({ jsonrpc: "2.0", id: msg.id, result: { sessionId: "sess-1", models: { currentModelId: "doubao-seed-2.0", availableModels: [{ id: "doubao-seed-2.0", name: "Doubao Seed 2.0" }] }, configOptions: [] } });',
    '    return;',
    '  }',
    '  if (msg.method === "session/set_model" || msg.method === "session/set_config_option" || msg.method === "session/close") {',
    '    send({ jsonrpc: "2.0", id: msg.id, result: {} });',
    '    return;',
    '  }',
    '  if (msg.method === "session/prompt") {',
    '    const sid = msg.params?.sessionId;',
    '    send({ jsonrpc: "2.0", method: "session/update", params: { sessionId: sid, update: { sessionUpdate: "tool_call", toolCallId: "t-mcp", title: "cairn / memory_search", rawInput: { action: "search", query: "release" } } } });',
    '    send({ jsonrpc: "2.0", method: "session/update", params: { sessionId: sid, update: { sessionUpdate: "tool_call_update", toolCallId: "t-mcp", status: "completed", rawOutput: { content: [{ type: "text", text: JSON.stringify({ action: "search", results: [], total: 0 }) }] } } } });',
    '    send({ jsonrpc: "2.0", method: "session/update", params: { sessionId: sid, update: { sessionUpdate: "tool_call", toolCallId: "t-raw", title: "custom_tool", rawInput: {} } } });',
    '    send({ jsonrpc: "2.0", method: "session/update", params: { sessionId: sid, update: { sessionUpdate: "tool_call_update", toolCallId: "t-raw", status: "completed", rawOutput: { ok: true, count: 2 } } } });',
    '    send({ jsonrpc: "2.0", method: "session/update", params: { sessionId: sid, update: { sessionUpdate: "tool_call", toolCallId: "t-nested", title: "nested_tool", rawInput: {} } } });',
    '    send({ jsonrpc: "2.0", method: "session/update", params: { sessionId: sid, update: { sessionUpdate: "tool_call_update", toolCallId: "t-nested", status: "completed", rawOutput: { content: [{ type: "content", content: { type: "text", text: "nested" } }] } } } });',
    '    send({ jsonrpc: "2.0", id: msg.id, result: { stopReason: "end_turn" } });',
    '    return;',
    '  }',
    '  if (msg.id !== undefined) {',
    '    send({ jsonrpc: "2.0", id: msg.id, result: {} });',
    '  }',
    '});',
  ];
  writeFileSync(scriptPath, lines.join('\n'));
  writeFileSync(
    join(home, 'acp.json'),
    JSON.stringify({
      agents: [{ id: 'doubao', name: '豆包', command: process.execPath, args: [scriptPath] }],
    }),
  );
  return { dir, home };
}

test.skipIf(process.platform === 'win32')(
  'unwraps MCP rawOutput.content text blocks without altering plain rawOutput objects',
  async () => {
    const { dir, home } = setupMcpRawOutputFixture();
    const homeRuntime = createHomeAcpRuntime(home, { autoDetect: false });
    const client = createAcpOarClient(homeRuntime);
    const installation = await client.probeInstallation();
    expect(installation.kind).toBe('available');
    if (installation.kind !== 'available') return;

    const live = await client.openSession(installation, {
      cwd: dir,
      model: 'doubao/doubao-seed-2.0',
    });
    const events: unknown[] = [];
    let resolveTurnDone: (() => void) | undefined;
    const turnDone = new Promise<void>((resolve) => {
      resolveTurnDone = resolve;
    });
    live.rawEvents(
      (rec) => {
        events.push(rec);
        const entry = rec as { kind?: string; body?: { events?: Array<{ kind?: string }> } };
        if (
          entry.kind === 'frame' &&
          entry.body?.events?.some((evt) => evt.kind === 'turn_ended')
        ) {
          resolveTurnDone?.();
        }
      },
      { sessionId: live.id, afterSeq: -1 },
    );
    try {
      const promptRes = await live.prompt('check payloads');
      expect(promptRes.kind).toBe('accepted');
      await turnDone;

      const frameEvents = events.flatMap((rec) => {
        const entry = rec as { kind?: string; body?: { events?: unknown[] } };
        return entry.kind === 'frame' ? (entry.body?.events ?? []) : [];
      }) as Array<{
        kind?: string;
        callId?: string;
        content?: Array<{ type: string; text: string }>;
      }>;
      const ended = frameEvents.filter((evt) => evt.kind === 'tool_call_ended');
      expect(ended.find((evt) => evt.callId === 't-mcp')?.content).toEqual([
        { type: 'text', text: '{"action":"search","results":[],"total":0}' },
      ]);
      expect(ended.find((evt) => evt.callId === 't-raw')?.content).toEqual([
        { type: 'text', text: '{"ok":true,"count":2}' },
      ]);
      expect(ended.find((evt) => evt.callId === 't-nested')?.content).toEqual([
        { type: 'text', text: 'nested' },
      ]);
    } finally {
      await live.dispose();
    }
  },
  25_000,
);
