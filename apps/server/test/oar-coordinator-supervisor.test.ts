import { spawn } from 'node:child_process';
import { mkdirSync, readdirSync, readFileSync, statSync } from 'node:fs';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { join } from 'node:path';
import type {
  AvailableInstallation,
  ControlOutcome,
  DeliverOptions,
  DeliverResult,
  RawEvent,
  Runtime,
  Session,
  SessionOptions,
  TurnOutcome,
} from '@cairn/oar-runtime';
import { chiefAutomationThreadId, RUNNER_PROTOCOL_VERSION } from '@cairn/shared';
import { otlpStepSpanIdOfBuild, otlpTraceIdOfStep } from '@cairn/shared/otel';
import { eq } from 'drizzle-orm';
import { afterEach, describe, expect, test } from 'vitest';
import { getModelLiveness } from '../src/accounts/providers/model-liveness.js';
import { ProviderCredentialStateMachine } from '../src/accounts/providers/provider-state-machine.js';
import {
  chief,
  chiefMessage,
  chiefThread,
  coordinatorInput,
  machine as machineTable,
  notification,
  project,
  provider as providerTable,
  schedule as scheduleTable,
  session as sessionTable,
  todo as todoTable,
} from '../src/db/schema.js';
import { newRecordId, nowMs } from '../src/lib/ids.js';
import { sweepOfflineRunners } from '../src/machines/runner-offline.js';
import { createOarStreamRoutes, oarWorkerDispatchOf } from '../src/routes/oar-streams.js';
import { updateAgentToolGroups } from '../src/services/coordinator/agent-settings-control-plane.js';
import { consumeCoordinatorInput } from '../src/services/coordinator/coordinator-inputs.js';
import { setCoordinatorSignal } from '../src/services/coordinator/coordinator-signal.js';
import { startCoordinator } from '../src/services/coordinator/index.js';
import {
  buildCoordinatorMcpTools,
  COORDINATOR_CORE_TOOL_NAMES,
  mountCoordinatorMcpServers,
  resolveCairnOarMcpBridgeScript,
} from '../src/services/coordinator/oar-coordinator-mcp.js';
import {
  createCoordinatorLifecycleStore,
  createCoordinatorRuntimeRegistry,
  openCoordinatorOarSession,
} from '../src/services/coordinator/oar-coordinator-runtime.js';
import { OarCoordinatorSupervisor } from '../src/services/coordinator/oar-coordinator-supervisor.js';
import {
  enqueueChiefStep,
  extractText,
  promoteSilentResultReply,
  scheduleChiefThreadTurn,
  sendChiefMessage,
  sendChiefMessageFromComposer,
} from '../src/services/coordinator/service.js';
import {
  FAILURE_WAKE_FALLBACK_NOTICE,
  readTurnOutcomeKind,
} from '../src/services/coordinator/turn-outcome.js';
import { OarStreamStore } from '../src/services/oar/oar-stream-store.js';
import { disposeWarmWorkersWithoutRunner } from '../src/services/oar/oar-worker-dispatch.js';
import { latestAutomationRun } from '../src/state/schedules/automation-pipeline.js';
import { createScheduler } from '../src/state/schedules/scheduler.js';
import { createSchedule } from '../src/state/schedules/schedules.js';
import { shutdownRuntimeOtel } from '../src/system/runtime-otel.js';
import { insertConnector } from './fake-mcp-connector.js';
import { bootServer, insertMachine, machineToken, seedRoute, type TestServer } from './helpers.js';

const OWNER_TOKEN = 'owner-token-oar-coordinator-supervisor';
const disposables: Array<() => Promise<void> | void> = [];

afterEach(async () => {
  for (const dispose of disposables.splice(0)) {
    await dispose();
  }
});

interface FakeRuntimeOptions {
  readonly nativeSessionId?: string;
  readonly onPrompt?: (
    input: string,
    emit: (event: RawEvent) => void,
    controls: { sessionId: string; seq: () => number },
  ) => Promise<ControlOutcome> | ControlOutcome;
  readonly onDeliver?: (
    input: string,
    options: DeliverOptions | undefined,
    emit: (event: RawEvent) => void,
    controls: { sessionId: string; seq: () => number },
  ) => Promise<DeliverResult> | DeliverResult;
  readonly onOpen?: (options: SessionOptions) => void;
  readonly onDispose?: () => Promise<void> | void;
  /** Replays one native frame to each new subscriber, as Pi replays its session history on open. */
  readonly replayOnSubscribe?: boolean;
}

const FAKE_INSTALLATION: AvailableInstallation = {
  kind: 'available',
  via: 'executable',
  command: 'fake',
  version: '1.0.0-fake',
};

function acceptedOutcome(sessionId = 'fake-native-coord-1', seq = 0): ControlOutcome {
  return {
    kind: 'accepted',
    seq,
    requestId: `fake-req-${seq}`,
    request: {
      kind: 'request',
      id: `fake-req-${seq}`,
      seq,
      receivedAt: Date.now(),
      sessionId,
      agentPath: [],
      direction: 'toRuntime',
      body: { kind: 'native', type: 'control', native: {} },
    },
    response: {
      kind: 'response',
      requestId: `fake-req-${seq}`,
      seq,
      receivedAt: Date.now(),
      sessionId,
      agentPath: [],
      body: { kind: 'answered', native: {} },
    },
  };
}

function createFakeSession(
  id: string,
  overrides: Pick<Session, 'rawEvents' | 'prompt' | 'deliver' | 'dispose'> & Partial<Session>,
): Session {
  const queryNull = () => ({ value: null, freshness: 'live' as const, seq: 0 });
  return {
    id,
    placement: null,
    capabilities: {
      queue: { durable: false },
      attribution: 'none',
      images: false,
    },
    events: () => () => {},
    async queue() {
      return acceptedOutcome(id);
    },
    async abort() {
      return acceptedOutcome(id);
    },
    async steerOrQueue() {
      return { landed: 'queued' as const, result: acceptedOutcome(id) };
    },
    model: queryNull,
    effort: queryNull,
    serviceTier: queryNull,
    usage: () => ({
      value: {
        total: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 0 },
        byAgent: [],
        unattributed: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 0 },
      },
      freshness: 'live' as const,
      seq: 0,
    }),
    contextUsage: queryNull,
    status: () => ({ value: { kind: 'idle' as const }, freshness: 'live' as const, seq: 0 }),
    records: () => [],
    graph: () => ({ nodes: [], edges: [] }),
    ...overrides,
  };
}

function createFakeRuntimeBase(
  session: Runtime['session'],
  installation: Runtime['installation'] = async () => FAKE_INSTALLATION,
): Runtime {
  const base = createCoordinatorRuntimeRegistry().get('pi');
  return { ...base, installation, session };
}

function createFakeOarRuntime(opts: FakeRuntimeOptions = {}): {
  runtime: Runtime;
  openedOptions: SessionOptions[];
  disposedCount: () => number;
  reopenedIds: string[];
} {
  const openedOptions: SessionOptions[] = [];
  const reopenedIds: string[] = [];
  let disposed = 0;

  const runtime = createFakeRuntimeBase(
    async (_installation: AvailableInstallation, options: SessionOptions) => {
      openedOptions.push(options);
      opts.onOpen?.(options);
      const resumeId = options.resume;
      if (resumeId !== undefined) reopenedIds.push(resumeId);
      const sessionId = resumeId ?? opts.nativeSessionId ?? 'fake-native-coord-1';
      let nextSeq = 0;
      const observers = new Set<(record: RawEvent) => void>();
      const emit = (record: RawEvent) => {
        for (const observer of observers) observer(record);
      };
      const seq = () => nextSeq++;

      return createFakeSession(sessionId, {
        rawEvents(observer: (record: RawEvent) => void, _cursor?: unknown) {
          observers.add(observer);
          if (opts.replayOnSubscribe) {
            observer({
              kind: 'frame',
              seq: seq(),
              receivedAt: Date.now(),
              sessionId,
              agentPath: [],
              body: {
                type: 'response',
                events: [],
                native: { command: 'get_session', success: true },
              },
            });
          }
          return () => {
            observers.delete(observer);
          };
        },
        async prompt(input: string): Promise<ControlOutcome> {
          if (opts.onPrompt) {
            return opts.onPrompt(input, emit, { sessionId, seq });
          }
          emit({
            kind: 'frame',
            seq: seq(),
            receivedAt: Date.now(),
            sessionId,
            agentPath: [],
            body: {
              native: {},
              type: 'assistant',
              events: [
                { kind: 'text_delta', text: `ack:${input}` },
                { kind: 'turn_ended', outcome: { kind: 'completed' } },
              ],
            },
          });
          return acceptedOutcome();
        },
        async deliver(input: string, deliverOptions?: DeliverOptions): Promise<DeliverResult> {
          // The real runtime rejects any inputId that is not a UUID; record ids are not UUIDs.
          if (
            deliverOptions?.inputId !== undefined &&
            !/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(
              deliverOptions.inputId,
            )
          )
            throw new Error('inputId must be a UUID');
          if (opts.onDeliver) {
            return opts.onDeliver(input, deliverOptions, emit, { sessionId, seq });
          }
          emit({
            kind: 'frame',
            seq: seq(),
            receivedAt: Date.now(),
            sessionId,
            agentPath: [],
            body: {
              native: {},
              type: 'user',
              events: [{ kind: 'user_message', input, evidence: 'acknowledged' }],
            },
          });
          return { landed: 'steered' } as DeliverResult;
        },
        async dispose() {
          await opts.onDispose?.();
          disposed += 1;
        },
      });
    },
  );

  return {
    runtime,
    openedOptions,
    disposedCount: () => disposed,
    reopenedIds,
  };
}

async function postRunnerStatus(
  s: TestServer,
  token: string,
  sessionId: string,
  status: string,
): Promise<Response> {
  return s.app.request(`/api/machine/oar/sessions/${sessionId}/status`, {
    method: 'POST',
    headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' },
    body: JSON.stringify({ sessionId, runEpoch: 1, status }),
  });
}

function seedChiefThread(s: TestServer, threadId = 'chief-thread-1'): string {
  const now = nowMs();
  const chiefId = 'chief-1';
  s.db
    .insert(chief)
    .values({
      id: chiefId,
      userId: s.user.id,
      teamId: s.team.id,
      watches: [],
      wakes: [],
      createdAt: now,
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
      title: 'Coordinator',
      createdAt: now,
      updatedAt: now,
      sessionRuntime: 'pi',
      sessionId: `sess-${threadId}`,
      sessionOpenedAt: now,
    })
    .run();
  return threadId;
}

class StdioMcpClient {
  private nextId = 1;
  private buffer = '';
  private readonly pending = new Map<
    number,
    { resolve: (value: unknown) => void; reject: (error: Error) => void }
  >();
  private readonly proc;

  constructor(command: string, args: readonly string[]) {
    this.proc = spawn(command, [...args], { stdio: ['pipe', 'pipe', 'pipe'] });
    this.proc.stdout.setEncoding('utf8');
    this.proc.stdout.on('data', (chunk: string) => {
      this.buffer += chunk;
      for (;;) {
        const nl = this.buffer.indexOf('\n');
        if (nl < 0) break;
        const line = this.buffer.slice(0, nl).trim();
        this.buffer = this.buffer.slice(nl + 1);
        if (line === '') continue;
        const parsed = JSON.parse(line) as {
          id?: number;
          result?: unknown;
          error?: { message: string };
        };
        if (typeof parsed.id === 'number') {
          const waiter = this.pending.get(parsed.id);
          if (waiter) {
            this.pending.delete(parsed.id);
            if (parsed.error) waiter.reject(new Error(parsed.error.message));
            else waiter.resolve(parsed.result);
          }
        }
      }
    });
  }

  request(method: string, params?: Record<string, unknown>): Promise<unknown> {
    const id = this.nextId++;
    return new Promise((resolve, reject) => {
      this.pending.set(id, { resolve, reject });
      this.proc.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', id, method, params })}\n`);
    });
  }

  async close(): Promise<void> {
    this.proc.stdin.end();
    await new Promise<void>((resolve) => {
      this.proc.once('exit', () => resolve());
      setTimeout(() => {
        this.proc.kill('SIGTERM');
        resolve();
      }, 500);
    });
  }
}

