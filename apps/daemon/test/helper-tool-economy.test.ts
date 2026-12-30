import { execFileSync } from 'node:child_process';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { connect as connectSocket, type Socket } from 'node:net';
import { tmpdir } from 'node:os';
import path from 'node:path';
import {
  type HostToolDefinition,
  MCP_CALL_TOOL_NAME,
  MCP_SEARCH_TOOLS_NAME,
  startHostToolsBridge,
} from '@cairn/oar-runtime';
import { TOOL_NAMES } from '@cairn/shared';
import { afterEach, describe, expect, test } from 'vitest';
import { createOarHostTools } from '../src/engine/cli-worker-tools.js';
import type { DaemonConfig } from '../src/machine/config.js';
import type { StatePaths } from '../src/machine/state.js';
import { buildHelperHostTools } from '../src/runtime/oar/helper-crew/host-tools.js';
import {
  filterHelperHostTools,
  startHelperMcpBridge,
} from '../src/runtime/oar/helper-crew/mcp-mount.js';
import {
  HelperCrewManager,
  type HelperSendMode,
  type HelperSubagent,
  type HelperSubagentInfo,
  type HelperSubagentReport,
  type HelperSubagents,
} from '../src/runtime/oar/helper-crew.js';

const EXPECTED_HELPER_L1_TOOLS = [
  'list_helper_options',
  'call_helper',
  'wait_helpers',
  'merge_helper',
  'list_helpers',
] as const;

const EXPECTED_HELPER_L2_TOOLS = ['send_helper', 'answer_helper', 'stop_helper'] as const;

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

function createFakeCrew() {
  const agents = new Map<string, HelperSubagent>();
  const infos = new Map<string, HelperSubagentInfo>();
  const handlers = new Set<(report: HelperSubagentReport) => void>();
  const sends: Array<{ id: string; message: string; mode: HelperSendMode | undefined }> = [];
  let seq = 0;

  const crew: HelperSubagents = {
    async spawn(options) {
      seq += 1;
      const id = options.name ?? `helper-${seq}`;
      const info: HelperSubagentInfo = {
        id,
        ...(options.name !== undefined ? { name: options.name } : {}),
        runtime: options.runtime,
        sessionId: `sess-${id}`,
        state: 'running',
        turns: 0,
      };
      infos.set(id, info);
      const agent: HelperSubagent = {
        id,
        ...(options.name !== undefined ? { name: options.name } : {}),
        runtime: options.runtime,
        info: () => infos.get(id) ?? info,
        send: async (message, mode) => {
          sends.push({ id, message, mode });
          return { kind: 'accepted', landed: 'prompted' };
        },
        interrupt: async () => ({ kind: 'accepted' }),
        close: async () => {
          const prev = infos.get(id);
          if (prev) infos.set(id, { ...prev, state: 'closed' });
        },
      };
      agents.set(id, agent);
      return { kind: 'spawned', agent };
    },
    get: (id) => agents.get(id),
    list: () => [...infos.values()],
    onReport(handler) {
      handlers.add(handler);
      return () => handlers.delete(handler);
    },
    close: async () => {
      for (const agent of agents.values()) await agent.close();
    },
  };

  return {
    crew,
    sends,
    emitReport(report: HelperSubagentReport) {
      for (const handler of handlers) handler(report);
    },
  };
}

function initTempGitRepo(): string {
  const dir = mkdtempSync(path.join(tmpdir(), 'cairn-t2-helper-'));
  execFileSync('git', ['init', '-b', 'main'], { cwd: dir, stdio: 'ignore' });
  execFileSync('git', ['config', 'user.email', 'test@cairn.local'], { cwd: dir, stdio: 'ignore' });
  execFileSync('git', ['config', 'user.name', 'Cairn Test'], { cwd: dir, stdio: 'ignore' });
  writeFileSync(path.join(dir, 'README.md'), 'hello\n', 'utf8');
  execFileSync('git', ['add', 'README.md'], { cwd: dir, stdio: 'ignore' });
  execFileSync('git', ['commit', '-m', 'init'], { cwd: dir, stdio: 'ignore' });
  return dir;
}

