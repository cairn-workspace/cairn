import { spawn } from 'node:child_process';
import { statSync } from 'node:fs';
import { join } from 'node:path';
import {
  lazyStdioMcp,
  MCP_CALL_TOOL_NAME,
  MCP_SEARCH_TOOLS_NAME,
  startHttpHostToolsBridge,
} from '@cairn/oar-runtime';
import { newChiefThreadId } from '@cairn/shared';
import { eq } from 'drizzle-orm';
import { afterEach, describe, expect, test } from 'vitest';
import { chiefThread, project, todo } from '../src/db/schema.js';
import { newRecordId, newUuidv7, nowMs } from '../src/lib/ids.js';
import { createAutonomousTodo } from '../src/runtime/tasks/todos.js';
import { ensureChief } from '../src/services/coordinator/coordinator-store.js';
import {
  mountCoordinatorMcpServers,
  resolveCairnOarMcpBridgeScript,
} from '../src/services/coordinator/oar-coordinator-mcp.js';
import { OarStreamStore } from '../src/services/oar/oar-stream-store.js';
import { bootServer } from './helpers.js';

interface JsonRpcResponse {
  readonly id?: number;
  readonly result?: Record<string, unknown>;
  readonly error?: { readonly code: number; readonly message: string };
}

class BridgeRpcPeer {
  private readonly proc;
  private buffer = '';
  private nextId = 1;
  private readonly pending = new Map<
    number,
    { resolve: (res: JsonRpcResponse) => void; reject: (err: Error) => void }
  >();

  constructor(socketPath: string) {
    this.proc = spawn(
      process.execPath,
      [resolveCairnOarMcpBridgeScript(), 'mcp-bridge', '--socket', socketPath],
      { stdio: ['pipe', 'pipe', 'pipe'] },
    );
    this.proc.stdout.setEncoding('utf8');
    this.proc.stdout.on('data', (chunk: string) => {
      this.buffer += chunk;
      for (;;) {
        const nl = this.buffer.indexOf('\n');
        if (nl < 0) break;
        const line = this.buffer.slice(0, nl).trim();
        this.buffer = this.buffer.slice(nl + 1);
        if (line === '') continue;
        const msg = JSON.parse(line) as JsonRpcResponse;
        if (msg.id === undefined) continue;
        const waiter = this.pending.get(msg.id);
        if (waiter !== undefined) {
          this.pending.delete(msg.id);
          waiter.resolve(msg);
        }
      }
    });
    this.proc.on('exit', (code) => {
      for (const [, waiter] of this.pending) {
        waiter.reject(new Error(`mcp-bridge exited early with code ${code}`));
      }
      this.pending.clear();
    });
  }

  request(method: string, params: Record<string, unknown> = {}): Promise<JsonRpcResponse> {
    const id = this.nextId++;
    return new Promise((resolve, reject) => {
      this.pending.set(id, { resolve, reject });
      this.proc.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', id, method, params })}\n`);
    });
  }

  async close(): Promise<void> {
    this.proc.kill('SIGTERM');
    await new Promise<void>((resolve) => {
      this.proc.once('exit', () => resolve());
      setTimeout(resolve, 1_500);
    });
  }
}

async function callHttpBridge(
  server: { url: string; headers?: Record<string, string> },
  method: string,
  params: Record<string, unknown> = {},
): Promise<JsonRpcResponse> {
  const res = await fetch(server.url, {
    method: 'POST',
    headers: {
      'content-type': 'application/json',
      accept: 'application/json, text/event-stream',
      ...(server.headers ?? {}),
    },
    body: JSON.stringify({ jsonrpc: '2.0', id: 1, method, params }),
  });
  const text = await res.text();
  const jsonLine = text.startsWith('{')
    ? text
    : (text
        .split('\n')
        .find((line) => line.startsWith('data: '))
        ?.slice(6) ?? '{}');
  return JSON.parse(jsonLine) as JsonRpcResponse;
}

function textPayload(res: JsonRpcResponse): string {
  const content = (res.result?.content as Array<{ text?: string }> | undefined) ?? [];
  return content[0]?.text ?? '';
}

const cleanups: Array<() => Promise<void> | void> = [];
afterEach(async () => {
  while (cleanups.length > 0) {
    const fn = cleanups.pop();
    if (fn !== undefined) await fn();
  }
});