describe('OAR Coordinator Supervisor', () => {
  test('opens local coordinator session, injects appendSystemPrompt, persists stream records (kind=coordinator, machineId=null)', async () => {
    const s = bootServer({ authToken: OWNER_TOKEN });
    disposables.push(() => s.dispose());
    const streamsDir = join(s.dataDir, 'streams');
    const store = new OarStreamStore({ db: s.db, streamsDir });
    const fake = createFakeOarRuntime();
    const registry = createCoordinatorRuntimeRegistry({ overrides: { pi: fake.runtime } });
    const threadId = seedChiefThread(s);

    const supervisor = new OarCoordinatorSupervisor({
      box: s.secretBox,
      db: s.db,
      store,
      streamsDir,
      attachmentsDir: s.attachmentsDir,
      machineHub: s.machineHub,
      registry,
      loadAppendSystemPrompt: () => 'Team memory: always verify migrations.',
    });
    disposables.push(() => supervisor.disposeAll());

    const result = await supervisor.runTurn({
      teamId: s.team.id,
      threadId,
      kind: 'user',
      prompt: 'Check status',
    });

    expect(result.status).toBe('completed');
    expect(result.assistantText).toBe('ack:Check status');
    expect(fake.openedOptions[0]?.appendSystemPrompt).toBe(
      'Team memory: always verify migrations.',
    );

    const row = s.db.select().from(sessionTable).where(eq(sessionTable.id, result.sessionId)).get();
    expect(row?.kind).toBe('coordinator');
    expect(row?.machineId).toBeNull();
    expect(row?.status).toBe('active');
    expect(row?.parentChiefThreadId).toBe(threadId);

    const records = store.readAll(result.sessionId);
    expect(records.length).toBeGreaterThanOrEqual(2);
    expect(records.some((r) => r.kind === 'assistant')).toBe(true);
    expect(records.some((r) => r.kind === 'lifecycle')).toBe(true);

    // Worker completion, ask_user follow-up, and automation wake turns all flow cleanly
    const wakeResult = await supervisor.runTurn({
      teamId: s.team.id,
      threadId,
      kind: 'worker_completion',
      prompt: 'Worker finished build',
    });
    expect(wakeResult.assistantText).toContain('[worker_completion]');
    expect(wakeResult.assistantText).toContain('no_action_needed');
  });

  test('mounts all 8 Coordinator MCP tools over 0600 Unix socket and invokes them end-to-end via cairn-oar-mcp-bridge', async () => {
    const s = bootServer({ authToken: OWNER_TOKEN });
    disposables.push(() => s.dispose());
    const streamsDir = join(s.homeDir, 'streams');
    const store = new OarStreamStore({ db: s.db, streamsDir });

    const machineId = insertMachine(s, {
      name: 'runner-coord-mcp-1',
      capabilities: {
        mcpServers: [],
        skills: [],
        runnerProtocolVersion: RUNNER_PROTOCOL_VERSION,
        machineTools: [
          {
            name: 'browser_navigate',
            description: 'Open a URL.',
            inputSchema: {
              type: 'object',
              properties: { url: { type: 'string' } },
              required: ['url'],
            },
            ready: true,
          },
        ],
      },
    });
    const sentEvents: Array<{ machineId: string; event: Record<string, unknown> }> = [];
    const machineHub = {
      isConnected: (id: string) => id === machineId,
      sendToMachine: (id: string, event: unknown) => {
        sentEvents.push({ machineId: id, event: event as Record<string, unknown> });
        return id === machineId;
      },
      connectionId: (id: string) => (id === machineId ? 'conn-coord-mcp' : undefined),
      onDisconnect: () => () => {},
    };

    const appendRunnerRecords = async (
      records: Array<{
        oarSeq: number;
        at: number;
        kind: string;
        payload: Record<string, unknown>;
      }>,
    ) => {
      const response = await s.app.request(`/api/machine/oar/sessions/${workerSessionId}/append`, {
        method: 'POST',
        headers: {
          authorization: `Bearer ${machineToken(s, machineId)}`,
          'content-type': 'application/json',
        },
        body: JSON.stringify({ sessionId: workerSessionId, runEpoch: 1, records }),
      });
      expect(response.status).toBe(200);
    };

    const projectId = 'proj-coord-1';
    s.db
      .insert(project)
      .values({
        id: projectId,
        teamId: s.team.id,
        name: 'Core',
        repoKind: 'github',
        githubRepo: 'a/core',
        instructions: 'Follow strict TypeScript rules.',
      })
      .run();

    const coordSession = await store.createSession({
      teamId: s.team.id,
      kind: 'coordinator',
      runtime: 'pi',
    });

    const threadId = seedChiefThread(s, 'thread-mcp-1');
    const memoryCalls: unknown[] = [];
    const automationCalls: unknown[] = [];
    const mount = await mountCoordinatorMcpServers({
      secretBox: s.secretBox,
      db: s.db,
      store,
      machineHub,
      teamId: s.team.id,
      sessionId: coordSession.id,
      threadId,
      projectId,
      attachmentsDir: s.attachmentsDir,
      socketDirectory: join(s.dataDir, 'ht'),
      memorySearch: (input) => {
        memoryCalls.push({ op: 'search', input });
        return { items: [{ path: 'MEMORY.md', snippet: 'OAR vNext' }] };
      },
      memoryWrite: (input) => {
        memoryCalls.push({ op: 'write', input });
        return { ok: true, version: 2 };
      },
      automations: (input) => {
        automationCalls.push(input);
        return { ok: true, action: input.action, items: [] };
      },
    });
    disposables.push(() => mount.close());

    // Verify 0600 permissions on the HostTools Unix socket
    const mode = statSync(mount.bridge.socketPath).mode & 0o777;
    expect(mode).toBe(0o600);

    const client = new StdioMcpClient(process.execPath, [
      resolveCairnOarMcpBridgeScript(),
      'mcp-bridge',
      '--socket',
      mount.bridge.socketPath,
    ]);
    disposables.push(() => client.close());

    const initResult = (await client.request('initialize', {
      protocolVersion: '2025-06-18',
      capabilities: {},
      clientInfo: { name: 'test', version: '1.0.0' },
    })) as { protocolVersion: string };
    expect(initResult.protocolVersion).toBe('2025-06-18');

    const listed = (await client.request('tools/list')) as { tools: Array<{ name: string }> };
    const names = listed.tools.map((t) => t.name);
    for (const name of COORDINATOR_CORE_TOOL_NAMES) expect(names).toContain(name);
    expect(names).not.toContain('mcp_search_tools');
    expect(names).not.toContain('machine_browser_navigate');
    expect(names).not.toContain('attach_file');
    expect(names).not.toContain('create_skill');
    expect(names).not.toContain('cua_driver');
    expect(names).not.toContain('agent_browser');
    const mountedNames = mount.tools.map((t) => t.name);
    for (const coreName of COORDINATOR_CORE_TOOL_NAMES) {
      expect(mountedNames).toContain(coreName);
    }
    expect(mountedNames).not.toContain('machine_browser_navigate');
    expect(mountedNames).not.toContain('attach_file');
    expect(mountedNames).not.toContain('create_skill');

    const callTool = async (name: string, args: Record<string, unknown>) => {
      const res = (await client.request('tools/call', { name, arguments: args })) as {
        isError?: boolean;
        content: Array<{ text: string }>;
      };
      if (res.isError) {
        throw new Error(`MCP tool ${name} failed: ${res.content[0]?.text ?? ''}`);
      }
      const text = res.content[0]?.text ?? '{}';
      try {
        return JSON.parse(text) as Record<string, unknown>;
      } catch {
        return { text };
      }
    };

    // 1. dispatch_task
    const dispatched = await callTool('dispatch_task', {
      title: 'Fix test suite',
      prompt: 'Fix tests',
      clientMessageId: 'disp-1',
    });
    const workerSessionId = dispatched.workerSessionId as string;
    expect(workerSessionId).toBeTruthy();
    expect(dispatched.asyncDispatch).toBe(true);
    expect(dispatched.todoId).toBeTruthy();
    expect(dispatched.title).toBe('Fix test suite');
    expect(sentEvents.at(-1)?.event.type).toBe('oar.worker');
    expect(sentEvents.at(-1)?.event.appendSystemPrompt).toContain(
      'Follow strict TypeScript rules.',
    );

    // 2. steer_task (live steer while opening/active)
    const liveSteer = await callTool('steer_task', {
      sessionId: workerSessionId,
      text: 'Also run biome',
      clientMessageId: 'live-steer-1',
    });
    expect(liveSteer.mode).toBe('live_steer');
    expect(sentEvents.at(-1)?.event.type).toBe('oar.worker.input');

    // 4. inspect_task
    await appendRunnerRecords([
      { oarSeq: 0, at: nowMs(), kind: 'assistant', payload: { text: 'working' } },
    ]);
    const inspected = await callTool('inspect_task', { sessionId: workerSessionId, limit: 10 });
    expect((inspected.records as unknown[]).length).toBe(1);

    await appendRunnerRecords([
      {
        oarSeq: 1,
        at: nowMs(),
        kind: 'user',
        payload: { text: 'Also run biome', clientMessageId: 'live-steer-1' },
      },
      {
        oarSeq: 2,
        at: nowMs(),
        kind: 'lifecycle',
        payload: {
          event: 'input_delivery',
          clientMessageId: 'live-steer-1',
          outcome: 'landed',
        },
      },
    ]);

    // 3. stop_task
    const stopped = await callTool('stop_task', {
      sessionId: workerSessionId,
      reason: 'Cancel test',
    });
    expect(stopped.ok).toBe(true);
    expect(stopped.status).toBe('stopping');
    expect(sentEvents.at(-1)?.event.type).toBe('oar.worker.abort');
    expect(
      s.db.select().from(sessionTable).where(eq(sessionTable.id, workerSessionId)).get()?.status,
    ).toBe('stopping');

    const runnerAck = await postRunnerStatus(
      s,
      machineToken(s, machineId),
      workerSessionId,
      'disposed',
    );
    expect(runnerAck.status).toBe(200);
    expect(
      s.db.select().from(sessionTable).where(eq(sessionTable.id, workerSessionId)).get()?.status,
    ).toBe('disposed');

    // 2b. steer_task follow-up resume on finished/disposed worker
    const followup = await callTool('steer_task', {
      sessionId: workerSessionId,
      text: 'Resume with new instructions',
    });
    expect(followup.mode).toBe('followup_resume');
    expect(followup.runEpoch).toBe(2);

    // 5. memory_search & 6. memory_write
    const memSearch = await callTool('memory_search', { query: 'OAR' });
    expect((memSearch.items as unknown[]).length).toBe(1);
    const memWrite = await callTool('memory_write', {
      action: 'write',
      path: 'MEMORY.md',
      content: '# Memory',
    });
    expect(memWrite.ok).toBe(true);
    expect(memoryCalls.length).toBe(2);

    // 7. automations
    const autoRes = await callTool('automations', { action: 'list' });
    expect(autoRes.ok).toBe(true);
    expect(automationCalls.length).toBe(1);
    await expect(
      callTool('attach_file', {
        fileName: 'architecture.md',
        contentBase64: Buffer.from('# Architecture v1').toString('base64'),
      }),
    ).rejects.toThrow(/unknown tool: attach_file/);
  });

  test('a follow-up to a warm_idle worker relays oar.worker.input in the same epoch', async () => {
    const s = bootServer({ authToken: OWNER_TOKEN });
    disposables.push(() => s.dispose());
    const streamsDir = join(s.dataDir, 'streams');
    const store = new OarStreamStore({ db: s.db, streamsDir });
    const machineId = insertMachine(s, { name: 'runner-warm-idle-followup' });
    const sentEvents: Array<{ machineId: string; event: Record<string, unknown> }> = [];
    const machineHub = {
      connectionId: () => undefined,
      onDisconnect: () => () => {},
      isConnected: (id: string) => id === machineId,
      sendToMachine: (id: string, event: unknown) => {
        sentEvents.push({ machineId: id, event: event as Record<string, unknown> });
        return id === machineId;
      },
    };

    const worker = await store.createSession({
      teamId: s.team.id,
      kind: 'worker',
      runtime: 'pi',
      machineId,
    });
    s.db
      .update(sessionTable)
      .set({ status: 'warm_idle', runEpoch: 1, runtimeSessionId: 'warm-native-1' })
      .where(eq(sessionTable.id, worker.id))
      .run();

    const coordSession = await store.createSession({
      teamId: s.team.id,
      kind: 'coordinator',
      runtime: 'pi',
    });
    const tools = buildCoordinatorMcpTools({
      secretBox: s.secretBox,
      db: s.db,
      store,
      machineHub,
      teamId: s.team.id,
      sessionId: coordSession.id,
      attachmentsDir: s.attachmentsDir,
    });
    const steerTask = tools.find((tool) => tool.name === 'steer_task');
    if (steerTask === undefined) throw new Error('steer_task is not mounted');

    const result = await steerTask.invoke({
      sessionId: worker.id,
      text: 'Continue in the warm session',
    });

    expect(result).toMatchObject({ ok: true, mode: 'live_steer', sessionId: worker.id });
    expect(sentEvents).toHaveLength(1);
    expect(sentEvents[0]).toMatchObject({
      machineId,
      event: {
        type: 'oar.worker.input',
        sessionId: worker.id,
        runEpoch: 1,
        text: 'Continue in the warm session',
      },
    });
    expect(sentEvents.some(({ event }) => event.type === 'oar.worker')).toBe(false);
    expect(
      s.db.select().from(sessionTable).where(eq(sessionTable.id, worker.id)).get(),
    ).toMatchObject({ status: 'active', runEpoch: 1 });
  });

  test('a warm_idle worker whose runner went away is disposed, and the follow-up resumes at the next epoch', async () => {
    const s = bootServer({ authToken: OWNER_TOKEN });
    disposables.push(() => s.dispose());
    const store = new OarStreamStore({ db: s.db, streamsDir: join(s.dataDir, 'streams') });
    const machineId = insertMachine(s, { name: 'runner-warm-idle-restart' });
    let connected = true;
    const sentEvents: Array<Record<string, unknown>> = [];
    const machineHub = {
      connectionId: () => undefined,
      onDisconnect: () => () => {},
      isConnected: (id: string) => connected && id === machineId,
      sendToMachine: (_id: string, event: unknown) => {
        sentEvents.push(event as Record<string, unknown>);
        return true;
      },
    };
    const worker = await store.createSession({
      teamId: s.team.id,
      kind: 'worker',
      runtime: 'pi',
      machineId,
    });
    s.db
      .update(sessionTable)
      .set({ status: 'warm_idle', runEpoch: 1, runtimeSessionId: 'warm-native-2' })
      .where(eq(sessionTable.id, worker.id))
      .run();
    const statusOf = () =>
      s.db.select().from(sessionTable).where(eq(sessionTable.id, worker.id)).get()?.status;

    // The runner is still connected: the warm session stays warm.
    disposeWarmWorkersWithoutRunner({ db: s.db, machineHub }, { machineId });
    expect(statusOf()).toBe('warm_idle');

    // The runner restarts: its in-memory session and input queue are gone.
    connected = false;
    disposeWarmWorkersWithoutRunner({ db: s.db, machineHub }, { machineId });
    expect(statusOf()).toBe('disposed');

    // Back online, the follow-up must reopen at the next epoch instead of landing on a dead queue.
    connected = true;
    const coordSession = await store.createSession({
      teamId: s.team.id,
      kind: 'coordinator',
      runtime: 'pi',
    });
    const tools = buildCoordinatorMcpTools({
      secretBox: s.secretBox,
      db: s.db,
      store,
      machineHub,
      teamId: s.team.id,
      sessionId: coordSession.id,
      attachmentsDir: s.attachmentsDir,
    });
    const steerTask = tools.find((tool) => tool.name === 'steer_task');
    if (steerTask === undefined) throw new Error('steer_task is not mounted');
    await steerTask.invoke({ sessionId: worker.id, text: 'Pick the work back up' });
    expect(sentEvents.map((event) => event.type)).toEqual(['oar.worker']);
    expect(sentEvents[0]).toMatchObject({ sessionId: worker.id, runEpoch: 2 });
  });

  test('the offline sweep disposes a warm_idle worker instead of leaving it for a dead queue', async () => {
    const s = bootServer({ authToken: OWNER_TOKEN });
    disposables.push(() => s.dispose());
    const machineId = insertMachine(s, { name: 'runner-warm-idle-offline' });
    s.db
      .update(machineTable)
      .set({ online: false, lastSeenAt: 1_000 })
      .where(eq(machineTable.id, machineId))
      .run();
    const warm = await new OarStreamStore({
      db: s.db,
      streamsDir: join(s.dataDir, 'streams'),
    }).createSession({ teamId: s.team.id, kind: 'worker', runtime: 'pi', machineId });
    s.db
      .update(sessionTable)
      .set({ status: 'warm_idle' })
      .where(eq(sessionTable.id, warm.id))
      .run();
    sweepOfflineRunners(s.svc, 1_000 + 2 * 60_000 + 1);
    expect(s.db.select().from(sessionTable).where(eq(sessionTable.id, warm.id)).get()?.status).toBe(
      'disposed',
    );
  });

  test('a server restart disposes a warm_idle worker whose runner has not reconnected yet', async () => {
    const s = bootServer({ authToken: OWNER_TOKEN });
    disposables.push(() => s.dispose());
    const machineId = insertMachine(s, { name: 'runner-warm-idle-server-restart' });
    const warm = await new OarStreamStore({
      db: s.db,
      streamsDir: join(s.dataDir, 'streams'),
    }).createSession({ teamId: s.team.id, kind: 'worker', runtime: 'pi', machineId });
    s.db
      .update(sessionTable)
      .set({ status: 'warm_idle' })
      .where(eq(sessionTable.id, warm.id))
      .run();
    // The restarted server wires its stream routes while no runner is connected yet.
    createOarStreamRoutes(s.ctx);
    expect(s.db.select().from(sessionTable).where(eq(sessionTable.id, warm.id)).get()?.status).toBe(
      'disposed',
    );
  });

  test('dispose -> resume across epochs keeps monotonic globalSeq with 0 duplicate or lost frames', async () => {
    const s = bootServer({ authToken: OWNER_TOKEN });
    disposables.push(() => s.dispose());
    const streamsDir = join(s.dataDir, 'streams');
    const store = new OarStreamStore({ db: s.db, streamsDir });
    const lifecycleStore = createCoordinatorLifecycleStore({ db: s.db, streamsDir });
    const fake = createFakeOarRuntime({ nativeSessionId: 'native-epoch-1' });
    const registry = createCoordinatorRuntimeRegistry({ overrides: { pi: fake.runtime } });

    const created = await store.createSession({
      teamId: s.team.id,
      kind: 'coordinator',
      runtime: 'pi',
    });

    // Epoch 1
    const epoch1 = await openCoordinatorOarSession({
      sessionId: created.id,
      runtime: 'pi',
      registry,
      store,
      lifecycleStore,
      cwd: s.dataDir,
    });
    await epoch1.prompt('Turn 1');
    await epoch1.dispose();

    const persisted = lifecycleStore.load(created.id);
    expect(persisted?.nativeSessionId).toBe('native-epoch-1');
    expect(persisted?.runEpoch).toBe(1);
    expect(persisted?.phase).toBe('disposed');

    const recordsAfterEpoch1 = store.readAll(created.id);
    const maxSeqEpoch1 = recordsAfterEpoch1.at(-1)?.globalSeq ?? 0;
    expect(maxSeqEpoch1).toBeGreaterThanOrEqual(2);

    // Epoch 2 (simulating server restart / idle resume)
    const epoch2 = await openCoordinatorOarSession({
      sessionId: created.id,
      runtime: 'pi',
      registry,
      store,
      lifecycleStore,
      cwd: s.dataDir,
    });
    expect(epoch2.runEpoch).toBe(2);
    expect(fake.reopenedIds).toContain('native-epoch-1');
    expect(fake.openedOptions[1]?.resume).toBe('native-epoch-1');
    expect('resumeSessionId' in (fake.openedOptions[1] ?? {})).toBe(false);
    await epoch2.prompt('Turn 2');
    await epoch2.dispose();

    const allRecords = store.readAll(created.id);
    const seqs = allRecords.map((r) => r.globalSeq);
    // Strict monotonic 1..N with 0 duplicates and 0 gaps
    expect(seqs).toEqual(Array.from({ length: allRecords.length }, (_, i) => i + 1));
    expect(allRecords.some((r) => r.runEpoch === 1)).toBe(true);
    expect(allRecords.some((r) => r.runEpoch === 2)).toBe(true);
  });

  test('a fresh native session opened after a dispose streams into a reopened row', async () => {
    const s = bootServer({ authToken: OWNER_TOKEN });
    disposables.push(() => s.dispose());
    const streamsDir = join(s.dataDir, 'streams');
    const store = new OarStreamStore({ db: s.db, streamsDir });
    const lifecycleStore = createCoordinatorLifecycleStore({ db: s.db, streamsDir });
    const fake = createFakeOarRuntime({
      nativeSessionId: 'native-before-handoff',
      replayOnSubscribe: true,
    });
    const registry = createCoordinatorRuntimeRegistry({ overrides: { pi: fake.runtime } });
    const created = await store.createSession({
      teamId: s.team.id,
      kind: 'coordinator',
      runtime: 'pi',
    });
    const open = (forceFreshNativeSession: boolean) =>
      openCoordinatorOarSession({
        sessionId: created.id,
        runtime: 'pi',
        registry,
        store,
        lifecycleStore,
        cwd: s.dataDir,
        ...(forceFreshNativeSession ? { forceFreshNativeSession: true } : {}),
      });

    const first = await open(false);
    await first.prompt('Turn 1');
    await first.dispose();
    expect(
      s.db.select().from(sessionTable).where(eq(sessionTable.id, created.id)).get()?.status,
    ).toBe('disposed');

    // The thinking-signature handoff disposes the old native session and opens a fresh one.
    const fresh = await open(true);
    await fresh.prompt('Turn 2 after handoff');
    const row = s.db.select().from(sessionTable).where(eq(sessionTable.id, created.id)).get();
    expect(row?.status).toBe('active');
    expect(row?.closedAt).toBeNull();
    expect(store.readAll(created.id).some((r) => r.runEpoch === fresh.runEpoch)).toBe(true);
    await fresh.dispose();
  });

  test('re-entry into an active epoch without dispose continues the pump watermark', async () => {
    const s = bootServer({ authToken: OWNER_TOKEN });
    disposables.push(() => s.dispose());
    const streamsDir = join(s.dataDir, 'streams');
    const store = new OarStreamStore({ db: s.db, streamsDir });
    const lifecycleStore = createCoordinatorLifecycleStore({ db: s.db, streamsDir });
    const fake = createFakeOarRuntime({ nativeSessionId: 'native-active-reentry' });
    const registry = createCoordinatorRuntimeRegistry({ overrides: { pi: fake.runtime } });

    const created = await store.createSession({
      teamId: s.team.id,
      kind: 'coordinator',
      runtime: 'pi',
    });
    const open = () =>
      openCoordinatorOarSession({
        sessionId: created.id,
        runtime: 'pi',
        registry,
        store,
        lifecycleStore,
        cwd: s.dataDir,
      });

    const first = await open();
    await first.prompt('Turn 1');
    await first.waitForIdle();
    const beforeReentry = store.readAll(created.id);
    expect(beforeReentry.length).toBeGreaterThan(0);

    const second = await open();
    await second.prompt('Turn 2');
    await second.waitForIdle();

    const allRecords = store.readAll(created.id);
    expect(allRecords.length).toBeGreaterThan(beforeReentry.length);
    expect(allRecords.map((record) => record.globalSeq)).toEqual(
      Array.from({ length: allRecords.length }, (_, index) => index + 1),
    );
    const reenteredRecords = allRecords.slice(beforeReentry.length);
    expect(
      reenteredRecords.some(
        (record) =>
          record.kind === 'assistant' &&
          (record.payload as { text?: unknown }).text === 'ack:Turn 2',
      ),
    ).toBe(true);
    expect(
      reenteredRecords.some(
        (record) =>
          record.kind === 'lifecycle' &&
          (record.payload as { event?: unknown; outcome?: unknown }).event === 'turn_ended' &&
          (record.payload as { event?: unknown; outcome?: unknown }).outcome === 'completed',
      ),
    ).toBe(true);
  });

  test('the routes-chief.ts stop control drives OarCoordinatorSupervisor', async () => {
    const s = bootServer({ authToken: OWNER_TOKEN });
    disposables.push(() => s.dispose());
    const streamsDir = join(s.dataDir, 'streams');
    const store = new OarStreamStore({ db: s.db, streamsDir });

    let releaseTurn!: () => void;
    const turnBarrier = new Promise<void>((resolve) => {
      releaseTurn = resolve;
    });
    const fake = createFakeOarRuntime({
      onPrompt: async (input, emit, { sessionId, seq }) => {
        if (input === 'long-turn') {
          await turnBarrier;
        }
        emit({
          kind: 'frame',
          seq: seq(),
          receivedAt: Date.now(),
          sessionId,
          agentPath: [],
          body: {
            native: {},
            type: 'assistant',
            events: [
              { kind: 'text_delta', text: `done:${input}` },
              { kind: 'turn_ended', outcome: { kind: 'completed' } },
            ],
          },
        });
        return acceptedOutcome();
      },
    });
    const registry = createCoordinatorRuntimeRegistry({ overrides: { pi: fake.runtime } });
    const supervisor = new OarCoordinatorSupervisor({
      box: s.secretBox,
      db: s.db,
      store,
      streamsDir,
      attachmentsDir: s.attachmentsDir,
      machineHub: s.machineHub,
      registry,
    });
    disposables.push(() => supervisor.disposeAll());
    s.ctx.oarCoordinatorSupervisor = supervisor;

    const threadId = seedChiefThread(s, 'chief-ctrl-1');
    const msgAnchorId = newRecordId();
    const now = nowMs();
    s.db
      .insert(chiefMessage)
      .values([
        {
          id: msgAnchorId,
          threadId,
          projectId: null,
          role: 'user',
          content: 'anchor',
          createdAt: now,
        },
      ])
      .run();

    // Start in-flight turn
    const inFlightPromise = supervisor.runTurn({
      teamId: s.team.id,
      threadId,
      kind: 'user',
      prompt: 'long-turn',
      messageId: msgAnchorId,
    });
    // Wait until turn is in flight
    while (!supervisor.hasActiveTurn(threadId)) {
      await new Promise((r) => setTimeout(r, 10));
    }

    // Stop via POST /stop route
    const stopRes = await s.app.request(`/api/teams/${s.team.id}/chief/threads/${threadId}/stop`, {
      method: 'POST',
      headers: { authorization: `Bearer ${OWNER_TOKEN}`, 'content-type': 'application/json' },
      body: JSON.stringify({}),
    });
    expect(stopRes.status).toBe(200);
    expect(await stopRes.json()).toEqual({ delegated: true });
    releaseTurn();
    expect((await inFlightPromise).status).toBe('aborted');
  });

  test('latches 4-state provider-state-machine to credential_terminal on Coordinator 403 TOS_VIOLATION', async () => {
    const s = bootServer({ authToken: OWNER_TOKEN });
    disposables.push(() => s.dispose());
    const streamsDir = join(s.dataDir, 'streams');
    const store = new OarStreamStore({ db: s.db, streamsDir });
    const stateMachine = new ProviderCredentialStateMachine(s.db);

    let mode: 'tos' | 'secondary' = 'tos';
    const fake = createFakeOarRuntime({
      onPrompt: async (_input, emit, { sessionId, seq }) => {
        emit({
          kind: 'frame',
          seq: seq(),
          receivedAt: Date.now(),
          sessionId,
          agentPath: [],
          body: {
            native: {},
            type: 'turn_ended',
            events: [
              {
                kind: 'turn_ended',
                outcome:
                  mode === 'tos'
                    ? (Object.assign(
                        {
                          kind: 'failed' as const,
                          failure: 'auth' as const,
                          credential: 'rejected' as const,
                          status: 403,
                          reason: 'TOS_VIOLATION: credential revoked',
                        },
                        { appealUrl: 'https://example.com/appeal' },
                      ) satisfies TurnOutcome)
                    : {
                        kind: 'failed',
                        failure: 'provider',
                        status: 404,
                        reason: 'model_not_found',
                      },
              },
            ],
          },
        });
        return acceptedOutcome();
      },
    });

    const registry = createCoordinatorRuntimeRegistry({ overrides: { pi: fake.runtime } });
    const supervisor = new OarCoordinatorSupervisor({
      box: s.secretBox,
      db: s.db,
      store,
      streamsDir,
      attachmentsDir: s.attachmentsDir,
      machineHub: s.machineHub,
      stateMachine,
      registry,
    });
    disposables.push(() => supervisor.disposeAll());

    const threadId = seedChiefThread(s, 'chief-tos-1');
    const r1 = await supervisor.runTurn({
      teamId: s.team.id,
      threadId,
      kind: 'user',
      prompt: 'trigger tos',
      provider: 'anthropic',
      credentialFingerprint: 'cred-fp-1',
    });
    expect(r1.status).toBe('failed');

    const latched = stateMachine.read('anthropic', 'cred-fp-1');
    expect(latched.state).toBe('credential_terminal');
    expect(latched.appealUrl).toBe('https://example.com/appeal');

    // Subsequent secondary provider_error must NOT overwrite credential_terminal latch
    mode = 'secondary';
    await supervisor.runTurn({
      teamId: s.team.id,
      threadId,
      kind: 'user',
      prompt: 'trigger secondary',
      provider: 'anthropic',
      credentialFingerprint: 'cred-fp-1',
    });
    const stillLatched = stateMachine.read('anthropic', 'cred-fp-1');
    expect(stillLatched.state).toBe('credential_terminal');
    expect(stillLatched.appealUrl).toBe('https://example.com/appeal');
  });

  test.each<[Extract<TurnOutcome, { kind: 'failed' }>, 'dead' | 'unknown']>([
    [{ kind: 'failed', failure: 'provider', status: 404, reason: 'model_not_found' }, 'dead'],
    [{ kind: 'failed', failure: 'provider', status: 529, reason: 'overloaded' }, 'unknown'],
    [
      {
        kind: 'failed',
        failure: 'auth',
        credential: 'rejected',
        status: 401,
        reason: 'invalid api key',
      },
      'unknown',
    ],
    [
      { kind: 'failed', failure: 'limit_reached', status: 429, reason: 'usage limit reached' },
      'unknown',
    ],
  ])('a turn that failed with %j leaves its model %s', async (failed, liveness) => {
    const s = bootServer({ authToken: OWNER_TOKEN });
    disposables.push(() => s.dispose());
    const streamsDir = join(s.dataDir, 'streams');
    const fake = createFakeOarRuntime({
      onPrompt: async (_input, emit, { sessionId, seq }) => {
        emit({
          kind: 'frame',
          seq: seq(),
          receivedAt: Date.now(),
          sessionId,
          agentPath: [],
          body: {
            native: {},
            type: 'turn_ended',
            events: [{ kind: 'turn_ended', outcome: failed }],
          },
        });
        return acceptedOutcome();
      },
    });
    const supervisor = new OarCoordinatorSupervisor({
      box: s.secretBox,
      db: s.db,
      store: new OarStreamStore({ db: s.db, streamsDir }),
      streamsDir,
      attachmentsDir: s.attachmentsDir,
      machineHub: s.machineHub,
      stateMachine: new ProviderCredentialStateMachine(s.db),
      registry: createCoordinatorRuntimeRegistry({ overrides: { pi: fake.runtime } }),
    });
    disposables.push(() => supervisor.disposeAll());
    const result = await supervisor.runTurn({
      teamId: s.team.id,
      threadId: seedChiefThread(s, 'chief-model-gone'),
      kind: 'user',
      prompt: 'hello',
      provider: 'relay',
      model: 'relay/vendor/old-model',
    });
    expect(result.status).toBe('failed');
    expect(getModelLiveness(s.team.id, 'relay', 'vendor/old-model')).toBe(liveness);
    expect(getModelLiveness(s.team.id, 'relay', 'vendor/new-model')).toBe('unknown');
  });

  test('memory text containing a timestamp does not block the Coordinator and the discipline reminder lands on turn 9 only', async () => {
    const s = bootServer({ authToken: OWNER_TOKEN });
    disposables.push(() => s.dispose());
    const streamsDir = join(s.dataDir, 'streams');
    const store = new OarStreamStore({ db: s.db, streamsDir });
    const prompts: string[] = [];
    const fake = createFakeOarRuntime({
      onPrompt: async (input, emit, { sessionId, seq }) => {
        prompts.push(input);
        emit({
          kind: 'frame',
          seq: seq(),
          receivedAt: Date.now(),
          sessionId,
          agentPath: [],
          body: {
            native: {},
            type: 'assistant',
            events: [
              { kind: 'text_delta', text: 'ok' },
              { kind: 'turn_ended', outcome: { kind: 'completed' } },
            ],
          },
        });
        return acceptedOutcome();
      },
    });
    const registry = createCoordinatorRuntimeRegistry({ overrides: { pi: fake.runtime } });
    const threadId = seedChiefThread(s);
    const memory = 'Team memory: deployed 2026-12-10T08:00:00Z via Date.now';
    const supervisor = new OarCoordinatorSupervisor({
      db: s.db,
      store,
      streamsDir,
      attachmentsDir: s.attachmentsDir,
      machineHub: s.machineHub,
      box: s.secretBox,
      registry,
      loadAppendSystemPrompt: () => memory,
    });
    disposables.push(() => supervisor.disposeAll());

    for (let i = 1; i <= 10; i += 1) {
      const result = await supervisor.runTurn({
        teamId: s.team.id,
        threadId,
        kind: 'user',
        prompt: `msg-${i}`,
      });
      expect(result.status).toBe('completed');
      expect(result.assistantText).toBe('ok');
    }
    expect(fake.openedOptions[0]?.appendSystemPrompt).toBe(memory);
    const reminder = '[Coordinator discipline reminder]';
    expect(prompts[8]?.startsWith(reminder)).toBe(true);
    for (const i of [1, 2, 3, 4, 5, 6, 7, 9]) {
      expect(prompts[i]?.startsWith(reminder)).toBe(false);
    }
  });

  test('emits a one-shot [Tools updated] notice only when a resumed session toolset actually changes', async () => {
    const s = bootServer({ authToken: OWNER_TOKEN });
    disposables.push(() => s.dispose());
    const streamsDir = join(s.dataDir, 'streams');
    const store = new OarStreamStore({ db: s.db, streamsDir });
    const prompts: string[] = [];
    const fake = createFakeOarRuntime({
      nativeSessionId: 'native-resumed-1',
      onPrompt: async (input, emit, { sessionId, seq }) => {
        prompts.push(input);
        emit({
          kind: 'frame',
          seq: seq(),
          receivedAt: Date.now(),
          sessionId,
          agentPath: [],
          body: {
            native: {},
            type: 'assistant',
            events: [
              { kind: 'text_delta', text: 'ok' },
              { kind: 'turn_ended', outcome: { kind: 'completed' } },
            ],
          },
        });
        return acceptedOutcome();
      },
    });
    const registry = createCoordinatorRuntimeRegistry({ overrides: { pi: fake.runtime } });
    const threadId = seedChiefThread(s);
    const supervisor1 = new OarCoordinatorSupervisor({
      db: s.db,
      store,
      streamsDir,
      attachmentsDir: s.attachmentsDir,
      machineHub: s.machineHub,
      box: s.secretBox,
      registry,
    });
    disposables.push(() => supervisor1.disposeAll());
    const epoch1Result = await supervisor1.runTurn({
      teamId: s.team.id,
      threadId,
      kind: 'user',
      prompt: 'msg-epoch-1',
    });
    expect(epoch1Result.status).toBe('completed');
    expect(epoch1Result.runEpoch).toBe(1);
    expect(prompts[0]?.startsWith('[Coordinator discipline reminder]')).toBe(false);
    expect(prompts[0]).not.toContain('[Tools updated]');
    await supervisor1.disposeAll();

    const supervisor2 = new OarCoordinatorSupervisor({
      db: s.db,
      store,
      streamsDir,
      attachmentsDir: s.attachmentsDir,
      machineHub: s.machineHub,
      box: s.secretBox,
      registry,
    });
    disposables.push(() => supervisor2.disposeAll());
    const epoch2Turn1 = await supervisor2.runTurn({
      teamId: s.team.id,
      threadId,
      kind: 'user',
      prompt: 'msg-epoch-2',
    });
    expect(epoch2Turn1.status).toBe('completed');
    expect(epoch2Turn1.runEpoch).toBe(2);
    expect(prompts[1]?.startsWith('[Coordinator discipline reminder]')).toBe(false);
    expect(prompts[1]).not.toContain('[Tools updated]');
    await supervisor2.disposeAll();

    insertConnector(s, {
      slug: 'github',
      toolsJson: [
        {
          name: 'get_issue',
          description: 'Read issue',
          inputSchema: { type: 'object', properties: {} },
          annotations: { readOnlyHint: true },
        },
        {
          name: 'push_files',
          description: 'Write files',
          inputSchema: { type: 'object', properties: {} },
          annotations: { readOnlyHint: false },
        },
      ],
    });
    updateAgentToolGroups(s.db, s.team.id, { 'read-settings': false });

    const supervisor3 = new OarCoordinatorSupervisor({
      db: s.db,
      store,
      streamsDir,
      attachmentsDir: s.attachmentsDir,
      machineHub: s.machineHub,
      box: s.secretBox,
      registry,
    });
    disposables.push(() => supervisor3.disposeAll());
    const epoch3Turn1 = await supervisor3.runTurn({
      teamId: s.team.id,
      threadId,
      kind: 'user',
      prompt: 'msg-epoch-3',
    });
    expect(epoch3Turn1.status).toBe('completed');
    expect(epoch3Turn1.runEpoch).toBe(3);
    expect(prompts[2]).not.toContain('connector_github__get_issue');
    expect(prompts[2]).not.toContain('connector_github__push_files');

    const epoch3Turn2 = await supervisor3.runTurn({
      teamId: s.team.id,
      threadId,
      kind: 'user',
      prompt: 'msg-epoch-3-turn-2',
    });
    expect(epoch3Turn2.status).toBe('completed');
    expect(prompts[3]).not.toContain('[Tools updated]');
  });

  test('a failed session open closes the MCP mount', async () => {
    const s = bootServer({ authToken: OWNER_TOKEN });
    disposables.push(() => s.dispose());
    const streamsDir = join(s.dataDir, 'streams');
    const store = new OarStreamStore({ db: s.db, streamsDir });
    const fake = createFakeOarRuntime();
    const registry = createCoordinatorRuntimeRegistry({ overrides: { pi: fake.runtime } });
    const threadId = seedChiefThread(s);
    const socketDirectory = join(s.dataDir, 'guard-sockets');
    mkdirSync(socketDirectory, { recursive: true });
    const supervisor = new OarCoordinatorSupervisor({
      db: s.db,
      store,
      streamsDir,
      attachmentsDir: s.attachmentsDir,
      machineHub: s.machineHub,
      box: s.secretBox,
      registry,
      socketDirectory,
      loadAppendSystemPrompt: () => {
        throw new Error('memory unreadable');
      },
    });
    disposables.push(() => supervisor.disposeAll());

    await expect(
      supervisor.runTurn({ teamId: s.team.id, threadId, kind: 'user', prompt: 'hi' }),
    ).rejects.toThrow(/memory unreadable/);
    expect(readdirSync(socketDirectory)).toEqual([]);
  });

  test('injects Coordinator protocol and team MEMORY.md via appendSystemPrompt', async () => {
    const s = bootServer();
    disposables.push(() => s.dispose());
    const streamsDir = join(s.dataDir, 'streams');
    const store = new OarStreamStore({ db: s.db, streamsDir });

    const { executeMemoryWriteTool } = await import('../src/memory/memory-tools-vnext.js');
    await executeMemoryWriteTool(
      { dataDir: s.dataDir, db: s.db, teamId: s.team.id },
      {
        op: 'append_index',
        text: 'Team rule: always verify via OAR streams.',
        actor: 'coordinator',
      },
    );

    const fake = createFakeOarRuntime({
      onPrompt: async (_input, emit, { sessionId, seq }) => {
        emit({
          kind: 'frame',
          seq: seq(),
          receivedAt: Date.now(),
          sessionId,
          agentPath: [],
          body: { native: {}, type: 'text_delta', events: [{ kind: 'text_delta', text: 'ok' }] },
        });
        emit({
          kind: 'frame',
          seq: seq(),
          receivedAt: Date.now(),
          sessionId,
          agentPath: [],
          body: {
            native: {},
            type: 'turn_ended',
            events: [{ kind: 'turn_ended', outcome: { kind: 'completed' } }],
          },
        });
        return acceptedOutcome();
      },
    });
    const registry = createCoordinatorRuntimeRegistry({ overrides: { pi: fake.runtime } });
    const supervisor = new OarCoordinatorSupervisor({
      box: s.secretBox,
      db: s.db,
      store,
      streamsDir,
      attachmentsDir: s.attachmentsDir,
      dataDir: s.dataDir,
      machineHub: s.machineHub,
      hub: s.hub,
      user: s.user,
      registry,
    });
    disposables.push(() => supervisor.disposeAll());

    const threadId = seedChiefThread(s, 'chief-mem-prompt-1');
    const result = await supervisor.runTurn({
      teamId: s.team.id,
      threadId,
      kind: 'user',
      prompt: 'hello',
    });
    expect(result.status).toBe('completed');
    expect(fake.openedOptions).toHaveLength(1);
    expect(fake.openedOptions[0]?.appendSystemPrompt).toContain('## Cairn Coordinator');
    expect(fake.openedOptions[0]?.appendSystemPrompt).toContain(
      'Team rule: always verify via OAR streams.',
    );
  });

  test('dispatch_task auto-creates research project and links todo + parentChiefThreadId when team has 0 projects', async () => {
    const s = bootServer({ authToken: OWNER_TOKEN });
    disposables.push(() => s.dispose());
    const streamsDir = join(s.dataDir, 'streams');
    const store = new OarStreamStore({ db: s.db, streamsDir });

    const machineId = insertMachine(s, { name: 'runner-zero-proj' });
    const machineHub = {
      isConnected: (id: string) => id === machineId,
      sendToMachine: (id: string) => id === machineId,
      connectionId: (id: string) => (id === machineId ? 'conn-zero-proj' : undefined),
      onDisconnect: () => () => {},
    };

    expect(s.db.select().from(project).where(eq(project.teamId, s.team.id)).all()).toHaveLength(0);

    const coordSession = await store.createSession({
      teamId: s.team.id,
      kind: 'coordinator',
      runtime: 'pi',
    });
    const threadId = seedChiefThread(s, 'chief-zero-proj-1');
    const mount = await mountCoordinatorMcpServers({
      secretBox: s.secretBox,
      db: s.db,
      store,
      machineHub,
      hub: s.hub,
      user: s.user,
      teamId: s.team.id,
      sessionId: coordSession.id,
      threadId,
      attachmentsDir: s.attachmentsDir,
      socketDirectory: join(s.dataDir, 'ht-zero'),
    });
    disposables.push(() => mount.close());

    const client = new StdioMcpClient(process.execPath, [
      resolveCairnOarMcpBridgeScript(),
      'mcp-bridge',
      '--socket',
      mount.bridge.socketPath,
    ]);
    disposables.push(() => client.close());

    await client.request('initialize', {
      protocolVersion: '2025-06-18',
      capabilities: {},
      clientInfo: { name: 'test', version: '1.0.0' },
    });

    const res = (await client.request('tools/call', {
      name: 'dispatch_task',
      arguments: {
        title: 'Zero-project task',
        prompt: 'Check workspace status',
      },
    })) as { isError?: boolean; content: Array<{ text: string }> };
    expect(res.isError, res.content[0]?.text).not.toBe(true);
    const parsed = JSON.parse(res.content[0]?.text ?? '{}') as Record<string, unknown>;
    expect(parsed.asyncDispatch).toBe(true);
    expect(parsed.todoId).toBeTruthy();

    const workerSession = s.db
      .select()
      .from(sessionTable)
      .where(eq(sessionTable.id, parsed.workerSessionId as string))
      .get();
    expect(workerSession?.parentChiefThreadId).toBe(threadId);

    const linkedTodo = s.db
      .select()
      .from(todoTable)
      .where(eq(todoTable.id, parsed.todoId as string))
      .get();
    expect(linkedTodo?.phase).toBe('building');
    expect(linkedTodo?.latestBuildId).toBe(parsed.workerSessionId);

    expect(parsed.id).toBe(linkedTodo?.id);
    expect(parsed.seqNum).toBe(linkedTodo?.seqNum);
    expect(parsed.projectId).toBe(linkedTodo?.projectId);
    expect(parsed.record).toEqual({ projectId: linkedTodo?.projectId });

    const dispatchCallRow = s.db
      .select()
      .from(chiefMessage)
      .where(eq(chiefMessage.id, `dispatch-call-${parsed.workerSessionId as string}`))
      .get();
    expect(dispatchCallRow?.role).toBe('assistant');
    expect(dispatchCallRow?.threadId).toBe(threadId);
    expect(dispatchCallRow?.content).toMatchObject({
      kind: 'toolcall',
      call: {
        name: 'dispatch_task',
        result: {
          id: linkedTodo?.id,
          projectId: linkedTodo?.projectId,
          seqNum: linkedTodo?.seqNum,
          title: linkedTodo?.title,
        },
      },
    });
  });

  test('rejects retired attach_file tool call on Coordinator MCP even for same-team or foreign-team threadId', async () => {
    const s = bootServer({ authToken: OWNER_TOKEN });
    disposables.push(() => s.dispose());
    const streamsDir = join(s.dataDir, 'streams');
    const store = new OarStreamStore({ db: s.db, streamsDir });
    const coordSession = await store.createSession({
      teamId: s.team.id,
      kind: 'coordinator',
      runtime: 'pi',
    });
    const threadId = seedChiefThread(s, 'chief-html-replies-1');

    const mount = await mountCoordinatorMcpServers({
      secretBox: s.secretBox,
      db: s.db,
      store,
      machineHub: {
        isConnected: () => false,
        sendToMachine: () => false,
        connectionId: () => undefined,
        onDisconnect: () => () => {},
      },
      hub: s.hub,
      user: s.user,
      teamId: s.team.id,
      sessionId: coordSession.id,
      threadId,
      attachmentsDir: s.attachmentsDir,
      socketDirectory: join(s.dataDir, 'ht-html-replies'),
    });
    disposables.push(() => mount.close());

    const client = new StdioMcpClient(process.execPath, [
      resolveCairnOarMcpBridgeScript(),
      'mcp-bridge',
      '--socket',
      mount.bridge.socketPath,
    ]);
    disposables.push(() => client.close());

    await client.request('initialize', {
      protocolVersion: '2025-06-18',
      capabilities: {},
      clientInfo: { name: 'test', version: '1.0.0' },
    });

    await expect(
      client.request('tools/call', {
        name: 'attach_file',
        arguments: {
          fileName: 'prototype.html',
          content: '<!doctype html><html><body><h1>Hi</h1></body></html>',
        },
      }),
    ).rejects.toThrow(/unknown tool: attach_file/);
    expect(mount.tools.some((t) => t.name === 'attach_file')).toBe(false);
  });

  test('self-heals Anthropic thinking signature mismatch on resumed session by opening fresh native session with bounded handoff', async () => {
    const s = bootServer({ authToken: OWNER_TOKEN });
    disposables.push(() => s.dispose());
    const streamsDir = join(s.dataDir, 'streams');
    const store = new OarStreamStore({ db: s.db, streamsDir });
    const lifecycleStore = createCoordinatorLifecycleStore({ db: s.db, streamsDir });
    const threadId = seedChiefThread(s, 'chief-thinking-heal-1');

    const now = nowMs();
    s.db
      .insert(chiefMessage)
      .values([
        {
          id: 'msg-u-1',
          threadId,
          role: 'user',
          content: JSON.stringify('Previous question about deployment'),
          projectId: null,
          createdAt: now - 2000,
        },
        {
          id: 'msg-a-1',
          threadId,
          role: 'assistant',
          content: JSON.stringify([{ type: 'text', text: 'Deployment uses port 18787.' }]),
          projectId: null,
          createdAt: now - 1000,
        },
      ])
      .run();

    const { session: coordSession } = await store.createSessionIfAbsent({
      teamId: s.team.id,
      kind: 'coordinator',
      runtime: 'pi',
      parentChiefThreadId: threadId,
      dispatchClientMessageId: threadId,
    });
    lifecycleStore.save({
      sessionId: coordSession.id,
      nativeSessionId: 'stale-native-1',
      runEpoch: 1,
      lastAckedGlobalSeq: 0,
      nextOarSeq: 0,
      phase: 'disposed',
    });

    const promptsSeen: string[] = [];
    let openCount = 0;
    const fake = createFakeRuntimeBase(
      async (_installation: AvailableInstallation, options: SessionOptions) => {
        openCount += 1;
        const isResumed = options.resume !== undefined;
        const nativeId = isResumed ? options.resume! : `fresh-native-${openCount}`;
        let nextSeq = 0;
        const observers = new Set<(record: RawEvent) => void>();
        return createFakeSession(nativeId, {
          rawEvents(observer: (record: RawEvent) => void) {
            observers.add(observer);
            return () => observers.delete(observer);
          },
          async prompt(input: string): Promise<ControlOutcome> {
            promptsSeen.push(input);
            const seq = nextSeq++;
            const events: NonNullable<Extract<RawEvent, { kind: 'frame' }>['body']['events']> =
              isResumed
                ? [
                    {
                      kind: 'turn_ended',
                      outcome: {
                        kind: 'failed',
                        failure: 'invalid_request',
                        reason:
                          '400 {"type":"error","error":{"type":"invalid_request_error","message":"messages.13.content.0: Invalid `signature` in `thinking` block. The block is bound to a different conversation."}}',
                      },
                    },
                  ]
                : [
                    { kind: 'text_delta', text: 'Recovered cleanly!' },
                    { kind: 'turn_ended', outcome: { kind: 'completed' } },
                  ];
            for (const observer of observers) {
              observer({
                kind: 'frame',
                seq,
                receivedAt: Date.now(),
                sessionId: nativeId,
                agentPath: [],
                body: { type: 'assistant', native: {}, events },
              });
            }
            return acceptedOutcome();
          },
          async deliver() {
            return { landed: 'steered' } as DeliverResult;
          },
          async dispose() {},
        });
      },
    );

    const openedOptions: SessionOptions[] = [];
    const wrappedFake: Runtime = {
      ...fake,
      async session(inst: AvailableInstallation, options: SessionOptions) {
        openedOptions.push(options);
        return fake.session(inst, options);
      },
    };

    const registry = createCoordinatorRuntimeRegistry({ overrides: { pi: wrappedFake } });
    const supervisor = new OarCoordinatorSupervisor({
      box: s.secretBox,
      db: s.db,
      store,
      streamsDir,
      attachmentsDir: s.attachmentsDir,
      machineHub: s.machineHub,
      registry,
      lifecycleStore,
    });
    disposables.push(() => supervisor.disposeAll());

    const result = await supervisor.runTurn({
      teamId: s.team.id,
      threadId,
      kind: 'user',
      prompt: 'Are you working now?',
    });

    expect(result.status).toBe('completed');
    expect(result.assistantText).toBe('Recovered cleanly!');
    expect(result.runEpoch).toBe(3);
    expect(openedOptions).toHaveLength(2);
    expect(openedOptions[0]?.resume).toBe('stale-native-1');
    expect(openedOptions[1]?.resume).toBeUndefined();
    expect(promptsSeen[1]).toContain('Previous question about deployment');
    expect(promptsSeen[1]).toContain('Deployment uses port 18787.');
    expect(promptsSeen[1]).toContain('Are you working now?');
  });

  test('falls back cleanly to fresh native session with handoff when resume fails due to cwd migration', async () => {
    const s = bootServer({ authToken: OWNER_TOKEN });
    disposables.push(() => s.dispose());
    const streamsDir = join(s.dataDir, 'streams');
    const store = new OarStreamStore({ db: s.db, streamsDir });

    const chiefId = `chief-ent-${newRecordId()}`;
    s.db
      .insert(chief)
      .values({
        id: chiefId,
        userId: s.user.id,
        teamId: s.team.id,
        createdAt: nowMs(),
      })
      .run();
    const threadId = `chief-${newRecordId()}`;
    s.db
      .insert(chiefThread)
      .values({
        id: threadId,
        chiefId,
        userId: s.user.id,
        teamId: s.team.id,
        title: 'Cwd Migration Test',
        sessionId: 'sess-cwd-mig',
        sessionOpenedAt: nowMs(),
        createdAt: nowMs(),
        updatedAt: nowMs(),
      })
      .run();
    s.db
      .insert(chiefMessage)
      .values({
        id: 'm-mig-1',
        threadId,
        role: 'user',
        content: [{ type: 'text', text: 'Prior question before cwd migration' }],
        createdAt: nowMs(),
      })
      .run();

    const coord = await store.createSessionIfAbsent({
      teamId: s.team.id,
      kind: 'coordinator',
      runtime: 'pi',
      parentChiefThreadId: threadId,
      dispatchClientMessageId: threadId,
    });
    s.db
      .update(sessionTable)
      .set({ runtimeSessionId: 'old-cwd-native-id', status: 'disposed' })
      .where(eq(sessionTable.id, coord.session.id))
      .run();

    const seenPrompts: string[] = [];
    const runtime = createFakeRuntimeBase(
      async (_inst: AvailableInstallation, options: SessionOptions) => {
        if (options.resume === 'old-cwd-native-id') {
          throw new Error('0 session(s) there for cwd /tmp/new-isolated-workspace');
        }
        let nextSeq = 0;
        const observers = new Set<(record: RawEvent) => void>();
        const emit = (r: RawEvent) => {
          for (const fn of observers) fn(r);
        };
        return createFakeSession('fresh-cwd-native-id', {
          rawEvents(fn: (record: RawEvent) => void) {
            observers.add(fn);
            return () => observers.delete(fn);
          },
          async prompt(input: string) {
            seenPrompts.push(input);
            emit({
              kind: 'frame',
              seq: nextSeq++,
              receivedAt: Date.now(),
              sessionId: 'fresh-cwd-native-id',
              agentPath: [],
              body: {
                type: 'assistant',
                native: null,
                events: [
                  { kind: 'text_delta', text: 'migrated ok' },
                  { kind: 'turn_ended', outcome: { kind: 'completed' } },
                ],
              },
            });
            return acceptedOutcome('fresh-cwd-native-id');
          },
          async deliver() {
            return {
              landed: 'steered' as const,
              inputId: 'fake-deliver-id',
              result: acceptedOutcome('fresh-cwd-native-id'),
            };
          },
          async abort() {
            return acceptedOutcome('fresh-cwd-native-id');
          },
          async dispose() {},
        });
      },
    );

    const supervisor = new OarCoordinatorSupervisor({
      box: s.secretBox,
      db: s.db,
      store,
      streamsDir,
      attachmentsDir: join(s.dataDir, 'attachments'),
      machineHub: { isConnected: () => false, sendToMachine: () => false } as never,
      registry: createCoordinatorRuntimeRegistry({ overrides: { pi: runtime } }),
    });
    disposables.push(() => supervisor.disposeAll());

    const result = await supervisor.runTurn({
      teamId: s.team.id,
      threadId,
      kind: 'user',
      prompt: 'Message after migration',
      messageId: 'm-mig-2',
    });

    expect(result.status).toBe('completed');
    expect(result.runtimeSessionId).toBe('fresh-cwd-native-id');
    expect(seenPrompts[0]).toContain('[Conversation handoff summary');
    expect(seenPrompts[0]).toContain('Prior question before cwd migration');
    expect(seenPrompts[0]).toContain('Message after migration');
  });

  async function captureScorePosts(): Promise<{
    received: Array<{ body: Record<string, unknown> }>;
    endpoint: string;
    close: () => Promise<void>;
  }> {
    const received: Array<{ body: Record<string, unknown> }> = [];
    const scoreServer = createServer((req, res) => {
      const chunks: Buffer[] = [];
      req.on('data', (chunk: Buffer) => chunks.push(chunk));
      req.on('end', () => {
        if (req.url === '/api/public/scores') {
          received.push({
            body: JSON.parse(Buffer.concat(chunks).toString('utf8')) as Record<string, unknown>,
          });
        }
        res.statusCode = 200;
        res.end('{}');
      });
    });
    await new Promise<void>((resolve) => scoreServer.listen(0, '127.0.0.1', resolve));
    const port = (scoreServer.address() as AddressInfo).port;
    return {
      received,
      endpoint: `http://127.0.0.1:${port}/api/public/otel`,
      close: () => new Promise<void>((resolve) => scoreServer.close(() => resolve())),
    };
  }

  async function waitForScorePost(received: unknown[]): Promise<void> {
    const deadline = Date.now() + 2_000;
    while (received.length === 0 && Date.now() < deadline) {
      await new Promise((resolve) => setTimeout(resolve, 15));
    }
  }

  async function settleScorePosts(): Promise<void> {
    await new Promise((resolve) => setTimeout(resolve, 100));
  }

  function startInServerCoordinator(s: TestServer, fake: ReturnType<typeof createFakeOarRuntime>) {
    return startCoordinator({
      machine: {
        db: s.db,
        hub: s.hub,
        machineHub: s.machineHub,
        box: s.secretBox,
        user: s.user,
        vapidKeys: s.vapidKeys,
        reposDir: s.reposDir,
        workspacesDir: s.workspacesDir,
        attachmentsDir: s.attachmentsDir,
        skillsDir: s.skillsDir,
        dataDir: s.dataDir,
        convHub: s.convHub,
        githubFetch: s.ctx.githubFetch,
      },
      storageDir: join(s.dataDir, 'coordinator'),
      logger: { info: () => {}, warn: () => {}, error: () => {} },
      oarRegistry: createCoordinatorRuntimeRegistry({ overrides: { pi: fake.runtime } }),
      tickMs: 60_000,
    });
  }

  function seedInServerCoordinatorProvider(s: TestServer, key: string): void {
    s.db
      .insert(providerTable)
      .values({
        id: `provider-${key}`,
        teamId: s.team.id,
        kind: 'custom',
        providerId: 'stub-gw',
        label: 'Stub Gateway',
        baseUrl: 'http://127.0.0.1:9/v1',
        api: 'openai-completions',
        authHeader: true,
        compat: { supportsDeveloperRole: false },
        models: [{ id: 'stub-model', name: 'stub-model' }],
        createdBy: s.user.id,
        createdAt: nowMs(),
        updatedAt: nowMs(),
      })
      .run();
    seedRoute(s, 'coordinator', { provider: 'stub-gw', modelId: 'stub-model' });
  }

  function queueInServerUserTurn(s: TestServer, threadId: string, content: string): string {
    seedInServerCoordinatorProvider(s, threadId);
    return sendChiefMessage(
      { db: s.db, hub: s.hub, machineHub: s.machineHub, convHub: s.convHub, user: s.user },
      s.team.id,
      { threadId, content },
    ).message.id;
  }

  async function withScoreEndpoint<T>(
    run: (endpoint: string, received: Array<{ body: Record<string, unknown> }>) => Promise<T>,
  ): Promise<T> {
    const capture = await captureScorePosts();
    const previous = process.env.CAIRN_OTEL_ENDPOINT;
    process.env.CAIRN_OTEL_ENDPOINT = capture.endpoint;
    try {
      return await run(capture.endpoint, capture.received);
    } finally {
      if (previous === undefined) delete process.env.CAIRN_OTEL_ENDPOINT;
      else process.env.CAIRN_OTEL_ENDPOINT = previous;
      await capture.close();
    }
  }

  test('a scheduled automation wake is an automation_wake turn whose exact noop stays silent', async () => {
    const s = bootServer({ authToken: OWNER_TOKEN });
    disposables.push(() => s.dispose());
    const threadId = seedChiefThread(s, 'chief-scheduled-automation-wake');
    seedInServerCoordinatorProvider(s, 'scheduled-automation-wake');
    const prompts: string[] = [];
    const fake = createFakeOarRuntime({
      onPrompt: (input, emit, { sessionId, seq }) => {
        prompts.push(input);
        emit({
          kind: 'frame',
          seq: seq(),
          receivedAt: Date.now(),
          sessionId,
          agentPath: [],
          body: {
            native: {},
            type: 'assistant',
            events: [
              { kind: 'text_delta', text: '<noop/>' },
              { kind: 'turn_ended', outcome: { kind: 'completed' } },
            ],
          },
        });
        return acceptedOutcome();
      },
    });
    const prompt = 'Check the bulletin and stay quiet when nothing changed.';
    const created = createSchedule(s.svc, {
      teamId: s.team.id,
      chiefThreadId: threadId,
      kind: 'once',
      at: Date.now() + 60_000,
      tz: 'UTC',
      prompt,
      createdBy: s.user.id,
    });
    const dueAt = Date.now() - 1;
    s.db
      .update(scheduleTable)
      .set({ nextRunAt: dueAt })
      .where(eq(scheduleTable.id, created.id))
      .run();
    const scheduler = createScheduler(s.svc, { tickMs: 60_000 });
    await scheduler.tick(dueAt + 1);

    const coordinator = startInServerCoordinator(s, fake);
    disposables.push(async () => {
      await coordinator.close();
    });
    await coordinator.idle();

    const scheduleRow = s.db
      .select()
      .from(scheduleTable)
      .where(eq(scheduleTable.id, created.id))
      .get();
    const stepId = scheduleRow?.lastRunStepId ?? null;
    expect(stepId).not.toBeNull();
    if (stepId === null) throw new Error('schedule did not start a Coordinator turn');
    expect(
      s.db
        .select({ ownerMessageIds: coordinatorInput.ownerMessageIds })
        .from(coordinatorInput)
        .where(eq(coordinatorInput.stepId, stepId))
        .get()?.ownerMessageIds,
    ).toEqual([]);
    expect(prompts).toHaveLength(1);
    expect(prompts[0]).toContain('[automation_wake]');
    expect(prompts[0]).toContain('no_action_needed');
    expect(prompts[0]).not.toContain('<noop/>');
    expect(prompts[0]).toContain('declarative sentences');
    expect(
      s.db
        .select()
        .from(chiefMessage)
        .where(eq(chiefMessage.threadId, chiefAutomationThreadId(created.id)))
        .all()
        .some((row) => row.role === 'user' && extractText(row.content) === prompt),
    ).toBe(true);
    expect(
      s.db
        .select()
        .from(chiefMessage)
        .where(eq(chiefMessage.id, `chief-msg-${stepId}`))
        .get(),
    ).toBeUndefined();
    expect(
      s.db
        .select()
        .from(notification)
        .all()
        .filter((row) => row.entityId === threadId && row.type === 'schedule_run'),
    ).toEqual([]);
    expect(latestAutomationRun(s.db, { sessionId: stepId })?.status).toBe('no_update');

    const userStepId = sendChiefMessage(
      { db: s.db, hub: s.hub, machineHub: s.machineHub, convHub: s.convHub, user: s.user },
      s.team.id,
      { threadId, content: prompt },
    ).message.id;
    coordinator.tick();
    await coordinator.idle();
    expect(prompts).toHaveLength(2);
    expect(prompts[1]).toBe(prompt);
    expect(prompts[1]).not.toContain('[automation_wake]');
    expect(
      s.db
        .select()
        .from(chiefMessage)
        .where(eq(chiefMessage.id, `chief-msg-${userStepId}`))
        .get(),
    ).toBeDefined();
  });

  test('automation_wake stays silent on plain prose without reply_to_owner and delivers explicit reply_to_owner outcomes (#7972)', async () => {
    const s = bootServer({ authToken: OWNER_TOKEN });
    disposables.push(() => {
      s.dispose();
    });
    const threadId = seedChiefThread(s, 'chief-wake-notify-owner');
    seedInServerCoordinatorProvider(s, 'wake-notify-owner');

    let turnIndex = 0;
    let notifyRunThreadId = '';
    let alertTurnIdForTool: string | null = null;
    const fake = createFakeOarRuntime({
      onPrompt: async (_input, emit, { sessionId, seq }) => {
        turnIndex += 1;
        if (turnIndex === 2 && alertTurnIdForTool !== null) {
          const replyTool = buildCoordinatorMcpTools({
            db: s.db,
            teamId: s.team.id,
            user: s.user,
            hub: s.hub,
            convHub: s.convHub,
            machineHub: s.machineHub,
            secretBox: s.secretBox,
            store: oarWorkerDispatchOf(s.ctx).store,
            sessionId: 'wake-notify-reply-tool',
            threadId: notifyRunThreadId,
            turnId: () => alertTurnIdForTool,
            dataDir: s.dataDir,
            attachmentsDir: s.dataDir,
          }).find((tool) => tool.name === 'reply_to_owner');
          await replyTool?.invoke({ text: 'Runner mac-mini went offline.' });
        }
        emit({
          kind: 'frame',
          seq: seq(),
          receivedAt: Date.now(),
          sessionId,
          agentPath: [],
          body: {
            native: {},
            type: 'assistant',
            events: [
              {
                kind: 'text_delta',
                text: turnIndex === 1 ? 'Checked all tasks, nothing new.' : 'Internal reasoning.',
              },
              { kind: 'turn_ended', outcome: { kind: 'completed' } },
            ],
          },
        });
        return acceptedOutcome();
      },
    });

    const silentSched = createSchedule(s.svc, {
      teamId: s.team.id,
      chiefThreadId: threadId,
      kind: 'once',
      at: Date.now() + 60_000,
      tz: 'UTC',
      prompt: 'Check status silently.',
      createdBy: s.user.id,
    });
    const alertSched = createSchedule(s.svc, {
      teamId: s.team.id,
      chiefThreadId: threadId,
      kind: 'once',
      at: Date.now() + 60_000,
      tz: 'UTC',
      prompt: 'Alert on runner offline.',
      createdBy: s.user.id,
    });
    notifyRunThreadId = chiefAutomationThreadId(alertSched.id);

    const dueAt = Date.now() - 1;
    s.db
      .update(scheduleTable)
      .set({ nextRunAt: dueAt })
      .where(eq(scheduleTable.id, silentSched.id))
      .run();
    const scheduler = createScheduler(s.svc, { tickMs: 60_000 });
    await scheduler.tick(dueAt + 1);

    const coordinator = startInServerCoordinator(s, fake);
    disposables.push(async () => {
      await coordinator.close();
    });
    await coordinator.idle();

    const silentStepId = s.db
      .select()
      .from(scheduleTable)
      .where(eq(scheduleTable.id, silentSched.id))
      .get()?.lastRunStepId;
    expect(silentStepId).toBeTruthy();
    if (!silentStepId) return;
    expect(
      s.db
        .select()
        .from(chiefMessage)
        .where(eq(chiefMessage.id, `chief-msg-${silentStepId}`))
        .get(),
    ).toBeUndefined();
    expect(
      s.db
        .select()
        .from(chiefMessage)
        .where(eq(chiefMessage.id, `chief-msg-${silentStepId}:report`))
        .get(),
    ).toBeUndefined();
    expect(latestAutomationRun(s.db, { sessionId: silentStepId })?.status).toBe('no_update');

    s.db
      .update(scheduleTable)
      .set({ nextRunAt: dueAt })
      .where(eq(scheduleTable.id, alertSched.id))
      .run();
    await scheduler.tick(dueAt + 2);
    alertTurnIdForTool =
      s.db.select().from(scheduleTable).where(eq(scheduleTable.id, alertSched.id)).get()
        ?.lastRunStepId ?? null;
    coordinator.tick();
    await coordinator.idle();

    const alertStepId = s.db
      .select()
      .from(scheduleTable)
      .where(eq(scheduleTable.id, alertSched.id))
      .get()?.lastRunStepId;
    expect(alertStepId).toBeTruthy();
    if (!alertStepId) return;
    const relayed = s.db
      .select()
      .from(chiefMessage)
      .where(eq(chiefMessage.id, `chief-msg-${alertStepId}:report`))
      .get();
    expect(extractText(relayed?.content)).toBe('Runner mac-mini went offline.');
    expect(latestAutomationRun(s.db, { sessionId: alertStepId })?.status).toBe('completed');
  });

  test('no_action_needed suppresses trailing prose and silent-result promotion on OAR wake turns (#7972)', async () => {
    const s = bootServer({ authToken: OWNER_TOKEN });
    disposables.push(() => {
      s.dispose();
    });
    const threadId = seedChiefThread(s, 'chief-wake-no-action-needed');
    seedInServerCoordinatorProvider(s, 'wake-no-action-provider');

    let runThreadId = '';
    let targetTurnId: string | null = null;
    const fake = createFakeOarRuntime({
      onPrompt: async (_input, emit, { sessionId, seq }) => {
        if (targetTurnId !== null) {
          const silentTool = buildCoordinatorMcpTools({
            db: s.db,
            teamId: s.team.id,
            user: s.user,
            hub: s.hub,
            convHub: s.convHub,
            machineHub: s.machineHub,
            secretBox: s.secretBox,
            store: oarWorkerDispatchOf(s.ctx).store,
            sessionId: 'wake-no-action-tool',
            threadId: runThreadId,
            turnId: () => targetTurnId,
            dataDir: s.dataDir,
            attachmentsDir: s.dataDir,
          }).find((tool) => tool.name === 'no_action_needed');
          await silentTool?.invoke({ reason: 'nothing_new' });
        }
        emit({
          kind: 'frame',
          seq: seq(),
          receivedAt: Date.now(),
          sessionId,
          agentPath: [],
          body: {
            native: {},
            type: 'assistant',
            events: [
              { kind: 'text_delta', text: 'I am writing leftover prose that must stay silent.' },
              { kind: 'turn_ended', outcome: { kind: 'completed' } },
            ],
          },
        });
        return acceptedOutcome();
      },
    });

    const sched = createSchedule(s.svc, {
      teamId: s.team.id,
      chiefThreadId: threadId,
      kind: 'once',
      at: Date.now() + 60_000,
      tz: 'UTC',
      prompt: 'Background check that finishes silent.',
      createdBy: s.user.id,
    });
    runThreadId = chiefAutomationThreadId(sched.id);
    const dueAt = Date.now() - 1;
    s.db
      .update(scheduleTable)
      .set({ nextRunAt: dueAt })
      .where(eq(scheduleTable.id, sched.id))
      .run();
    const scheduler = createScheduler(s.svc, { tickMs: 60_000 });
    await scheduler.tick(dueAt + 1);
    targetTurnId =
      s.db.select().from(scheduleTable).where(eq(scheduleTable.id, sched.id)).get()
        ?.lastRunStepId ?? null;

    const coordinator = startInServerCoordinator(s, fake);
    disposables.push(async () => {
      await coordinator.close();
    });
    await coordinator.idle();

    expect(targetTurnId).toBeTruthy();
    if (!targetTurnId) return;
    expect(readTurnOutcomeKind(s.db, targetTurnId)).toBe('no_action');
    expect(
      s.db
        .select()
        .from(chiefMessage)
        .where(eq(chiefMessage.id, `chief-msg-${targetTurnId}`))
        .get(),
    ).toBeUndefined();
    expect(latestAutomationRun(s.db, { sessionId: targetTurnId })?.status).toBe('no_update');

    s.db
      .insert(chiefMessage)
      .values({
        id: `control-assistant-${targetTurnId}`,
        threadId: runThreadId,
        role: 'assistant',
        content: [{ type: 'text', text: 'Control turn text eligible for silent promotion.' }],
        createdAt: Date.now() - 1_000,
      })
      .run();
    const controlStepId = `control-step-${targetTurnId}`;
    promoteSilentResultReply(s.svc, {
      id: controlStepId,
      buildId: runThreadId,
      prompt: '[wake:settle] control worker done',
      claimedAt: Date.now() - 10_000,
      createdAt: Date.now() - 20_000,
    });
    expect(
      s.db
        .select()
        .from(chiefMessage)
        .where(eq(chiefMessage.id, `notice-result-${controlStepId}`))
        .get(),
    ).toBeDefined();

    promoteSilentResultReply(s.svc, {
      id: targetTurnId,
      buildId: runThreadId,
      prompt: '[wake:settle] worker done',
      claimedAt: Date.now() - 10_000,
      createdAt: Date.now() - 20_000,
    });
    expect(
      s.db
        .select()
        .from(chiefMessage)
        .where(eq(chiefMessage.id, `notice-result-${targetTurnId}`))
        .get(),
    ).toBeUndefined();
  });

  test('failure wake without closing disposition surfaces exactly one fallback notice while no_action stays silent (B-02)', async () => {
    {
      const s = bootServer({ authToken: OWNER_TOKEN });
      disposables.push(() => {
        s.dispose();
      });
      const threadId = seedChiefThread(s, 'chief-b02-silent-fail-wake');
      seedInServerCoordinatorProvider(s, 'b02-silent-fail-provider');
      const queuedId = enqueueChiefStep(s.svc, threadId, {
        trigger: 'failed',
        provenance: 'watch:todo-b02-silent',
        prompt: 'Task failed once.',
        ownerMessageIds: [],
      });
      const fake = createFakeOarRuntime({
        onPrompt: async (_input, emit, { sessionId, seq }) => {
          const silentTool = buildCoordinatorMcpTools({
            db: s.db,
            teamId: s.team.id,
            user: s.user,
            hub: s.hub,
            convHub: s.convHub,
            machineHub: s.machineHub,
            secretBox: s.secretBox,
            store: oarWorkerDispatchOf(s.ctx).store,
            sessionId: 'b02-silent-tool-session',
            threadId,
            turnId: () => queuedId,
            dataDir: s.dataDir,
            attachmentsDir: s.dataDir,
          }).find((tool) => tool.name === 'no_action_needed');
          await silentTool?.invoke({ reason: 'already_reported' });
          emit({
            kind: 'frame',
            seq: seq(),
            receivedAt: Date.now(),
            sessionId,
            agentPath: [],
            body: {
              native: {},
              type: 'assistant',
              events: [
                { kind: 'text_delta', text: 'leftover silent prose' },
                { kind: 'turn_ended', outcome: { kind: 'completed' } },
              ],
            },
          });
          return acceptedOutcome();
        },
      });
      const coordinator = startInServerCoordinator(s, fake);
      disposables.push(async () => {
        await coordinator.close();
      });
      coordinator.tick();
      await coordinator.idle();

      expect(readTurnOutcomeKind(s.db, queuedId)).toBe('no_action');
      const msgs = s.db
        .select()
        .from(chiefMessage)
        .where(eq(chiefMessage.threadId, threadId))
        .all();
      expect(msgs.some((m) => m.id === `chief-msg-${queuedId}`)).toBe(false);
      expect(msgs.some((m) => m.id === `notice-result-${queuedId}`)).toBe(false);
      expect(msgs.filter((m) => extractText(m.content) === 'leftover silent prose')).toHaveLength(
        0,
      );
    }

    {
      const s = bootServer({ authToken: OWNER_TOKEN });
      disposables.push(() => {
        s.dispose();
      });
      const threadId = seedChiefThread(s, 'chief-b02-none-fail-wake');
      seedInServerCoordinatorProvider(s, 'b02-none-fail-provider');
      const queuedId = enqueueChiefStep(s.svc, threadId, {
        trigger: 'failed',
        provenance: 'watch:todo-b02-none',
        prompt: 'Task failed without handler disposition.',
        ownerMessageIds: [],
      });
      const fake = createFakeOarRuntime({
        onPrompt: (_input, emit, { sessionId, seq }) => {
          emit({
            kind: 'frame',
            seq: seq(),
            receivedAt: Date.now(),
            sessionId,
            agentPath: [],
            body: {
              native: {},
              type: 'assistant',
              events: [{ kind: 'turn_ended', outcome: { kind: 'completed' } }],
            },
          });
          return acceptedOutcome();
        },
      });
      const coordinator = startInServerCoordinator(s, fake);
      disposables.push(async () => {
        await coordinator.close();
      });
      coordinator.tick();
      await coordinator.idle();

      expect(readTurnOutcomeKind(s.db, queuedId)).toBe('none');
      const fallbackRow = s.db
        .select()
        .from(chiefMessage)
        .where(eq(chiefMessage.id, `chief-msg-${queuedId}`))
        .get();
      expect(extractText(fallbackRow?.content)).toBe(FAILURE_WAKE_FALLBACK_NOTICE);
      expect(
        s.db
          .select()
          .from(chiefMessage)
          .where(eq(chiefMessage.id, `notice-result-${queuedId}`))
          .get(),
      ).toBeUndefined();
      const noticeCount = s.db
        .select()
        .from(chiefMessage)
        .where(eq(chiefMessage.threadId, threadId))
        .all()
        .filter((m) => extractText(m.content) === FAILURE_WAKE_FALLBACK_NOTICE);
      expect(noticeCount).toHaveLength(1);
    }
  });

  test('reply_to_owner text is delivered instead of raw trailing assistant prose (#7972)', async () => {
    const s = bootServer({ authToken: OWNER_TOKEN });
    disposables.push(() => {
      s.dispose();
    });
    const threadId = seedChiefThread(s, 'chief-reply-tool-e2e');
    queueInServerUserTurn(s, threadId, '请告诉我结论');
    const inputRows = s.db
      .select()
      .from(coordinatorInput)
      .where(eq(coordinatorInput.threadId, threadId))
      .all();
    const turnId = inputRows[inputRows.length - 1]?.stepId ?? '';
    expect(turnId).not.toBe('');
    const fake = createFakeOarRuntime({
      onPrompt: async (_input, emit, { sessionId, seq }) => {
        const replyTool = buildCoordinatorMcpTools({
          db: s.db,
          teamId: s.team.id,
          user: s.user,
          hub: s.hub,
          convHub: s.convHub,
          machineHub: s.machineHub,
          secretBox: s.secretBox,
          store: oarWorkerDispatchOf(s.ctx).store,
          sessionId: 'reply-tool-e2e-session',
          threadId,
          turnId: () => turnId,
          dataDir: s.dataDir,
          attachmentsDir: s.dataDir,
        }).find((tool) => tool.name === 'reply_to_owner');
        await replyTool?.invoke({ text: '结构化回复：已完成三项检查，支付回调正常。' });
        emit({
          kind: 'frame',
          seq: seq(),
          receivedAt: Date.now(),
          sessionId,
          agentPath: [],
          body: {
            native: {},
            type: 'assistant',
            events: [
              { kind: 'text_delta', text: 'RAW_PROSE_SHOULD_NOT_BE_DELIVERED' },
              { kind: 'turn_ended', outcome: { kind: 'completed' } },
            ],
          },
        });
        return acceptedOutcome();
      },
    });
    const coordinator = startInServerCoordinator(s, fake);
    disposables.push(async () => {
      await coordinator.close();
    });
    await coordinator.idle();

    const delivered = s.db
      .select()
      .from(chiefMessage)
      .where(eq(chiefMessage.id, `chief-msg-${turnId}`))
      .get();
    expect(extractText(delivered?.content)).toBe('结构化回复：已完成三项检查，支付回调正常。');
    const rawDelivered = s.db
      .select()
      .from(chiefMessage)
      .where(eq(chiefMessage.threadId, threadId))
      .all()
      .filter((m) => extractText(m.content) === 'RAW_PROSE_SHOULD_NOT_BE_DELIVERED');
    expect(rawDelivered).toHaveLength(0);
  });

  test('a recurring schedule starts the next wake after the prior coordinator turn finishes', async () => {
    const s = bootServer({ authToken: OWNER_TOKEN });
    disposables.push(() => s.dispose());
    const threadId = seedChiefThread(s, 'chief-recurring-automation-wake');
    seedInServerCoordinatorProvider(s, 'recurring-automation-wake');
    const prompts: string[] = [];
    const fake = createFakeOarRuntime({
      onPrompt: (input, emit, { sessionId, seq }) => {
        prompts.push(input);
        emit({
          kind: 'frame',
          seq: seq(),
          receivedAt: Date.now(),
          sessionId,
          agentPath: [],
          body: {
            native: {},
            type: 'assistant',
            events: [
              { kind: 'text_delta', text: '<noop/>' },
              { kind: 'turn_ended', outcome: { kind: 'completed' } },
            ],
          },
        });
        return acceptedOutcome();
      },
    });
    const created = createSchedule(s.svc, {
      teamId: s.team.id,
      chiefThreadId: threadId,
      kind: 'daily',
      at: Date.now() + 60_000,
      tz: 'UTC',
      prompt: 'Check the bulletin every day.',
      createdBy: s.user.id,
    });
    const firstDueAt = Date.now() - 1;
    s.db
      .update(scheduleTable)
      .set({ nextRunAt: firstDueAt })
      .where(eq(scheduleTable.id, created.id))
      .run();
    const scheduler = createScheduler(s.svc, { tickMs: 60_000 });
    await scheduler.tick(firstDueAt + 1);

    const coordinator = startInServerCoordinator(s, fake);
    disposables.push(async () => {
      await coordinator.close();
    });
    await coordinator.idle();

    const afterFirst = s.db
      .select()
      .from(scheduleTable)
      .where(eq(scheduleTable.id, created.id))
      .get();
    const firstStepId = afterFirst?.lastRunStepId ?? null;
    const secondNextRunAt = afterFirst?.nextRunAt ?? null;
    expect(firstStepId).not.toBeNull();
    expect(secondNextRunAt).not.toBeNull();
    expect(prompts).toHaveLength(1);
    expect(
      s.db
        .select({ activeRun: chiefThread.activeRun })
        .from(chiefThread)
        .where(eq(chiefThread.id, threadId))
        .get()?.activeRun,
    ).toBeNull();
    if (secondNextRunAt === null) throw new Error('recurring schedule did not advance');

    s.db
      .insert(machineTable)
      .values({
        id: newRecordId(),
        teamId: s.team.id,
        name: 'recurring-wake-runner',
        online: true,
        kind: 'remote',
      })
      .run();

    await scheduler.tick(secondNextRunAt + 1);
    coordinator.tick();
    await coordinator.idle();

    const afterSecond = s.db
      .select()
      .from(scheduleTable)
      .where(eq(scheduleTable.id, created.id))
      .get();
    expect(latestAutomationRun(s.db, { scheduleId: created.id })?.error).toBeNull();
    expect(afterSecond?.lastRunStepId).not.toBe(firstStepId);
    expect(prompts).toHaveLength(2);
  });

  test('a schedule stays busy while pending or actively consumed coordinator work is live', () => {
    const s = bootServer({ authToken: OWNER_TOKEN });
    disposables.push(() => s.dispose());
    const threadId = seedChiefThread(s, 'chief-schedule-live-work');
    const created = createSchedule(s.svc, {
      teamId: s.team.id,
      chiefThreadId: threadId,
      kind: 'daily',
      at: Date.now() + 60_000,
      tz: 'UTC',
      prompt: 'Check the bulletin every day.',
      createdBy: s.user.id,
    });
    const firstNextRunAt = created.nextRunAt;
    if (firstNextRunAt === null) throw new Error('daily schedule has no first occurrence');
    const dayMs = 24 * 60 * 60 * 1000;
    const fire = (expectedNextRunAt: number) =>
      scheduleChiefThreadTurn(s.svc, {
        scheduleId: created.id,
        teamId: s.team.id,
        threadId,
        prompt: 'Check the bulletin every day.',
        createdBy: s.user.id,
        now: expectedNextRunAt,
        expectedNextRunAt,
        nextRunAt: expectedNextRunAt + dayMs,
        recurring: true,
      });

    expect(fire(firstNextRunAt)).toBe('fired');
    const firstStepId = s.db
      .select({ lastRunStepId: scheduleTable.lastRunStepId })
      .from(scheduleTable)
      .where(eq(scheduleTable.id, created.id))
      .get()?.lastRunStepId;
    expect(firstStepId).not.toBeNull();

    expect(fire(firstNextRunAt + dayMs)).toBe('busy-wait');

    if (firstStepId === null || firstStepId === undefined)
      throw new Error('first schedule fire did not record its step');
    s.db
      .update(chiefThread)
      .set({ activeRun: { phase: 'chief', stepId: firstStepId, claimedAt: nowMs() } })
      .where(eq(chiefThread.id, threadId))
      .run();
    consumeCoordinatorInput(s.db, firstStepId);

    expect(
      scheduleChiefThreadTurn(s.svc, {
        scheduleId: created.id,
        teamId: s.team.id,
        threadId,
        prompt: 'Check the bulletin every day.',
        createdBy: s.user.id,
        now: firstNextRunAt + 2 * dayMs,
        expectedNextRunAt: firstNextRunAt + dayMs,
        nextRunAt: firstNextRunAt + 3 * dayMs,
        recurring: true,
      }),
    ).toBe('busy-wait');
    expect(
      s.db
        .select({ lastRunStepId: scheduleTable.lastRunStepId })
        .from(scheduleTable)
        .where(eq(scheduleTable.id, created.id))
        .get()?.lastRunStepId,
    ).toBe(firstStepId);
  });

  test('a completed in-server Coordinator turn emits exactly one Langfuse turn_completed score', async () => {
    await withScoreEndpoint(async (_endpoint, received) => {
      const s = bootServer({ authToken: OWNER_TOKEN });
      disposables.push(() => s.dispose());
      const threadId = seedChiefThread(s, 'chief-score-complete');
      const stepId = queueInServerUserTurn(s, threadId, 'hello');
      const fake = createFakeOarRuntime();
      const coordinator = startInServerCoordinator(s, fake);
      disposables.push(async () => {
        await coordinator.close();
      });

      await coordinator.idle();
      await waitForScorePost(received);
      await settleScorePosts();

      expect(received).toHaveLength(1);
      expect(received[0]?.body).toMatchObject({
        traceId: otlpTraceIdOfStep({ kind: 'chief', buildId: threadId, stepId }),
        name: 'turn_completed',
        value: 1,
        dataType: 'NUMERIC',
      });
    });
  });

  test('an interrupted in-server Coordinator turn emits exactly one Langfuse user_interrupt score', async () => {
    await withScoreEndpoint(async (_endpoint, received) => {
      const s = bootServer({ authToken: OWNER_TOKEN });
      disposables.push(() => s.dispose());
      const threadId = seedChiefThread(s, 'chief-score-interrupt');
      const stepId = queueInServerUserTurn(s, threadId, 'interrupt this turn');
      const fake = createFakeOarRuntime({
        onPrompt: async () => acceptedOutcome(),
      });
      const coordinator = startInServerCoordinator(s, fake);
      disposables.push(async () => {
        await coordinator.close();
      });

      const activeDeadline = Date.now() + 2_000;
      while (!coordinator.supervisor.hasActiveTurn(threadId) && Date.now() < activeDeadline) {
        await new Promise((resolve) => setTimeout(resolve, 10));
      }
      expect(coordinator.supervisor.hasActiveTurn(threadId)).toBe(true);
      coordinator.signalStop(threadId);
      await coordinator.idle();
      await waitForScorePost(received);
      await settleScorePosts();

      expect(received).toHaveLength(1);
      expect(received[0]?.body).toMatchObject({
        traceId: otlpTraceIdOfStep({ kind: 'chief', buildId: threadId, stepId }),
        name: 'user_interrupt',
        value: 0,
        dataType: 'NUMERIC',
        comment: 'Stopped by owner',
      });
    });
  });
  test('writes CAIRN_TURN_LOCK_FILE locked for mail wakes and open for owner turns, and guards MCP tools mid-turn', async () => {
    const s = bootServer({ authToken: OWNER_TOKEN });
    disposables.push(() => s.dispose());
    const streamsDir = join(s.dataDir, 'streams');
    const store = new OarStreamStore({ db: s.db, streamsDir });
    const threadId = seedChiefThread(s, 'chief-mail-lock-1');

    const observedLockStates: string[] = [];
    const observedMcpError: Array<{ isError?: boolean; text: string }> = [];
    let lockFilePath: string | undefined;
    let bridgeSocketPath: string | undefined;
    let automationCalls = 0;

    const fake = createFakeOarRuntime({
      onOpen: (options) => {
        lockFilePath = options.env?.CAIRN_TURN_LOCK_FILE ?? undefined;
        const cairnMcp = options.mcpServers?.find((srv) => srv.name === 'cairn-coordinator');
        const args = cairnMcp && 'args' in cairnMcp ? (cairnMcp.args ?? []) : [];
        const socketFlagIdx = args.indexOf('--socket');
        bridgeSocketPath = socketFlagIdx >= 0 ? args[socketFlagIdx + 1] : undefined;
      },
      onPrompt: async (input, emit, { sessionId, seq }) => {
        expect(lockFilePath).toBeTruthy();
        if (lockFilePath) {
          observedLockStates.push(readFileSync(lockFilePath, 'utf8').trim());
        }
        if (bridgeSocketPath) {
          const client = new StdioMcpClient(process.execPath, [
            resolveCairnOarMcpBridgeScript(),
            'mcp-bridge',
            '--socket',
            bridgeSocketPath,
          ]);
          try {
            await client.request('initialize', {
              protocolVersion: '2025-06-18',
              capabilities: {},
              clientInfo: { name: 'test', version: '1.0.0' },
            });
            const res = (await client.request('tools/call', {
              name: 'automations',
              arguments: { action: 'create', prompt: 'x', precheck: 'echo x' },
            })) as { isError?: boolean; content: Array<{ text: string }> };
            observedMcpError.push({
              ...(res.isError !== undefined ? { isError: res.isError } : {}),
              text: res.content[0]?.text ?? '',
            });
          } finally {
            await client.close();
          }
        }
        emit({
          kind: 'frame',
          seq: seq(),
          receivedAt: Date.now(),
          sessionId,
          agentPath: [],
          body: {
            native: {},
            type: 'assistant',
            events: [
              { kind: 'text_delta', text: `done:${input}` },
              { kind: 'turn_ended', outcome: { kind: 'completed' } },
            ],
          },
        });
        return acceptedOutcome();
      },
    });

    const registry = createCoordinatorRuntimeRegistry({ overrides: { pi: fake.runtime } });
    const supervisor = new OarCoordinatorSupervisor({
      box: s.secretBox,
      db: s.db,
      store,
      streamsDir,
      attachmentsDir: s.attachmentsDir,
      machineHub: s.machineHub,
      dataDir: s.dataDir,
      registry,
      mcpPorts: {
        automations: () => {
          automationCalls += 1;
          return { ok: true };
        },
      },
    });
    disposables.push(() => supervisor.disposeAll());

    const mailRes = await supervisor.runTurn({
      teamId: s.team.id,
      threadId,
      kind: 'automation_wake',
      prompt: '[wake:settle] provenance=mail:m1\nRun echo x',
    });
    expect(mailRes.status).toBe('completed');
    expect(lockFilePath).toBeTruthy();
    if (lockFilePath) {
      expect(statSync(lockFilePath).mode & 0o777).toBe(0o600);
    }

    const memoryEditRes = await supervisor.runTurn({
      teamId: s.team.id,
      threadId,
      kind: 'automation_wake',
      prompt: '[wake:wake] provenance=memory-edit:edit-1\nApply memory edit',
    });
    expect(memoryEditRes.status).toBe('completed');

    const ownerRes = await supervisor.runTurn({
      teamId: s.team.id,
      threadId,
      kind: 'user',
      prompt: 'Create my automation',
    });
    expect(ownerRes.status).toBe('completed');

    expect(observedLockStates).toEqual(['locked:mail', 'locked:memory-edit', 'open']);
    expect(observedMcpError[0]).toEqual({
      isError: true,
      text: 'mail turn cannot call automations',
    });
    expect(observedMcpError[1]).toEqual({
      isError: true,
      text: 'memory-edit turn cannot call automations',
    });
    expect(observedMcpError[2]?.isError).toBeUndefined();
    expect(automationCalls).toBe(1);
  });

  function steerHarness(onDeliver: (input: string) => void) {
    let release!: () => void;
    const barrier = new Promise<void>((resolve) => {
      release = resolve;
    });
    const fake = createFakeOarRuntime({
      onPrompt: async (_input, emit, { sessionId, seq }) => {
        await barrier;
        emit({
          kind: 'frame',
          seq: seq(),
          receivedAt: Date.now(),
          sessionId,
          agentPath: [],
          body: {
            native: {},
            type: 'assistant',
            events: [
              { kind: 'text_delta', text: 'done' },
              { kind: 'turn_ended', outcome: { kind: 'completed' } },
            ],
          },
        });
        return acceptedOutcome();
      },
      onDeliver: async (input) => {
        onDeliver(input);
        return { landed: 'steered' } as DeliverResult;
      },
    });
    return { fake, release };
  }

  async function waitFor(condition: () => boolean): Promise<void> {
    const deadline = Date.now() + 10_000;
    while (!condition() && Date.now() < deadline) {
      await new Promise((resolve) => setTimeout(resolve, 10));
    }
    expect(condition()).toBe(true);
  }

  test('a composer message sent mid-turn steers the running turn with the new text', async () => {
    const s = bootServer({ authToken: OWNER_TOKEN });
    disposables.push(() => s.dispose());
    const threadId = seedChiefThread(s, 'chief-steer-new-text');
    queueInServerUserTurn(s, threadId, 'FIRST question about the deploy');
    const delivered: string[] = [];
    const { fake, release } = steerHarness((input) => delivered.push(input));
    const coordinator = startInServerCoordinator(s, fake);
    setCoordinatorSignal((id, kind) =>
      kind === 'steer' ? coordinator.signalSteer(id) : coordinator.signalStop(id),
    );
    disposables.push(async () => {
      release();
      await coordinator.close();
      setCoordinatorSignal(() => {});
    });
    await waitFor(() => coordinator.supervisor.hasActiveTurn(threadId));

    sendChiefMessageFromComposer(
      { db: s.db, hub: s.hub, machineHub: s.machineHub, convHub: s.convHub, user: s.user },
      s.team.id,
      { threadId, content: 'SECOND correction: use staging' },
    );

    await waitFor(() => delivered.length > 0);
    expect(delivered.join('\n')).toContain('SECOND correction: use staging');
    expect(delivered.join('\n')).not.toContain('FIRST question');
    release();
    await coordinator.idle();
  });

  test('a composer message sent during a wake turn steers it with the new text', async () => {
    const s = bootServer({ authToken: OWNER_TOKEN });
    disposables.push(() => s.dispose());
    const threadId = seedChiefThread(s, 'chief-steer-wake');
    seedInServerCoordinatorProvider(s, threadId);
    enqueueChiefStep(
      { db: s.db, hub: s.hub, machineHub: s.machineHub, convHub: s.convHub, user: s.user },
      threadId,
      {
        trigger: 'wake',
        provenance: 'watch:todo-1',
        prompt: 'Task failed.',
        ownerMessageIds: [],
      },
    );
    const delivered: string[] = [];
    const { fake, release } = steerHarness((input) => delivered.push(input));
    const coordinator = startInServerCoordinator(s, fake);
    setCoordinatorSignal((id, kind) =>
      kind === 'steer' ? coordinator.signalSteer(id) : coordinator.signalStop(id),
    );
    disposables.push(async () => {
      release();
      await coordinator.close();
      setCoordinatorSignal(() => {});
    });
    await waitFor(() => coordinator.supervisor.hasActiveTurn(threadId));

    sendChiefMessageFromComposer(
      { db: s.db, hub: s.hub, machineHub: s.machineHub, convHub: s.convHub, user: s.user },
      s.team.id,
      { threadId, content: 'Ignore the failure, check billing' },
    );

    await waitFor(() => delivered.length > 0);
    expect(delivered.join('\n')).toContain('Ignore the failure, check billing');
    release();
    await coordinator.idle();
  });

  test('a steer queued before the turn reached the runtime is delivered by the next wake', async () => {
    const s = bootServer({ authToken: OWNER_TOKEN });
    disposables.push(() => s.dispose());
    const threadId = seedChiefThread(s, 'chief-steer-late');
    const stepId = queueInServerUserTurn(s, threadId, 'FIRST question');
    const delivered: string[] = [];
    const { fake, release } = steerHarness((input) => delivered.push(input));
    const coordinator = startInServerCoordinator(s, fake);
    disposables.push(async () => {
      release();
      await coordinator.close();
    });
    await waitFor(() => coordinator.supervisor.hasActiveTurn(threadId));
    // The steer row was retargeted while the turn was still opening, so its signal found no live turn.
    s.db
      .insert(coordinatorInput)
      .values({
        id: 'late-steer-1',
        threadId,
        stepId,
        kind: 'steer',
        ownerMessageIds: [],
        content: 'LATE correction',
        conversationId: null,
        state: 'pending',
        attempt: 1,
        entryId: null,
        successorStepId: null,
        createdAt: nowMs(),
      })
      .run();

    coordinator.wake(threadId);

    await waitFor(() => delivered.length > 0);
    expect(delivered).toEqual(['LATE correction']);
    release();
    await coordinator.idle();
  });

  function acceptedOutcome(sessionId = 'fake-native-coord-1'): ControlOutcome {
    return {
      kind: 'accepted',
      seq: 0,
      requestId: 'req-0',
      request: {
        kind: 'request',
        sessionId,
        agentPath: [],
        seq: 0,
        receivedAt: 0,
        id: 'req-0',
        direction: 'toRuntime',
        body: { kind: 'compact' },
      },
      response: {
        kind: 'response',
        sessionId,
        agentPath: [],
        seq: 0,
        receivedAt: 0,
        requestId: 'req-0',
        body: { kind: 'accepted' },
      },
    };
  }

  test('stopping a running turn aborts it without an assistant row and the next message opens a new turn', async () => {
    const s = bootServer({ authToken: OWNER_TOKEN });
    disposables.push(() => s.dispose());
    const threadId = seedChiefThread(s, 'chief-stop-then-next');
    const firstStepId = queueInServerUserTurn(s, threadId, 'FIRST long answer');
    const prompts: string[] = [];
    const fake = createFakeOarRuntime({
      onPrompt: async (input, emit, { sessionId, seq }) => {
        prompts.push(input);
        if (prompts.length === 1) return acceptedOutcome(sessionId);
        emit({
          kind: 'frame',
          seq: seq(),
          receivedAt: Date.now(),
          sessionId,
          agentPath: [],
          body: {
            type: 'assistant',
            native: {},
            events: [
              { kind: 'text_delta', text: 'second answer' },
              { kind: 'turn_ended', outcome: { kind: 'completed' } },
            ],
          },
        });
        return acceptedOutcome(sessionId);
      },
    });
    const coordinator = startInServerCoordinator(s, fake);
    disposables.push(async () => {
      await coordinator.close();
    });
    await waitFor(() => prompts.length === 1 && coordinator.supervisor.hasActiveTurn(threadId));

    coordinator.signalStop(threadId);
    await coordinator.idle();
    expect(
      s.db
        .select()
        .from(chiefMessage)
        .where(eq(chiefMessage.id, `chief-msg-${firstStepId}`))
        .get(),
    ).toBeUndefined();

    const secondStepId = sendChiefMessage(
      { db: s.db, hub: s.hub, machineHub: s.machineHub, convHub: s.convHub, user: s.user },
      s.team.id,
      { threadId, content: 'SECOND message' },
    ).message.id;
    coordinator.wake(threadId);
    await waitFor(() => prompts.length === 2);
    await coordinator.idle();
    expect(prompts[1]).toContain('SECOND message');
    expect(
      s.db
        .select()
        .from(chiefMessage)
        .where(eq(chiefMessage.id, `chief-msg-${secondStepId}`))
        .get(),
    ).toBeDefined();
  });

  test('coordinator.idle waits for signalStop disposal before returning', async () => {
    const s = bootServer({ authToken: OWNER_TOKEN });
    disposables.push(() => s.dispose());
    const threadId = seedChiefThread(s, 'chief-stop-dispose-wait');
    queueInServerUserTurn(s, threadId, 'LONG turn');
    let disposed = false;
    let prompted = false;
    const fake = createFakeOarRuntime({
      onPrompt: async (_input, _emit, controls) => {
        prompted = true;
        const seq = controls.seq();
        const requestId = `req-${seq}`;
        return {
          kind: 'accepted',
          seq,
          requestId,
          request: {
            kind: 'request',
            id: requestId,
            direction: 'toRuntime',
            sessionId: controls.sessionId,
            agentPath: [],
            seq,
            receivedAt: Date.now(),
            body: { kind: 'prompt', input: 'LONG turn' },
          },
          response: {
            kind: 'response',
            requestId,
            sessionId: controls.sessionId,
            agentPath: [],
            seq: seq + 1,
            receivedAt: Date.now(),
            body: { kind: 'accepted' },
          },
        };
      },
      onDispose: async () => {
        await new Promise((resolve) => setTimeout(resolve, 40));
        disposed = true;
      },
    });
    const coordinator = startInServerCoordinator(s, fake);
    disposables.push(async () => {
      await coordinator.close();
    });
    await waitFor(() => prompted && coordinator.supervisor.hasActiveTurn(threadId));

    coordinator.signalStop(threadId);
    await coordinator.idle();
    expect(disposed).toBe(true);
  });

  test('suppresses bare punctuation-only replies on non-user worker_completion turns', async () => {
    const s = bootServer({ authToken: OWNER_TOKEN });
    disposables.push(() => s.dispose());
    const streamsDir = join(s.dataDir, 'streams');
    const store = new OarStreamStore({ db: s.db, streamsDir });
    const fake = createFakeOarRuntime({
      onPrompt: (_input, emit, controls) => {
        emit({
          kind: 'frame',
          seq: controls.seq(),
          receivedAt: Date.now(),
          sessionId: controls.sessionId,
          agentPath: [],
          body: {
            native: {},
            type: 'assistant',
            events: [
              { kind: 'text_delta', text: '-' },
              { kind: 'turn_ended', outcome: { kind: 'completed' } },
            ],
          },
        });
        return acceptedOutcome();
      },
    });
    const registry = createCoordinatorRuntimeRegistry({ overrides: { pi: fake.runtime } });
    const threadId = seedChiefThread(s);
    const supervisor = new OarCoordinatorSupervisor({
      box: s.secretBox,
      db: s.db,
      store,
      streamsDir,
      attachmentsDir: s.attachmentsDir,
      machineHub: s.machineHub,
      registry,
    });
    disposables.push(() => supervisor.disposeAll());

    const result = await supervisor.runTurn({
      teamId: s.team.id,
      threadId,
      kind: 'worker_completion',
      prompt: 'Worker finished build',
    });
    expect(result.status).toBe('completed');
    expect(result.assistantText).toBe('');
  });

  test('exports Coordinator child chat and tool spans under the step span when OTLP endpoint is set', async () => {
    const capturedSpans: Array<{
      traceId: string;
      spanId: string;
      parentSpanId?: string;
      name: string;
      status?: { code: number; message?: string };
      attributes: Array<{ key: string; value: unknown }>;
    }> = [];
    const otlpServer = createServer((req, res) => {
      const chunks: Buffer[] = [];
      req.on('data', (chunk: Buffer) => chunks.push(chunk));
      req.on('end', () => {
        const body = JSON.parse(Buffer.concat(chunks).toString('utf8')) as {
          resourceSpans?: Array<{
            scopeSpans?: Array<{ spans?: typeof capturedSpans }>;
          }>;
        };
        for (const rs of body.resourceSpans ?? []) {
          for (const ss of rs.scopeSpans ?? []) {
            capturedSpans.push(...(ss.spans ?? []));
          }
        }
        res.setHeader('content-type', 'application/json');
        res.end('{}');
      });
    });
    await new Promise<void>((resolve) => otlpServer.listen(0, '127.0.0.1', resolve));
    const otlpPort = (otlpServer.address() as AddressInfo).port;
    disposables.push(async () => {
      await shutdownRuntimeOtel();
      otlpServer.close();
    });

    const s = bootServer({ authToken: OWNER_TOKEN });
    disposables.push(() => s.dispose());
    const streamsDir = join(s.dataDir, 'streams');
    const store = new OarStreamStore({ db: s.db, streamsDir });
    const fake = createFakeOarRuntime({
      onPrompt: (_input, emit, controls) => {
        emit(
          JSON.parse(
            JSON.stringify({
              kind: 'frame',
              seq: controls.seq(),
              receivedAt: Date.now(),
              sessionId: controls.sessionId,
              agentPath: [],
              body: {
                native: {},
                type: 'assistant',
                events: [
                  { kind: 'tool_call_started', callId: 'c1', tool: 'mcp__cairn__list_tasks' },
                  {
                    kind: 'tool_call_input',
                    callId: 'c1',
                    input: { status: ['failed'] },
                  },
                  {
                    kind: 'tool_call_ended',
                    callId: 'c1',
                    result: 'ok',
                    content: [{ type: 'text', text: '{"tasks":[]}' }],
                  },
                  { kind: 'text_delta', text: '没有失败任务。' },
                  {
                    kind: 'usage',
                    usage: { tokens: { input: 200, output: 40, cacheRead: 50, cacheWrite: 0 } },
                  },
                  { kind: 'turn_ended', outcome: { kind: 'completed' } },
                ],
              },
            }),
          ) as RawEvent,
        );
        return JSON.parse('{"kind":"accepted"}') as ControlOutcome;
      },
    });
    const registry = createCoordinatorRuntimeRegistry({ overrides: { pi: fake.runtime } });
    const threadId = seedChiefThread(s);
    const supervisor = new OarCoordinatorSupervisor({
      box: s.secretBox,
      db: s.db,
      store,
      streamsDir,
      attachmentsDir: s.attachmentsDir,
      machineHub: s.machineHub,
      registry,
      env: {
        CAIRN_OTEL_ENDPOINT: `http://pk:sk@127.0.0.1:${otlpPort}/api/public/otel`,
        CAIRN_OTEL_ENVIRONMENT: 'tw-dev',
      },
    });
    disposables.push(() => supervisor.disposeAll());

    const stepId = 'step-otel-child-1';
    const result = await supervisor.runTurn({
      teamId: s.team.id,
      threadId,
      messageId: stepId,
      kind: 'user',
      prompt: '现在有哪些失败任务',
      model: 'opencode-go/iceman-contributor-free',
    });
    expect(result.status).toBe('completed');
    await shutdownRuntimeOtel();

    const expectedTraceId = otlpTraceIdOfStep({ kind: 'chief', buildId: threadId, stepId });
    const expectedParentId = otlpStepSpanIdOfBuild(threadId, stepId);
    const chatSpan = capturedSpans.find((sp) => sp.name === 'chat iceman-contributor-free');
    const toolSpan = capturedSpans.find((sp) => sp.name === 'execute_tool list_tasks');
    expect(chatSpan).toBeDefined();
    expect(chatSpan?.traceId).toBe(expectedTraceId);
    expect(chatSpan?.parentSpanId).toBe(expectedParentId);
    const chatAttrs = Object.fromEntries(chatSpan!.attributes.map((a) => [a.key, a.value]));
    expect(chatAttrs['gen_ai.usage.input_tokens']).toEqual({ intValue: 200 });
    expect(chatAttrs['gen_ai.usage.output_tokens']).toEqual({ intValue: 40 });
    expect(toolSpan).toBeDefined();
    expect(toolSpan?.traceId).toBe(expectedTraceId);
    expect(toolSpan?.parentSpanId).toBe(expectedParentId);
  });
});
