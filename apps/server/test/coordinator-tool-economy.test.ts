import { connect as connectSocket, type Socket } from 'node:net';
import { join } from 'node:path';
import {
  buildEconomyToolsList,
  MCP_CALL_TOOL_NAME,
  MCP_SEARCH_TOOLS_NAME,
  QUERY_RESULT_TOOL_DESCRIPTOR,
} from '@cairn/oar-runtime';
import { eq } from 'drizzle-orm';
import { afterEach, describe, expect, test } from 'vitest';
import { machine } from '../src/db/schema.js';
import { oarStreamStoreOf } from '../src/routes/oar-streams.js';
import {
  buildCoordinatorMcpTools,
  COORDINATOR_CORE_TOOL_NAMES,
  mountCoordinatorMcpServers,
} from '../src/services/coordinator/oar-coordinator-mcp.js';
import { bootServer } from './helpers.js';

const EXPECTED_COORDINATOR_L1_TOOLS = [
  'reply_to_owner',
  'no_action_needed',
  'ask_user',
  'dispatch_task',
  'steer_task',
  'inspect_task',
  'list_tasks',
  'ship_task',
  'stop_task',
  'archive_tasks',
  'request_secret',
  'request_project_code',
  'memory_search',
  'memory_write',
] as const;

const EXPECTED_COORDINATOR_L2_BUILTINS = [
  'list_models',
  'list_machines',
  'get_runtime_info',
  'create_project',
  'update_project',
  'automations',
  'send_later',
  'subscribe_pr',
  'watch_url',
  'get_settings_snapshot',
  'read_attachment',
  'archive_project',
  'delete_project',
  'delete_tasks',
  'search_history',
  'cairn_docs_search',
  'find_thread',
  'read_thread',
] as const;

interface JsonRpcResponse {
  readonly id?: number;
  readonly result?: Record<string, unknown>;
  readonly error?: { readonly code: number; readonly message: string };
}

class UnixMcpClient {
  private readonly socket: Socket;
  private nextId = 1;
  private buffer = '';
  private readonly pending = new Map<
    number,
    { resolve: (res: JsonRpcResponse) => void; reject: (err: Error) => void }
  >();

  private constructor(socket: Socket) {
    this.socket = socket;
    socket.on('data', (chunk: Buffer) => {
      this.buffer += chunk.toString('utf8');
      for (;;) {
        const nl = this.buffer.indexOf('\n');
        if (nl === -1) break;
        const line = this.buffer.slice(0, nl).trim();
        this.buffer = this.buffer.slice(nl + 1);
        if (line === '') continue;
        const msg = JSON.parse(line) as JsonRpcResponse;
        if (typeof msg.id === 'number') {
          const waiter = this.pending.get(msg.id);
          if (waiter !== undefined) {
            this.pending.delete(msg.id);
            waiter.resolve(msg);
          }
        }
      }
    });
    socket.on('error', (err) => {
      for (const waiter of this.pending.values()) waiter.reject(err);
      this.pending.clear();
    });
  }

  static async connect(socketPath: string): Promise<UnixMcpClient> {
    const socket = await new Promise<Socket>((resolve, reject) => {
      const sock = connectSocket(socketPath);
      sock.once('connect', () => resolve(sock));
      sock.once('error', reject);
    });
    return new UnixMcpClient(socket);
  }

  request(method: string, params: Record<string, unknown> = {}): Promise<JsonRpcResponse> {
    const id = this.nextId++;
    return new Promise((resolve, reject) => {
      this.pending.set(id, { resolve, reject });
      this.socket.write(`${JSON.stringify({ jsonrpc: '2.0', id, method, params })}\n`);
    });
  }

  notify(method: string, params: Record<string, unknown> = {}): void {
    this.socket.write(`${JSON.stringify({ jsonrpc: '2.0', method, params })}\n`);
  }

  close(): void {
    this.socket.destroy();
  }
}

const disposables: Array<() => Promise<void> | void> = [];

afterEach(async () => {
  for (const dispose of disposables.splice(0).reverse()) {
    await dispose();
  }
});