describe('MCP restart and re-injection recovery E2E', () => {
  test('Cycle A: Coordinator Unix-socket MCP bridge re-mounts cleanly after teardown and serves list_tasks + inspect_task', async () => {
    const s = bootServer({ authToken: 'owner-token-restart-a' });
    cleanups.push(() => s.dispose());
    const streamsDir = join(s.homeDir, 'streams');
    const store = new OarStreamStore({ db: s.db, streamsDir });

    const projectId = newRecordId();
    const now = nowMs();
    s.db
      .insert(project)
      .values({ id: projectId, teamId: s.team.id, name: 'Restart Recovery Proj' })
      .run();

    const chief = ensureChief({ db: s.db, hub: s.hub, user: s.user }, s.team.id);
    const threadId = newChiefThreadId(newUuidv7());
    s.db
      .insert(chiefThread)
      .values({
        id: threadId,
        chiefId: chief.id,
        teamId: s.team.id,
        userId: s.user.id,
        projectId,
        title: 'Restart Test Thread',
        sessionId: newRecordId(),
        sessionOpenedAt: now,
        sessionRuntime: 'pi',
        createdAt: now,
        updatedAt: now,
      })
      .run();

    const workerSession = await store.createSession({
      teamId: s.team.id,
      kind: 'worker',
      runtime: 'pi',
    });
    const workerSessionId = workerSession.id;

    const createdTodo = createAutonomousTodo(
      { db: s.db, hub: s.hub, user: s.user },
      {
        teamId: s.team.id,
        projectId,
        title: 'Survive MCP restart',
        spec: 'Verify task stays visible after bridge restart',
        createdBy: s.user.id,
        ownerId: s.user.id,
      },
    );
    const taskId = createdTodo.id;
    s.db
      .update(todo)
      .set({ phase: 'building', latestBuildId: workerSessionId })
      .where(eq(todo.id, taskId))
      .run();

    const coordSession = await store.createSession({
      teamId: s.team.id,
      kind: 'coordinator',
      runtime: 'pi',
    });

    const machineHub = {
      isConnected: () => false,
      sendToMachine: () => false,
      connectionId: () => undefined,
      onDisconnect: () => () => {},
    };
    const mountOpts = {
      secretBox: s.secretBox,
      db: s.db,
      store,
      machineHub,
      teamId: s.team.id,
      sessionId: coordSession.id,
      threadId,
      projectId,
      attachmentsDir: s.attachmentsDir,
      socketDirectory: join(s.dataDir, 'ht-restart'),
    };

    // Generation 1: mount, list tools, read task, then tear down.
    const mount1 = await mountCoordinatorMcpServers(mountOpts);
    expect(statSync(mount1.bridge.socketPath).mode & 0o777).toBe(0o600);
    const peer1 = new BridgeRpcPeer(mount1.bridge.socketPath);
    const init1 = await peer1.request('initialize', {
      protocolVersion: '2025-06-18',
      capabilities: {},
      clientInfo: { name: 'doubao', version: '1.0.0' },
    });
    expect(init1.error).toBeUndefined();
    const list1 = await peer1.request('tools/list');
    const names1 = ((list1.result?.tools as Array<{ name: string }>) ?? []).map((t) => t.name);
    expect(names1).toContain('list_tasks');
    expect(names1).toContain('message_task');
    const tasks1 = await peer1.request('tools/call', { name: 'list_tasks', arguments: {} });
    expect(tasks1.error).toBeUndefined();
    expect(textPayload(tasks1)).toContain('Survive MCP restart');

    await peer1.close();
    await mount1.close();

    // Generation 2: simulate server/bridge restart and re-inject onto same team/thread/session.
    const mount2 = await mountCoordinatorMcpServers(mountOpts);
    cleanups.push(() => mount2.close());
    expect(statSync(mount2.bridge.socketPath).mode & 0o777).toBe(0o600);
    const peer2 = new BridgeRpcPeer(mount2.bridge.socketPath);
    cleanups.push(() => peer2.close());

    const init2 = await peer2.request('initialize', {
      protocolVersion: '2025-06-18',
      capabilities: {},
      clientInfo: { name: 'doubao', version: '1.0.0' },
    });
    expect(init2.error).toBeUndefined();
    const list2 = await peer2.request('tools/list');
    const names2 = ((list2.result?.tools as Array<{ name: string }>) ?? []).map((t) => t.name);
    expect(names2).toEqual(names1);

    const tasks2 = await peer2.request('tools/call', { name: 'list_tasks', arguments: {} });
    expect(tasks2.error).toBeUndefined();
    expect(textPayload(tasks2)).toContain('Survive MCP restart');

    const inspected = await peer2.request('tools/call', {
      name: 'inspect_task',
      arguments: { taskId },
    });
    expect(inspected.error).toBeUndefined();
    expect(textPayload(inspected)).toContain(workerSessionId);
  });

  test('Cycle B: Worker HTTP bridge re-injects HTTP + lazy stdio + dynamically discovered third-party tools after restart', async () => {
    const calls: string[] = [];
    const coreTools = [
      {
        name: 'ask_user',
        alwaysLoad: true,
        description: 'Ask the owner a question.',
        inputSchema: { type: 'object', properties: { q: { type: 'string' } } },
        invoke: async () => 'asked',
      },
    ];
    const httpConnectorTool = {
      name: 'connector_github__create_issue',
      description: 'Create a GitHub issue.',
      inputSchema: {
        type: 'object',
        properties: { repo: { type: 'string' }, title: { type: 'string' } },
        required: ['repo', 'title'],
      },
      invoke: async (args: Record<string, unknown>) => {
        calls.push(`gh:${String(args.repo)}:${String(args.title)}`);
        return JSON.stringify({ created: true });
      },
    };
    const stdioProxy = lazyStdioMcp({
      slug: 'slack',
      command: 'node',
      args: ['-e', 'process.exit(0)'],
      tools: [
        {
          name: 'post_message',
          description: 'Post message to Slack channel.',
          inputSchema: {
            type: 'object',
            properties: { channel: { type: 'string' }, text: { type: 'string' } },
            required: ['channel', 'text'],
          },
        },
      ],
    });
    cleanups.push(() => stdioProxy.close());

    // Generation 1
    const bridge1 = await startHttpHostToolsBridge({
      serverName: 'cairn-worker',
      mcpLoadingTier: 'eager_needs_search',
      tools: [...coreTools, httpConnectorTool, ...stdioProxy.tools],
    });
    const srv1 = bridge1.server as { url: string; headers?: Record<string, string> };
    await callHttpBridge(srv1, 'initialize', {
      protocolVersion: '2025-03-26',
      capabilities: {},
      clientInfo: { name: 'doubao', version: '1.0.0' },
    });
    const search1 = await callHttpBridge(srv1, 'tools/call', {
      name: MCP_SEARCH_TOOLS_NAME,
      arguments: { query: 'github create issue' },
    });
    expect(textPayload(search1)).toContain('connector_github__create_issue');
    const call1 = await callHttpBridge(srv1, 'tools/call', {
      name: MCP_CALL_TOOL_NAME,
      arguments: {
        name: 'connector_github__create_issue',
        arguments: { repo: 'cairn-workspace/cairn', title: 'Before restart' },
      },
    });
    expect(call1.error).toBeUndefined();
    expect(calls).toEqual(['gh:cairn-workspace/cairn:Before restart']);
    await bridge1.close();

    // Generation 2: simulate worker restart + late dynamic stdio discovery via setTools()
    const bridge2 = await startHttpHostToolsBridge({
      serverName: 'cairn-worker',
      mcpLoadingTier: 'eager_needs_search',
      tools: [...coreTools, httpConnectorTool, ...stdioProxy.tools],
    });
    cleanups.push(() => bridge2.close());
    const dynamicNotionTool = {
      name: 'connector_notion__append_block',
      alwaysLoad: false,
      description: 'Append a block to a Notion page.',
      inputSchema: {
        type: 'object',
        properties: { pageId: { type: 'string' }, markdown: { type: 'string' } },
        required: ['pageId', 'markdown'],
      },
      invoke: async (args: Record<string, unknown>) => {
        calls.push(`notion:${String(args.pageId)}`);
        return JSON.stringify({ appended: true });
      },
    };
    await bridge2.setTools([
      ...coreTools,
      httpConnectorTool,
      ...stdioProxy.tools,
      dynamicNotionTool,
    ]);

    const srv2 = bridge2.server as { url: string; headers?: Record<string, string> };
    await callHttpBridge(srv2, 'initialize', {
      protocolVersion: '2025-03-26',
      capabilities: {},
      clientInfo: { name: 'doubao', version: '1.0.0' },
    });
    const list2 = await callHttpBridge(srv2, 'tools/list');
    const names2 = ((list2.result?.tools as Array<{ name: string }>) ?? []).map((t) => t.name);
    expect(names2).toContain('ask_user');
    expect(names2).toContain(MCP_SEARCH_TOOLS_NAME);
    expect(names2).toContain(MCP_CALL_TOOL_NAME);
    expect(names2).not.toContain('connector_github__create_issue');
    expect(names2).not.toContain('connector_slack__post_message');
    expect(names2).not.toContain('connector_notion__append_block');

    for (const [query, expected] of [
      ['github create issue', 'connector_github__create_issue'],
      ['slack post message', 'connector_slack__post_message'],
      ['notion append block', 'connector_notion__append_block'],
    ] as const) {
      const s = await callHttpBridge(srv2, 'tools/call', {
        name: MCP_SEARCH_TOOLS_NAME,
        arguments: { query },
      });
      expect(textPayload(s)).toContain(expected);
    }

    const call2 = await callHttpBridge(srv2, 'tools/call', {
      name: MCP_CALL_TOOL_NAME,
      arguments: {
        name: 'connector_notion__append_block',
        arguments: { pageId: 'pg-after-restart', markdown: 'ok' },
      },
    });
    expect(call2.error).toBeUndefined();
    expect(calls).toEqual(['gh:cairn-workspace/cairn:Before restart', 'notion:pg-after-restart']);
  });
});