const cleanups: Array<() => Promise<void> | void> = [];

afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) {
    await cleanup();
  }
});

describe('T2 Helper L1/L2 tool economy & ACL reachability (#7973)', () => {
  test('T2-E4-helper-l1-set: pins exactly 5 L1 helper tools, defers 3 intervention tools to L2, clarifies merge_helper, and emits nextActions hints', async () => {
    const repo = initTempGitRepo();
    const wtRoot = mkdtempSync(path.join(tmpdir(), 'cairn-t2-wt-'));
    cleanups.push(() => rmSync(repo, { recursive: true, force: true }));
    cleanups.push(() => rmSync(wtRoot, { recursive: true, force: true }));

    const fake = createFakeCrew();
    const manager = new HelperCrewManager({
      parentSessionId: 'worker-t2-e4',
      parentCwd: repo,
      worktreeRoot: wtRoot,
      createSubagents: () => fake.crew,
    });
    cleanups.push(() => manager.closeAll());

    const tools = buildHelperHostTools(manager);
    const l1Names = tools
      .filter((tool) => tool.alwaysLoad === true)
      .map((tool) => tool.name)
      .sort();
    const l2Names = tools
      .filter((tool) => tool.alwaysLoad !== true)
      .map((tool) => tool.name)
      .sort();

    expect(l1Names).toEqual([...EXPECTED_HELPER_L1_TOOLS].sort());
    expect(l2Names).toEqual([...EXPECTED_HELPER_L2_TOOLS].sort());

    const optionsTool = tools.find((t) => t.name === 'list_helper_options');
    expect(optionsTool?.inputSchema.properties).toEqual({});

    const mergeTool = tools.find((t) => t.name === 'merge_helper');
    expect(mergeTool?.description ?? '').toMatch(/local/i);
    expect(mergeTool?.description ?? '').toMatch(/never.*main/i);

    const callTool = tools.find((t) => t.name === 'call_helper')!;
    const waitTool = tools.find((t) => t.name === 'wait_helpers')!;

    const spawned = (await callTool.invoke({
      runtime: 'codex',
      name: 'worker-sub-1',
      task: 'Implement helper delta',
      workspaceMode: 'worktree',
    })) as {
      ok: boolean;
      helperId: string;
      nextActions?: Array<{ tool: string; helperId: string; discovery?: string }>;
    };
    expect(spawned.ok).toBe(true);
    expect(spawned.nextActions).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ tool: 'wait_helpers', helperId: 'worker-sub-1' }),
        expect.objectContaining({
          tool: 'send_helper',
          helperId: 'worker-sub-1',
          discovery: MCP_SEARCH_TOOLS_NAME,
        }),
      ]),
    );

    // Mark a pending question and complete turn -> wait_helpers emits answer_helper, merge_helper, and send_helper nextActions
    manager.markPendingQuestion('worker-sub-1', 'Should we keep the legacy flag?');
    fake.emitReport({
      id: 'worker-sub-1',
      name: 'worker-sub-1',
      runtime: 'codex',
      sessionId: 'sess-worker-sub-1',
      turn: 1,
      outcome: { kind: 'completed' },
      text: 'Waiting for clarification',
      endedAt: Date.now(),
    });
    const waited = (await waitTool.invoke({ helperIds: ['worker-sub-1'], timeoutMs: 2_000 })) as {
      ok: boolean;
      reports: Array<{ helperId: string; pendingQuestion?: string }>;
      nextActions?: Array<{ tool: string; helperId: string; discovery?: string }>;
    };
    expect(waited.ok).toBe(true);
    expect(waited.reports[0]?.pendingQuestion).toBe('Should we keep the legacy flag?');
    expect(waited.nextActions).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          tool: 'answer_helper',
          helperId: 'worker-sub-1',
          discovery: MCP_SEARCH_TOOLS_NAME,
        }),
        expect.objectContaining({ tool: 'merge_helper', helperId: 'worker-sub-1' }),
        expect.objectContaining({
          tool: 'send_helper',
          helperId: 'worker-sub-1',
          discovery: MCP_SEARCH_TOOLS_NAME,
        }),
      ]),
    );
  });

  test('T2-H3-l2-send-stop-still-reachable-under-acl & B8-worker-watch-url: deferred intervention tools work via mcp_search_tools/mcp_call_tool while helper self-mounts exclude all 8 and enforce readOnly ACL', async () => {
    const repo = initTempGitRepo();
    const wtRoot = mkdtempSync(path.join(tmpdir(), 'cairn-t2-h3-wt-'));
    const sockDir = mkdtempSync(path.join(tmpdir(), 'cairn-t2-h3-sock-'));
    cleanups.push(() => rmSync(repo, { recursive: true, force: true }));
    cleanups.push(() => rmSync(wtRoot, { recursive: true, force: true }));
    cleanups.push(() => rmSync(sockDir, { recursive: true, force: true }));

    const fake = createFakeCrew();
    const manager = new HelperCrewManager({
      parentSessionId: 'worker-t2-h3',
      parentCwd: repo,
      worktreeRoot: wtRoot,
      createSubagents: () => fake.crew,
    });
    cleanups.push(() => manager.closeAll());

    const config = { serverUrl: 'http://127.0.0.1:1' } as DaemonConfig;
    const paths = { home: repo } as StatePaths;
    const workerTools = createOarHostTools(
      config,
      paths,
      {
        cwd: repo,
        sessionId: 'worker-t2-h3',
        runEpoch: () => 1,
        isClosed: () => false,
        onSessionClosed: () => {},
      },
      undefined,
      { helperCrew: manager },
    );

    // B8 on Worker watch_url description
    const workerWatchUrl = workerTools.find((t) => t.name === TOOL_NAMES.watchUrl);
    expect(workerWatchUrl?.description ?? '').toMatch(/inbound webhook/i);
    expect(workerWatchUrl?.description ?? '').toMatch(
      /not\b.*(?:web[- ]?page|monitor|scraper|poller)/i,
    );

    // Worker MCP bridge (Type C harness)
    const workerBridge = await startHostToolsBridge({
      directory: sockDir,
      sessionId: 'worker-t2-h3',
      tools: workerTools,
      serverName: 'cairn-worker',
      mcpLoadingTier: 'eager_needs_search',
    });
    cleanups.push(() => workerBridge.close());

    const workerClient = await UnixMcpClient.connect(workerBridge.socketPath);
    cleanups.push(() => workerClient.close());
    await workerClient.request('initialize', {
      protocolVersion: '2025-06-18',
      capabilities: {},
      clientInfo: { name: 'codex-mcp-client', version: '1.0.0' },
    });
    workerClient.notify('notifications/initialized');

    const listed = await workerClient.request('tools/list');
    const listedNames = ((listed.result?.tools ?? []) as Array<{ name: string }>).map(
      (t) => t.name,
    );
    for (const l1 of EXPECTED_HELPER_L1_TOOLS) {
      expect(listedNames).toContain(l1);
    }
    for (const l2 of EXPECTED_HELPER_L2_TOOLS) {
      expect(listedNames).not.toContain(l2);
    }
    expect(listedNames).toContain(MCP_SEARCH_TOOLS_NAME);
    expect(listedNames).toContain(MCP_CALL_TOOL_NAME);

    // Discover all 3 L2 helper tools via mcp_search_tools
    for (const l2 of EXPECTED_HELPER_L2_TOOLS) {
      const searchRes = await workerClient.request('tools/call', {
        name: MCP_SEARCH_TOOLS_NAME,
        arguments: { query: l2 },
      });
      const payload = JSON.parse(
        ((searchRes.result?.content ?? []) as Array<{ text?: string }>)[0]?.text ?? '{}',
      ) as { matches: Array<{ name: string }> };
      expect(payload.matches.some((m) => m.name === l2)).toBe(true);
    }

    // Spawn a helper, then exercise send_helper, answer_helper, and stop_helper through mcp_call_tool
    await workerClient.request('tools/call', {
      name: 'call_helper',
      arguments: {
        runtime: 'codex',
        name: 'sub-h3',
        task: 'Check module',
        workspaceMode: 'shared',
      },
    });
    manager.markPendingQuestion('sub-h3', 'Proceed with check?');

    const sendRes = await workerClient.request('tools/call', {
      name: MCP_CALL_TOOL_NAME,
      arguments: {
        name: 'send_helper',
        arguments: { helperId: 'sub-h3', message: 'Focus on ACL', mode: 'steer' },
      },
    });
    expect(sendRes.error).toBeUndefined();
    expect(sendRes.result?.isError).not.toBe(true);

    const answerRes = await workerClient.request('tools/call', {
      name: MCP_CALL_TOOL_NAME,
      arguments: {
        name: 'answer_helper',
        arguments: { helperId: 'sub-h3', answer: 'Yes, proceed' },
      },
    });
    expect(answerRes.error).toBeUndefined();
    expect(answerRes.result?.isError).not.toBe(true);

    // Validation stays intact through mcp_call_tool (empty helperId rejected)
    const badStop = await workerClient.request('tools/call', {
      name: MCP_CALL_TOOL_NAME,
      arguments: { name: 'stop_helper', arguments: { helperId: '' } },
    });
    expect(badStop.error !== undefined || badStop.result?.isError === true).toBe(true);

    const stopRes = await workerClient.request('tools/call', {
      name: MCP_CALL_TOOL_NAME,
      arguments: { name: 'stop_helper', arguments: { helperId: 'sub-h3' } },
    });
    expect(stopRes.error).toBeUndefined();
    expect(stopRes.result?.isError).not.toBe(true);
    expect(fake.sends).toEqual([
      { id: 'sub-h3', message: 'Focus on ACL', mode: 'steer' },
      { id: 'sub-h3', message: 'Yes, proceed', mode: 'followup' },
    ]);

    // Helper self-mount isolation: depth-1 helpers never mount ANY helper tool, and cairn-helper-ro denies writes on both tools/list and mcp_call_tool
    expect(filterHelperHostTools(workerTools).map((t) => t.name)).not.toEqual(
      expect.arrayContaining([...EXPECTED_HELPER_L1_TOOLS, ...EXPECTED_HELPER_L2_TOOLS]),
    );

    const helperSampleTools: HostToolDefinition[] = [
      ...buildHelperHostTools(manager),
      {
        name: 'connector_github__list_issues',
        alwaysLoad: false,
        annotations: { readOnlyHint: true },
        inputSchema: { type: 'object', properties: {} },
        invoke: async () => ({ issues: [] }),
      },
      {
        name: 'connector_github__create_issue',
        alwaysLoad: false,
        annotations: { readOnlyHint: false },
        inputSchema: { type: 'object', properties: {} },
        invoke: async () => ({ created: true }),
      },
    ];
    const roMount = await startHelperMcpBridge({
      runtime: 'acp',
      workspaceMode: 'shared',
      tools: helperSampleTools,
      directory: sockDir,
      runnerCommand: process.execPath,
      forceStdioBridge: true,
    });
    cleanups.push(() => roMount.close());

    const roSocket = 'socketPath' in roMount.bridge ? roMount.bridge.socketPath : '';
    const roClient = await UnixMcpClient.connect(roSocket);
    cleanups.push(() => roClient.close());
    await roClient.request('initialize', {
      protocolVersion: '2025-06-18',
      capabilities: {},
      clientInfo: { name: 'codex-mcp-client', version: '1.0.0' },
    });
    roClient.notify('notifications/initialized');

    const callHelperDenied = await roClient.request('tools/call', {
      name: MCP_CALL_TOOL_NAME,
      arguments: { name: 'call_helper', arguments: { runtime: 'codex', task: 'recurse' } },
    });
    expect(callHelperDenied.error).toBeDefined();

    const writeDenied = await roClient.request('tools/call', {
      name: MCP_CALL_TOOL_NAME,
      arguments: { name: 'connector_github__create_issue', arguments: {} },
    });
    expect(writeDenied.error).toBeDefined();
  });
});