describe('T2 Coordinator L1/L2 tool economy (#7973)', () => {
  test('T2-E1-coord-l1-budget: pins exactly the 14 curated L1 built-ins and defers low-frequency built-ins to L2', () => {
    const s = bootServer({});
    disposables.push(() => s.dispose());

    const tools = buildCoordinatorMcpTools({
      db: s.db,
      store: oarStreamStoreOf(s.ctx),
      machineHub: s.machineHub,
      secretBox: s.secretBox,
      convHub: s.convHub,
      hub: s.hub,
      user: s.user,
      dataDir: s.dataDir,
      teamId: s.team.id,
      sessionId: 'coord-t2-e1',
      threadId: 'chief-t2-e1',
      attachmentsDir: s.attachmentsDir,
      reposDir: s.reposDir,
    });

    const l1Tools = tools.filter((tool) => tool.alwaysLoad === true);
    const l2Tools = tools.filter((tool) => tool.alwaysLoad !== true);
    const l1Bytes = Buffer.byteLength(
      JSON.stringify(
        l1Tools.map(({ name, description, inputSchema }) => ({ name, description, inputSchema })),
      ),
      'utf8',
    );
    const totalBytes = Buffer.byteLength(
      JSON.stringify(
        tools.map(({ name, description, inputSchema }) => ({ name, description, inputSchema })),
      ),
      'utf8',
    );

    expect(l1Tools.length).toBeLessThanOrEqual(16);
    expect(l1Tools.length).toBe(EXPECTED_COORDINATOR_L1_TOOLS.length);
    expect(l1Tools.map((t) => t.name).sort()).toEqual([...EXPECTED_COORDINATOR_L1_TOOLS].sort());
    expect([...COORDINATOR_CORE_TOOL_NAMES].sort()).toEqual(
      [...EXPECTED_COORDINATOR_L1_TOOLS].sort(),
    );
    expect(l2Tools.map((t) => t.name)).toEqual(
      expect.arrayContaining([...EXPECTED_COORDINATOR_L2_BUILTINS]),
    );
    for (const l2Name of EXPECTED_COORDINATOR_L2_BUILTINS) {
      const tool = tools.find((entry) => entry.name === l2Name);
      expect(tool, `${l2Name} must remain mounted as an L2 tool`).toBeDefined();
      expect(tool?.alwaysLoad, `${l2Name} must be deferred (alwaysLoad: false)`).toBe(false);
    }
    expect(tools.some((t) => t.name === 'notify_owner' || t.name === 'notify_user')).toBe(false);
    expect(l1Bytes).toBeLessThan(totalBytes);
    expect(l1Bytes).toBeLessThan(21_000);
  });

  test('T2-E2-coord-l2-reachable & T2-E5-unicode-bm25: Type C exposes search/call, discovers every L2 built-in (EN/CJK), and executes with ACL intact', async () => {
    const s = bootServer({});
    disposables.push(() => s.dispose());

    // Add an offline remote runner so we also verify L2 tools remain reachable when remote runners are offline.
    const now = Date.now();
    s.db
      .insert(machine)
      .values({
        id: 'offline-runner-1',
        teamId: s.team.id,
        name: 'offline-lab-box',
        kind: 'remote',
        online: false,
        acceptsAutoDispatch: true,
        lastSeenAt: now - 60_000,
      })
      .run();

    const mount = await mountCoordinatorMcpServers({
      db: s.db,
      store: oarStreamStoreOf(s.ctx),
      machineHub: s.machineHub,
      secretBox: s.secretBox,
      convHub: s.convHub,
      hub: s.hub,
      user: s.user,
      dataDir: s.dataDir,
      teamId: s.team.id,
      sessionId: 'coord-t2-e2',
      threadId: 'chief-t2-e2',
      attachmentsDir: s.attachmentsDir,
      reposDir: s.reposDir,
      socketDirectory: join(s.dataDir, 'ht-t2-e2'),
    });
    disposables.push(() => mount.close());

    const deferredBuiltIns = mount.tools.filter((tool) => tool.alwaysLoad !== true);
    expect(deferredBuiltIns.length).toBeGreaterThanOrEqual(EXPECTED_COORDINATOR_L2_BUILTINS.length);

    // Pure economy list check for Type C client
    const typeCList = buildEconomyToolsList({
      permittedTools: mount.tools,
      clientName: 'codex-mcp-client',
      mcpLoadingTier: 'eager_needs_search',
      economy: { maxDirectTools: 16 },
      queryResultTool: QUERY_RESULT_TOOL_DESCRIPTOR,
      hasStoredResults: false,
    });
    const typeCNames = typeCList.map((t) => t.name);
    for (const l1 of EXPECTED_COORDINATOR_L1_TOOLS) {
      expect(typeCNames).toContain(l1);
    }
    expect(typeCNames).toContain(MCP_SEARCH_TOOLS_NAME);
    expect(typeCNames).toContain(MCP_CALL_TOOL_NAME);
    for (const l2 of EXPECTED_COORDINATOR_L2_BUILTINS) {
      expect(typeCNames, `Type C tools/list must defer ${l2}`).not.toContain(l2);
    }

    // Empty L2 boundary: when only L1 tools exist, search meta-tools are omitted cleanly.
    const l1OnlyList = buildEconomyToolsList({
      permittedTools: mount.tools.filter((t) => t.alwaysLoad === true),
      clientName: 'codex-mcp-client',
      mcpLoadingTier: 'eager_needs_search',
      economy: { maxDirectTools: 16 },
      queryResultTool: QUERY_RESULT_TOOL_DESCRIPTOR,
      hasStoredResults: false,
    });
    expect(l1OnlyList.map((t) => t.name)).not.toContain(MCP_SEARCH_TOOLS_NAME);
    expect(l1OnlyList.map((t) => t.name)).not.toContain(MCP_CALL_TOOL_NAME);

    // Live Unix-socket MCP bridge verification for Type C client
    const client = await UnixMcpClient.connect(mount.bridge.socketPath);
    disposables.push(() => client.close());

    const initRes = await client.request('initialize', {
      protocolVersion: '2025-06-18',
      capabilities: {},
      clientInfo: { name: 'codex-mcp-client', version: '1.0.0' },
    });
    expect(initRes.error).toBeUndefined();
    client.notify('notifications/initialized');

    const listed = await client.request('tools/list');
    const listedTools = (listed.result?.tools ?? []) as Array<{ name: string }>;
    const listedNames = listedTools.map((t) => t.name);
    expect(listedNames).toContain(MCP_SEARCH_TOOLS_NAME);
    expect(listedNames).toContain(MCP_CALL_TOOL_NAME);
    for (const l2 of EXPECTED_COORDINATOR_L2_BUILTINS) {
      expect(listedNames).not.toContain(l2);
    }

    const search = async (query: string) => {
      const res = await client.request('tools/call', {
        name: MCP_SEARCH_TOOLS_NAME,
        arguments: { query, limit: 10 },
      });
      expect(res.error).toBeUndefined();
      const content = (res.result?.content ?? []) as Array<{ text?: string }>;
      return JSON.parse(content[0]?.text ?? '{}') as {
        matches: Array<{ name: string; score: number }>;
      };
    };

    // Every single deferred Coordinator built-in must be discoverable by canonical name
    for (const deferred of deferredBuiltIns) {
      const found = await search(deferred.name);
      expect(
        found.matches.some((m) => m.name === deferred.name),
        `mcp_search_tools must find deferred tool ${deferred.name}`,
      ).toBe(true);
    }

    // T2-E5: English & CJK BM25 queries + long multilingual query
    expect((await search('settings snapshot quota')).matches.map((m) => m.name)).toContain(
      'get_settings_snapshot',
    );
    expect((await search('earlier chats quotes')).matches.map((m) => m.name)).toContain(
      'search_history',
    );
    expect((await search('inbound webhook inbox')).matches.map((m) => m.name)).toContain(
      'watch_url',
    );
    // BM25F uses CJK bigrams (`我之`, `之前`, `跟你`...), matching `search_history`'s Chinese hint
    expect((await search('我之前跟你说的')).matches.map((m) => m.name)).toContain('search_history');

    const longMultilingual = await search(`${'历史对话记录查询'.repeat(40)} settings 🔍 日本語`);
    expect(Array.isArray(longMultilingual.matches)).toBe(true);

    // Dirty input: empty query returns [] without crashing; missing required query or unknown arg returns InvalidParams
    expect((await search('')).matches).toEqual([]);
    const malformed = await client.request('tools/call', {
      name: MCP_SEARCH_TOOLS_NAME,
      arguments: {},
    });
    expect(malformed.error).toBeDefined();
    const extraArg = await client.request('tools/call', {
      name: MCP_SEARCH_TOOLS_NAME,
      arguments: { query: 'settings', bogus: true },
    });
    expect(extraArg.error).toBeDefined();

    // Real dispatch via mcp_call_tool (including concurrent calls & offline runner state)
    const [runtimeRes, machinesRes, settingsRes] = await Promise.all([
      client.request('tools/call', {
        name: MCP_CALL_TOOL_NAME,
        arguments: { name: 'get_runtime_info', arguments: {} },
      }),
      client.request('tools/call', {
        name: MCP_CALL_TOOL_NAME,
        arguments: { name: 'list_machines', arguments: {} },
      }),
      client.request('tools/call', {
        name: MCP_CALL_TOOL_NAME,
        arguments: { name: 'get_settings_snapshot', arguments: {} },
      }),
    ]);
    expect(runtimeRes.error).toBeUndefined();
    expect(machinesRes.error).toBeUndefined();
    expect(settingsRes.error).toBeUndefined();
    const machinesPayload = JSON.parse(
      ((machinesRes.result?.content ?? []) as Array<{ text?: string }>)[0]?.text ?? '{}',
    ) as { machines: Array<{ id: string; online: boolean }> };
    expect(machinesPayload.machines.find((m) => m.id === 'offline-runner-1')?.online).toBe(false);

    // ACL integrity: unmounted/worker-only tools cannot be called via mcp_call_tool
    const forbidden = await client.request('tools/call', {
      name: MCP_CALL_TOOL_NAME,
      arguments: { name: 'attach_file', arguments: {} },
    });
    expect(forbidden.error).toBeDefined();
    expect(
      s.db.select().from(machine).where(eq(machine.id, 'offline-runner-1')).get()?.online,
    ).toBe(false);
  });

  test('T2-E3-type-a-anthropic-meta: Claude Code receives _meta["anthropic/alwaysLoad"] on the 14 L1 built-ins only and zero L2 built-ins', async () => {
    const s = bootServer({});
    disposables.push(() => s.dispose());

    const mount = await mountCoordinatorMcpServers({
      db: s.db,
      store: oarStreamStoreOf(s.ctx),
      machineHub: s.machineHub,
      secretBox: s.secretBox,
      convHub: s.convHub,
      hub: s.hub,
      user: s.user,
      dataDir: s.dataDir,
      teamId: s.team.id,
      sessionId: 'coord-t2-e3',
      threadId: 'chief-t2-e3',
      attachmentsDir: s.attachmentsDir,
      reposDir: s.reposDir,
      socketDirectory: join(s.dataDir, 'ht-t2-e3'),
    });
    disposables.push(() => mount.close());

    const client = await UnixMcpClient.connect(mount.bridge.socketPath);
    disposables.push(() => client.close());

    const initRes = await client.request('initialize', {
      protocolVersion: '2025-06-18',
      capabilities: {},
      clientInfo: { name: 'claude-code', version: '2.1.345' },
    });
    expect(initRes.error).toBeUndefined();
    client.notify('notifications/initialized');

    const listed = await client.request('tools/list');
    const listedTools = (listed.result?.tools ?? []) as Array<{
      name: string;
      _meta?: Record<string, unknown>;
    }>;
    const byName = new Map(listedTools.map((t) => [t.name, t]));

    for (const l1 of EXPECTED_COORDINATOR_L1_TOOLS) {
      expect(byName.get(l1)?._meta, `L1 tool ${l1} must tag anthropic/alwaysLoad`).toEqual({
        'anthropic/alwaysLoad': true,
      });
    }
    for (const l2 of EXPECTED_COORDINATOR_L2_BUILTINS) {
      expect(byName.get(l2), `Type A still lists ${l2} for native tool search`).toBeDefined();
      expect(
        byName.get(l2)?._meta?.['anthropic/alwaysLoad'],
        `L2 tool ${l2} must NOT carry anthropic/alwaysLoad`,
      ).toBeUndefined();
    }
  });

  test('B8-watch-url-description: clarifies inbound webhook inbox URL and explicitly excludes web-page monitoring/scraping', () => {
    const s = bootServer({});
    disposables.push(() => s.dispose());

    const tools = buildCoordinatorMcpTools({
      db: s.db,
      store: oarStreamStoreOf(s.ctx),
      machineHub: s.machineHub,
      secretBox: s.secretBox,
      convHub: s.convHub,
      hub: s.hub,
      user: s.user,
      dataDir: s.dataDir,
      teamId: s.team.id,
      sessionId: 'coord-t2-b8',
      threadId: 'chief-t2-b8',
      attachmentsDir: s.attachmentsDir,
      reposDir: s.reposDir,
    });

    const watchUrl = tools.find((tool) => tool.name === 'watch_url');
    expect(watchUrl).toBeDefined();
    expect(watchUrl?.alwaysLoad).toBe(false);
    expect(watchUrl?.description ?? '').toMatch(/inbound webhook/i);
    expect(watchUrl?.description ?? '').toMatch(/not\b.*(?:web[- ]?page|monitor|scraper|poller)/i);
  });
});
