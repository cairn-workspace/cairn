import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { hostname } from 'node:os';
import { join } from 'node:path';
import { createAcpOarRuntime, createHomeAcpRuntime } from '@cairn/oar-runtime';
import {
  DOUBAO_ACP_AGENT_ID,
  type MachineCapabilities,
  type MachineStreamEvent,
  turnErrorKind,
} from '@cairn/shared';
import { and, eq, like } from 'drizzle-orm';
import pino from 'pino';
import { afterEach, describe, expect, test } from 'vitest';
import { makeTestTempDir } from '../../../scripts/testing/test-tmpdir.mjs';
import { testSubscriptionModel } from '../src/accounts/providers/subscription-models.js';
import { chief, chiefMessage, chiefThread } from '../src/db/schema.js';
import { nowMs } from '../src/lib/ids.js';
import { acceptRunnerReply, type RunnerReplyHub } from '../src/machines/runner-replies.js';
import { setCoordinatorWake } from '../src/runtime/coordinator/coordinator-context.js';
import { startCoordinator } from '../src/runtime/coordinator/index.js';
import { COORDINATOR_CORE_TOOL_NAMES } from '../src/runtime/coordinator/oar-coordinator-mcp.js';
import { createCoordinatorRuntimeRegistry } from '../src/runtime/coordinator/oar-coordinator-runtime.js';
import { sendChiefMessage } from '../src/runtime/coordinator/service.js';
import { bootServer, insertMachine, seedRoute } from './helpers.js';

const MODEL = 'person-deepseek-v4-1-flash-261017';
const disposables: Array<() => Promise<void> | void> = [];

afterEach(async () => {
  setCoordinatorWake(() => {});
  for (const dispose of disposables.splice(0).reverse()) await dispose();
});

function signedInHost(): MachineCapabilities {
  return {
    mcpServers: [],
    skills: [],
    runnerProtocolVersion: 9,
    runtimes: [
      {
        runtime: 'doubao',
        installState: 'available',
        version: '2.41.1',
        installable: true,
        authState: 'logged_in',
        probedAt: nowMs(),
      },
    ],
    accounts: {
      doubao: {
        activeAccountId: 'doubao-1',
        accounts: [{ id: 'doubao-1', label: '豆包', state: 'signed-in', paused: false }],
      },
    },
  } as MachineCapabilities;
}

function writeDoubaoAgent(dir: string): string {
  const scriptPath = join(dir, 'fake-doubao-acp.mjs');
  writeFileSync(
    scriptPath,
    `import { spawn } from 'node:child_process';
import { appendFileSync, existsSync } from 'node:fs';
import { createInterface } from 'node:readline';
const TOOLS_LOG = ${JSON.stringify(join(dir, 'listed-tools.jsonl'))};
const MCP_EXITS = ${JSON.stringify(join(dir, 'mcp-exits'))};
const children = new Set();
const send = (msg) => process.stdout.write(JSON.stringify(msg) + '\\n');
const startServer = (server) => new Promise((resolve) => {
  const env = { ...process.env, ...Object.fromEntries(server.env.map((e) => [e.name, e.value])) };
  const child = spawn(server.command, server.args, { env, stdio: ['pipe', 'pipe', 'ignore'] });
  children.add(child);
  child.stdin.on('error', () => {});
  const pending = new Map();
  let nextId = 1;
  const request = (method, params) => new Promise((done) => {
    const id = nextId++;
    pending.set(id, done);
    child.stdin.write(JSON.stringify({ jsonrpc: '2.0', id, method, params }) + '\\n');
  });
  const failed = (errorCode) => resolve({ name: server.name, state: 'FAILED', errorCode });
  const timer = setTimeout(() => failed('INITIALIZE_TIMEOUT'), 15000);
  child.on('error', () => failed('STDIO_SPAWN_FAILED'));
  child.on('exit', () => failed('STDIO_PROCESS_EXITED'));
  if (existsSync(MCP_EXITS)) child.kill('SIGKILL');
  createInterface({ input: child.stdout }).on('line', (raw) => {
    const msg = JSON.parse(raw);
    pending.get(msg.id)?.(msg);
    pending.delete(msg.id);
  });
  (async () => {
    const init = await request('initialize', { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 'doubao-mcp-client', version: '1' } });
    child.stdin.write(JSON.stringify({ jsonrpc: '2.0', method: 'notifications/initialized' }) + '\\n');
    const catalog = ['tools/list'];
    if (init.result?.capabilities?.prompts) catalog.push('prompts/list');
    if (init.result?.capabilities?.resources) catalog.push('resources/list', 'resources/templates/list');
    const replies = await Promise.all(catalog.map((method) => request(method, {})));
    clearTimeout(timer);
    const refused = catalog.filter((_method, index) => replies[index].error !== undefined);
    if (refused.length > 0) return failed('CATALOG_REFUSED ' + refused.join(','));
    const call = async (name, args) => (await request('tools/call', { name, arguments: args })).result;
    resolve({ name: server.name, state: 'READY', tools: replies[0].result.tools.map((t) => t.name), call });
  })();
});
const sessions = new Map();
const rl = createInterface({ input: process.stdin, crlfDelay: Infinity });
rl.on('close', () => { for (const child of children) child.kill('SIGKILL'); process.exit(0); });
rl.on('line', async (raw) => {
  if (!raw.trim()) return;
  const msg = JSON.parse(raw);
  if (msg.method === 'initialize') {
    send({ jsonrpc: '2.0', id: msg.id, result: { protocolVersion: 1, agentInfo: { name: 'doubao', version: '2.41.1' }, agentCapabilities: { loadSession: true } } });
    return;
  }
  if (msg.method === 'session/new') {
    const servers = await Promise.all((msg.params.mcpServers ?? []).map(startServer));
    const down = servers.filter((server) => server.state !== 'READY');
    if (down.length > 0) {
      send({ jsonrpc: '2.0', id: msg.id, error: { code: -32603, message: 'Internal error: MCP server startup failed.', data: { reason: 'mcp_server_start_failed', servers: down } } });
      return;
    }
    appendFileSync(TOOLS_LOG, JSON.stringify(servers.flatMap((server) => server.tools)) + '\\n');
    const sessionId = 'doubao-sess-' + Date.now();
    sessions.set(sessionId, servers);
    send({ jsonrpc: '2.0', id: msg.id, result: { sessionId, models: { currentModelId: ${JSON.stringify(MODEL)}, availableModels: [{ id: ${JSON.stringify(MODEL)}, name: 'DeepSeek V4.1 Flash' }] } } });
    return;
  }
  if (msg.method === 'session/prompt') {
    const sid = msg.params?.sessionId;
    const asked = JSON.stringify(msg.params?.prompt ?? '');
    const cairn = (sessions.get(sid) ?? []).find((server) => server.name === 'cairn' || server.name.startsWith('cairn-'));
    if (asked.includes('任务') && cairn !== undefined) {
      const listed = await cairn.call('list_tasks', {});
      const text = (listed?.content ?? []).map((block) => block.text ?? '').join('').slice(0, 80);
      send({ jsonrpc: "2.0", method: "session/update", params: { sessionId: sid, update: { sessionUpdate: "tool_call", toolCallId: "seen", title: "list_tasks", status: "completed" } } });
      send({ jsonrpc: '2.0', method: 'session/update', params: { sessionId: sid, update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'list_tasks 返回：' + text } } } });
      send({ jsonrpc: '2.0', id: msg.id, result: { stopReason: 'end_turn' } });
      return;
    }
    send({ jsonrpc: "2.0", method: "session/update", params: { sessionId: sid, update: { sessionUpdate: "tool_call", toolCallId: "seen", title: "list_tasks", status: "completed" } } });
    send({ jsonrpc: '2.0', method: 'session/update', params: { sessionId: sid, update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'doubao answered' } } } });
    send({ jsonrpc: '2.0', id: msg.id, result: { stopReason: 'end_turn' } });
    return;
  }
  if (msg.id !== undefined) send({ jsonrpc: '2.0', id: msg.id, result: {} });
});
`,
  );
  return scriptPath;
}

function runnerAnswering(): RunnerReplyHub {
  const hub: RunnerReplyHub = {
    connectionId: () => 'conn-1',
    onDisconnect: () => () => {},
    sendToMachine: (machineId: string, event: MachineStreamEvent) => {
      const requestId = (event as { requestId: string }).requestId;
      setImmediate(() =>
        acceptRunnerReply(hub, machineId, 'model-check', requestId, {
          connectionId: 'conn-1',
          result: { status: 'ok', latencyMs: 12 },
        }),
      );
      return true;
    },
  };
  return hub;
}

function localModeDoubao(threadId: string) {
  const s = bootServer({ claimHoldMs: 100 });
  disposables.push(() => s.dispose());
  insertMachine(s, { name: hostname(), kind: 'local', capabilities: signedInHost() });
  seedRoute(s, 'coordinator', { provider: 'acp:doubao', modelId: MODEL });
  const createdAt = nowMs();
  const chiefId = `chief-${s.user.id}-${s.team.id}`;
  s.db
    .insert(chief)
    .values({
      id: chiefId,
      userId: s.user.id,
      teamId: s.team.id,
      watches: [],
      wakes: [],
      createdAt,
    })
    .onConflictDoNothing()
    .run();
  s.db
    .insert(chiefThread)
    .values({
      id: threadId,
      chiefId,
      userId: s.user.id,
      teamId: s.team.id,
      projectId: null,
      title: 'Doubao thread',
      createdAt,
      updatedAt: createdAt,
      sessionRuntime: 'pi',
      sessionId: '',
      sessionOpenedAt: createdAt,
      toolDefHashes: {},
      toolResultHashes: {},
    })
    .run();
  const dir = makeTestTempDir('coord-model-test-readiness-');
  disposables.push(() => rmSync(dir, { recursive: true, force: true }));
  const acpHome = join(dir, 'acp-home');
  mkdirSync(acpHome, { recursive: true });
  writeFileSync(
    join(acpHome, 'acp.json'),
    JSON.stringify({
      agents: [
        {
          id: DOUBAO_ACP_AGENT_ID,
          name: '豆包 (Doubao)',
          command: process.execPath,
          args: [writeDoubaoAgent(dir)],
        },
      ],
    }),
  );
  const coordinator = startCoordinator({
    machine: {
      db: s.db,
      box: s.secretBox,
      hub: s.hub,
      user: s.user,
      machineHub: s.machineHub,
      reposDir: s.reposDir,
      attachmentsDir: s.attachmentsDir,
      skillsDir: s.skillsDir,
      dataDir: dir,
    },
    storageDir: join(dir, 'streams'),
    logger: pino({ level: 'silent' }),
    oarRegistry: createCoordinatorRuntimeRegistry({
      overrides: { acp: createAcpOarRuntime(createHomeAcpRuntime(acpHome, { autoDetect: false })) },
    }),
    tickMs: 60_000,
  });
  disposables.push(() => coordinator.close());
  setCoordinatorWake(coordinator.wake);
  const testModel = () =>
    testSubscriptionModel(
      { db: s.db, machineHub: runnerAnswering(), coordinator: coordinator.supervisor },
      s.team.id,
      'doubao',
      MODEL,
    );
  const sendTurn = async (content = '测试') => {
    sendChiefMessage({ db: s.db, hub: s.hub, user: s.user }, s.team.id, {
      threadId,
      content,
    });
    await coordinator.idle();
  };
  const replies = () =>
    s.db
      .select()
      .from(chiefMessage)
      .where(and(eq(chiefMessage.threadId, threadId), eq(chiefMessage.role, 'assistant')))
      .all()
      .map((row) => JSON.stringify(row.content));
  const turnErrors = () =>
    s.db
      .select()
      .from(chiefMessage)
      .where(and(eq(chiefMessage.threadId, threadId), like(chiefMessage.id, 'chief-err-%')))
      .all()
      .map((row) => String((JSON.parse(String(row.content)) as { message?: unknown }).message));
  const listedTools = () =>
    existsSync(join(dir, 'listed-tools.jsonl'))
      ? readFileSync(join(dir, 'listed-tools.jsonl'), 'utf8')
          .trim()
          .split('\n')
          .map((line) => JSON.parse(line) as string[])
      : [];
  const mcpExits = () => writeFileSync(join(dir, 'mcp-exits'), '');
  return { testModel, sendTurn, replies, turnErrors, listedTools, mcpExits };
}

describe('测试模型 on the Coordinator model in local mode', () => {
  test('fails with the same MCP startup cause as a real turn when the coordinator tools cannot load', async () => {
    const doubao = localModeDoubao('thread-readiness-broken');
    doubao.mcpExits();

    const result = await doubao.testModel();
    await doubao.sendTurn();

    const [turnError] = doubao.turnErrors();
    expect(turnErrorKind(String(turnError))).toBe('mcp-startup');
    expect(result).toMatchObject({ status: 'failed', failure: 'tools' });
    expect(turnErrorKind(String(result.detail))).toBe('mcp-startup');
    expect(turnError).toContain('STDIO_PROCESS_EXITED');
    expect(result.detail).toContain('STDIO_PROCESS_EXITED');
  }, 60_000);

  test('passes only after the Coordinator tools are listed in that harness, and the turn then answers', async () => {
    const doubao = localModeDoubao('thread-readiness-ok');

    const result = await doubao.testModel();

    expect(result.status).toBe('ok');
    expect(doubao.listedTools()).toContainEqual(
      expect.arrayContaining([...COORDINATOR_CORE_TOOL_NAMES]),
    );
    await doubao.sendTurn();
    expect(doubao.turnErrors()).toEqual([]);
  }, 60_000);
});

describe('a Doubao Coordinator turn over ACP', () => {
  test('loads the Cairn MCP tools under a client that lists every catalog the server declares, and calls one', async () => {
    const doubao = localModeDoubao('thread-doubao-tools');

    await doubao.sendTurn('列出任务');

    expect(doubao.turnErrors()).toEqual([]);
    expect(doubao.listedTools()).toContainEqual(
      expect.arrayContaining([...COORDINATOR_CORE_TOOL_NAMES]),
    );
    expect(doubao.replies().join('\n')).toMatch(/list_tasks 返回：[^"]{2,}/);
  }, 60_000);
});
