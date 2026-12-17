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
  SessionOptions,
} from '@cairn/oar-runtime';
import { RUNNER_PROTOCOL_VERSION } from '@cairn/shared';
import { otlpStepSpanIdOfBuild, otlpTraceIdOfStep } from '@cairn/shared/otel';
import { eq } from 'drizzle-orm';
import { afterEach, describe, expect, test, vi } from 'vitest';
import { startCoordinator } from '../src/coordinator/index.js';
import {
  chief,
  chiefMessage,
  chiefThread,
  coordinatorInput,
  designVersion,
  machine as machineTable,
  notification,
  project,
  provider as providerTable,
  schedule as scheduleTable,
  session as sessionTable,
  team as teamTable,
  todo as todoTable,
} from '../src/db/schema.js';
import { sha256Hex } from '../src/lib/crypto.js';
import { newRecordId, nowMs } from '../src/lib/ids.js';
import { createOarStreamRoutes } from '../src/routes-oar-streams.js';
import { flushRuntimeOtel, shutdownRuntimeOtel } from '../src/runtime-otel.js';
import { latestAutomationRun } from '../src/services/automation-pipeline.js';
import {
  enqueueChiefStep,
  extractText,
  scheduleChiefThreadTurn,
  sendChiefMessage,
  sendChiefMessageFromComposer,
} from '../src/services/chief.js';
import { consumeCoordinatorInput } from '../src/services/coordinator-inputs.js';
import { setCoordinatorSignal } from '../src/services/coordinator-signal.js';
import { acceptMachineToolResult } from '../src/services/machine-tool-calls.js';
import {
  buildCoordinatorMcpTools,
  COORDINATOR_ALWAYS_LOAD_TOOL_NAMES,
  COORDINATOR_CORE_TOOL_NAMES,
  mountCoordinatorMcpServers,
  resolveCairnOarMcpBridgeScript,
} from '../src/services/oar-coordinator-mcp.js';
import {
  createCoordinatorLifecycleStore,
  createCoordinatorRuntimeRegistry,
  openCoordinatorOarSession,
} from '../src/services/oar-coordinator-runtime.js';
import {
  OarCoordinatorSupervisor,
  runNoToolsOarTurn,
} from '../src/services/oar-coordinator-supervisor.js';
import { OarStreamStore } from '../src/services/oar-stream-store.js';
import { disposeWarmWorkersWithoutRunner } from '../src/services/oar-worker-dispatch.js';
import { ProviderCredentialStateMachine } from '../src/services/provider-state-machine.js';
import { sweepOfflineRunners } from '../src/services/runner-offline.js';
import { createScheduler } from '../src/services/scheduler.js';
import { createSchedule } from '../src/services/schedules.js';
import { bootServer, insertMachine, seedRoute, type TestServer } from './helpers.js';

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

function createFakeOarRuntime(opts: FakeRuntimeOptions = {}): {
  runtime: Runtime;
  openedOptions: SessionOptions[];
  disposedCount: () => number;
  reopenedIds: string[];
} {
  const openedOptions: SessionOptions[] = [];
  const reopenedIds: string[] = [];
  let disposed = 0;

  const runtime = {
    async installation() {
      return { kind: 'available', version: '1.0.0-fake' } as unknown as AvailableInstallation;
    },
    async session(_installation: AvailableInstallation, options: SessionOptions) {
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

      return {
        id: sessionId,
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
            } as unknown as RawEvent);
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
              type: 'assistant',
              events: [
                { kind: 'text_delta', text: `ack:${input}` },
                { kind: 'turn_ended', outcome: { kind: 'completed' } },
              ],
            },
          } as unknown as RawEvent);
          return { kind: 'accepted' } as unknown as ControlOutcome;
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
              type: 'user',
              events: [{ kind: 'user_message', text: input }],
            },
          } as unknown as RawEvent);
          return { landed: 'steered' } as DeliverResult;
        },
        async dispose() {
          await opts.onDispose?.();
          disposed += 1;
        },
      };
    },
  } as unknown as Runtime;

  return {
    runtime,
    openedOptions,
    disposedCount: () => disposed,
    reopenedIds,
  };
}

function machineToken(s: TestServer, machineId: string): string {
  const token = `machine-token-${machineId}`;
  s.db
    .update(machineTable)
    .set({ tokenHash: sha256Hex(token) })
    .where(eq(machineTable.id, machineId))
    .run();
  return token;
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
  test('opens local coordinator session, injects appendSystemPrompt, persists stream records (kind=coordinator, machineId=null), and runs no-tools turn', async () => {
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
    expect(wakeResult.assistantText).toContain('<noop/>');

    const noTools = await runNoToolsOarTurn({
      prompt: 'Consolidate nightly memory',
      runtimeOverride: fake.runtime,
    });
    expect(noTools.status).toBe('completed');
    expect(noTools.assistantText).toBe('ack:Consolidate nightly memory');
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
    for (const alwaysName of COORDINATOR_ALWAYS_LOAD_TOOL_NAMES) {
      expect(names).toContain(alwaysName);
    }
    expect(names).toContain('mcp_search_tools');
    expect(names).toContain('mcp_call_tool');
    expect(names).not.toContain('machine_browser_navigate');
    expect(names).not.toContain('archive_todos');
    expect(names).not.toContain('cua_driver');
    expect(names).not.toContain('agent_browser');
    const mountedNames = mount.tools.map((t) => t.name);
    for (const coreName of COORDINATOR_CORE_TOOL_NAMES) {
      expect(mountedNames).toContain(coreName);
    }
    expect(mountedNames).toContain('machine_browser_navigate');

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

    const machineToolPromise = callTool('machine_browser_navigate', {
      machine: 'runner-coord-mcp-1',
      url: 'https://example.com',
    });
    await vi.waitFor(() => {
      expect(
        sentEvents.some(
          ({ machineId: target, event }) => target === machineId && event.type === 'machine.tool',
        ),
      ).toBe(true);
    });
    const machineToolEvent = sentEvents.find(
      ({ machineId: target, event }) => target === machineId && event.type === 'machine.tool',
    )?.event;
    if (
      machineToolEvent?.type !== 'machine.tool' ||
      typeof machineToolEvent.requestId !== 'string'
    ) {
      throw new Error('missing machine.tool event');
    }
    expect(
      acceptMachineToolResult(machineHub as never, machineId, machineToolEvent.requestId, {
        connectionId: 'conn-coord-mcp',
        result: { ok: true, text: 'opened example.com' },
      }),
    ).toBe(true);
    await expect(machineToolPromise).resolves.toEqual({ text: 'opened example.com' });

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

    // 8. attach_file -> thread-scoped Artifact v1 and v2
    const v1 = await callTool('attach_file', {
      fileName: 'architecture.md',
      contentBase64: Buffer.from('# Architecture v1').toString('base64'),
      caption: 'Arch v1',
    });
    expect(v1.id).toBeTruthy();
    const v2 = await callTool('attach_file', {
      fileName: 'architecture.md',
      contentBase64: Buffer.from('# Architecture v2').toString('base64'),
      caption: 'Arch v2',
    });
    expect(v2.id).toBeTruthy();

    const versions = s.db
      .select()
      .from(designVersion)
      .where(eq(designVersion.scopeKey, 'thread:thread-mcp-1'))
      .all();
    expect(versions.map((v) => v.seq)).toEqual([1, 2]);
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

  test('routes-chief.ts controls (stop, rewind) drive OarCoordinatorSupervisor', async () => {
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
            type: 'assistant',
            events: [
              { kind: 'text_delta', text: `done:${input}` },
              { kind: 'turn_ended', outcome: { kind: 'completed' } },
            ],
          },
        } as unknown as RawEvent);
        return { kind: 'accepted' } as unknown as ControlOutcome;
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

    // Rewind via POST /rewind route
    const rewindRes = await s.app.request(
      `/api/teams/${s.team.id}/chief/threads/${threadId}/rewind`,
      {
        method: 'POST',
        headers: { authorization: `Bearer ${OWNER_TOKEN}`, 'content-type': 'application/json' },
        body: JSON.stringify({ messageId: msgAnchorId }),
      },
    );
    expect(rewindRes.status).toBe(200);
    const rewindBody = (await rewindRes.json()) as { deletedCount: number };
    expect(rewindBody.deletedCount).toBe(0);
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
            type: 'turn_ended',
            events: [
              {
                kind: 'turn_ended',
                outcome:
                  mode === 'tos'
                    ? {
                        kind: 'failed',
                        failure: 'auth',
                        credential: 'rejected',
                        status: 403,
                        reason: 'TOS_VIOLATION: credential revoked',
                        appealUrl: 'https://example.com/appeal',
                      }
                    : {
                        kind: 'failed',
                        failure: 'provider',
                        status: 404,
                        reason: 'model_not_found',
                      },
              },
            ],
          },
        } as unknown as RawEvent);
        return { kind: 'accepted' } as unknown as ControlOutcome;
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
            type: 'assistant',
            events: [
              { kind: 'text_delta', text: 'ok' },
              { kind: 'turn_ended', outcome: { kind: 'completed' } },
            ],
          },
        } as unknown as RawEvent);
        return { kind: 'accepted' } as unknown as ControlOutcome;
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
            type: 'assistant',
            events: [
              { kind: 'text_delta', text: 'ok' },
              { kind: 'turn_ended', outcome: { kind: 'completed' } },
            ],
          },
        } as unknown as RawEvent);
        return { kind: 'accepted' } as unknown as ControlOutcome;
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

    insertMachine(s, {
      name: 'newly-added-runner',
      capabilities: {
        mcpServers: [],
        skills: [],
        machineTools: [
          {
            name: 'click',
            ready: true,
            description: 'Click at coordinates',
            inputSchema: { type: 'object', properties: {} },
          },
        ],
      },
    });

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
    expect(prompts[2]).toContain('[Tools updated]');
    expect(prompts[2]).toContain('machine_click');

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

    const { executeMemoryWriteTool } = await import('../src/services/memory-tools-vnext.js');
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
          body: { type: 'text_delta', events: [{ kind: 'text_delta', text: 'ok' }] },
        } as unknown as RawEvent);
        emit({
          kind: 'frame',
          seq: seq(),
          receivedAt: Date.now(),
          sessionId,
          agentPath: [],
          body: {
            type: 'turn_ended',
            events: [{ kind: 'turn_ended', outcome: { kind: 'completed' } }],
          },
        } as unknown as RawEvent);
        return { kind: 'accepted' } as unknown as ControlOutcome;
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

  test('attach_file accepts UTF-8 HTML content inline and rejects foreign-team threadId', async () => {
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
    const published: Array<{ threadId: string; id: string }> = [];
    const convHub = {
      publishMessage: (tid: string, row: { id: string }) => {
        published.push({ threadId: tid, id: row.id });
      },
    } as never;

    const foreignTeamId = 'team-foreign-s7';
    const foreignChiefId = 'chief-foreign-s7';
    const foreignThreadId = 'chief-foreign-thread-s7';
    const now = nowMs();
    s.db.insert(teamTable).values({ id: foreignTeamId, name: 'Foreign', createdAt: now }).run();
    s.db
      .insert(chief)
      .values({ id: foreignChiefId, userId: s.user.id, teamId: foreignTeamId, createdAt: now })
      .run();
    s.db
      .insert(chiefThread)
      .values({
        id: foreignThreadId,
        chiefId: foreignChiefId,
        userId: s.user.id,
        teamId: foreignTeamId,
        title: 'Foreign',
        sessionRuntime: 'pi',
        sessionId: '',
        sessionOpenedAt: now,
        createdAt: now,
        updatedAt: now,
      })
      .run();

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
      convHub,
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

    // 1. UTF-8 .html attach_file persists inline chief_message + design_version
    const htmlRes = (await client.request('tools/call', {
      name: 'attach_file',
      arguments: {
        fileName: 'prototype.html',
        content: '<!doctype html><html><body><h1>Hi</h1></body></html>',
        caption: 'UI Prototype',
      },
    })) as { isError?: boolean; content: Array<{ text: string }> };
    expect(htmlRes.isError, htmlRes.content[0]?.text).not.toBe(true);
    const htmlParsed = JSON.parse(htmlRes.content[0]?.text ?? '{}') as Record<string, unknown>;
    expect(htmlParsed.shownInline).toBe(true);
    expect(htmlParsed.versionSeq).toBe(1);
    const attachMsg = s.db
      .select()
      .from(chiefMessage)
      .where(eq(chiefMessage.id, `attach-${htmlParsed.id as string}`))
      .get();
    expect(attachMsg?.role).toBe('assistant');
    expect(attachMsg?.content).toBe(htmlParsed.token);
    expect(published).toContainEqual({ threadId, id: `attach-${htmlParsed.id as string}` });

    // 2. S7: foreign team threadId rejected
    const foreignRes = (await client.request('tools/call', {
      name: 'attach_file',
      arguments: {
        fileName: 'evil.html',
        content: '<html></html>',
        threadId: foreignThreadId,
      },
    })) as { isError?: boolean; content: Array<{ text: string }> };
    expect(foreignRes.isError).toBe(true);
    expect(foreignRes.content[0]?.text).toContain('not found');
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
    const fake = {
      async installation() {
        return { kind: 'available', version: '1.0.0-fake' } as unknown as AvailableInstallation;
      },
      async session(_installation: AvailableInstallation, options: SessionOptions) {
        openCount += 1;
        const isResumed = options.resume !== undefined;
        const nativeId = isResumed ? options.resume! : `fresh-native-${openCount}`;
        let nextSeq = 0;
        const observers = new Set<(record: RawEvent) => void>();
        return {
          id: nativeId,
          rawEvents(observer: (record: RawEvent) => void) {
            observers.add(observer);
            return () => observers.delete(observer);
          },
          async prompt(input: string): Promise<ControlOutcome> {
            promptsSeen.push(input);
            const seq = nextSeq++;
            const events = isResumed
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
                body: { type: 'assistant', events },
              } as unknown as RawEvent);
            }
            return { kind: 'accepted' } as unknown as ControlOutcome;
          },
          async deliver() {
            return { landed: 'steered' } as DeliverResult;
          },
          async dispose() {},
        };
      },
    } as unknown as Runtime;

    const openedOptions: SessionOptions[] = [];
    const wrappedFake = {
      ...fake,
      async session(inst: AvailableInstallation, options: SessionOptions) {
        openedOptions.push(options);
        return fake.session(inst, options);
      },
    } as unknown as Runtime;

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
    const runtime = {
      async installation() {
        return { kind: 'available', version: '1.0.0-fake' } as unknown as AvailableInstallation;
      },
      async session(_inst: AvailableInstallation, options: SessionOptions) {
        if (options.resume === 'old-cwd-native-id') {
          throw new Error('0 session(s) there for cwd /tmp/new-isolated-workspace');
        }
        let nextSeq = 0;
        const observers = new Set<(record: RawEvent) => void>();
        const emit = (r: RawEvent) => {
          for (const fn of observers) fn(r);
        };
        return {
          id: 'fresh-cwd-native-id',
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
            return { kind: 'accepted' as const };
          },
          async deliver() {
            return { kind: 'accepted' as const };
          },
          async abort() {},
          async dispose() {},
        };
      },
    } as unknown as Runtime;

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

  test('runNoToolsOarTurn ignores replayed opened/accepted responses and fails only on rejected/exited', async () => {
    const makeRuntime = (mode: 'opened-then-complete' | 'rejected') =>
      ({
        async installation() {
          return { kind: 'available', version: '1.0.0-fake' } as unknown as AvailableInstallation;
        },
        async session() {
          const observers = new Set<(record: RawEvent) => void>();
          return {
            id: `no-tools-${mode}`,
            rawEvents(fn: (record: RawEvent) => void) {
              observers.add(fn);
              // Replay initial opened response (seq 1 in real Pi rawEvents afterSeq: -1)
              fn({
                kind: 'response',
                seq: 1,
                receivedAt: Date.now(),
                sessionId: `no-tools-${mode}`,
                agentPath: [],
                requestId: 'open-1',
                body: { kind: 'opened', placement: 'in_process' },
              });
              return () => observers.delete(fn);
            },
            async prompt() {
              for (const fn of observers) {
                fn({
                  kind: 'response',
                  seq: 2,
                  receivedAt: Date.now(),
                  sessionId: `no-tools-${mode}`,
                  agentPath: [],
                  requestId: 'prompt-1',
                  body:
                    mode === 'rejected'
                      ? { kind: 'rejected', code: 'busy', reason: 'runtime busy' }
                      : { kind: 'accepted' },
                });
                if (mode === 'opened-then-complete') {
                  fn({
                    kind: 'frame',
                    seq: 3,
                    receivedAt: Date.now(),
                    sessionId: `no-tools-${mode}`,
                    agentPath: [],
                    body: {
                      type: 'assistant',
                      native: null,
                      events: [
                        { kind: 'text_delta', text: '["继续排查","查看日志"]' },
                        { kind: 'turn_ended', outcome: { kind: 'completed' } },
                      ],
                    },
                  });
                }
              }
              return mode === 'rejected'
                ? ({ kind: 'rejected', code: 'busy', reason: 'runtime busy' } as const)
                : ({ kind: 'accepted' } as const);
            },
            async deliver() {
              return { kind: 'accepted' as const };
            },
            async abort() {},
            async dispose() {},
          };
        },
      }) as unknown as Runtime;

    const ok = await runNoToolsOarTurn({
      prompt: 'test',
      runtimeOverride: makeRuntime('opened-then-complete'),
    });
    expect(ok.status).toBe('completed');
    expect(ok.assistantText).toBe('["继续排查","查看日志"]');

    const bad = await runNoToolsOarTurn({
      prompt: 'test',
      runtimeOverride: makeRuntime('rejected'),
    });
    expect(bad.status).toBe('failed');
    expect(bad.error).toContain('busy');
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
        mcpConfigPath: s.ctx.mcpConfigPath,
        convHub: s.convHub,
        githubFetch: s.ctx.githubFetch,
      },
      storageDir: join(s.dataDir, 'coordinator'),
      logger: { info: () => {}, warn: () => {}, error: () => {} },
      oarRegistry: createCoordinatorRuntimeRegistry({ overrides: { pi: fake.runtime } }),
      disableAutoSuggestions: true,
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
            type: 'assistant',
            events: [
              { kind: 'text_delta', text: '<noop/>' },
              { kind: 'turn_ended', outcome: { kind: 'completed' } },
            ],
          },
        } as unknown as RawEvent);
        return { kind: 'accepted' } as unknown as ControlOutcome;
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
    expect(prompts[0]).toContain('reply with exact `<noop/>`');
    expect(
      s.db
        .select()
        .from(chiefMessage)
        .where(eq(chiefMessage.threadId, threadId))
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
            type: 'assistant',
            events: [
              { kind: 'text_delta', text: '<noop/>' },
              { kind: 'turn_ended', outcome: { kind: 'completed' } },
            ],
          },
        } as unknown as RawEvent);
        return { kind: 'accepted' } as unknown as ControlOutcome;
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

    expect(fire(firstNextRunAt + dayMs)).toBe('busy-advanced');

    if (firstStepId === null || firstStepId === undefined)
      throw new Error('first schedule fire did not record its step');
    s.db
      .update(chiefThread)
      .set({ activeRun: { phase: 'chief', stepId: firstStepId, claimedAt: nowMs() } })
      .where(eq(chiefThread.id, threadId))
      .run();
    consumeCoordinatorInput(s.db, firstStepId);

    expect(fire(firstNextRunAt + 2 * dayMs)).toBe('busy-advanced');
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
        onPrompt: async () => ({ kind: 'accepted' }) as unknown as ControlOutcome,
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
        const cairnMcp = options.mcpServers?.find((srv) => srv.name === 'cairn');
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
            type: 'assistant',
            events: [
              { kind: 'text_delta', text: `done:${input}` },
              { kind: 'turn_ended', outcome: { kind: 'completed' } },
            ],
          },
        } as unknown as RawEvent);
        return { kind: 'accepted' } as unknown as ControlOutcome;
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

    const reportRes = await supervisor.runTurn({
      teamId: s.team.id,
      threadId,
      kind: 'worker_completion',
      prompt:
        '[wake:settle] provenance=report:todo-1\nReport todo=todo-1 build=build-1 attachment=att-1 thread=thread-1 origin=none\nGate todo=todo-1 build=build-1 phase=done attempt=0',
    });
    expect(reportRes.status).toBe('completed');

    const mixedReportRes = await supervisor.runTurn({
      teamId: s.team.id,
      threadId,
      kind: 'user',
      prompt:
        '[wake:settle] provenance=report:todo-1\nReport todo=todo-1 build=build-1 attachment=att-1 thread=thread-1 origin=none\nGate todo=todo-1 build=build-1 phase=done attempt=0',
      ownerMessageIds: ['owner-msg-1'],
    });
    expect(mixedReportRes.status).toBe('completed');

    const ownerRes = await supervisor.runTurn({
      teamId: s.team.id,
      threadId,
      kind: 'user',
      prompt: 'Create my automation',
    });
    expect(ownerRes.status).toBe('completed');

    expect(observedLockStates).toEqual([
      'locked:mail',
      'locked:memory-edit',
      'locked:report',
      'open',
      'open',
    ]);
    expect(observedMcpError[0]).toEqual({
      isError: true,
      text: 'mail turn cannot call automations',
    });
    expect(observedMcpError[1]).toEqual({
      isError: true,
      text: 'memory-edit turn cannot call automations',
    });
    expect(observedMcpError[2]).toEqual({
      isError: true,
      text: 'report turn cannot call automations',
    });
    expect(observedMcpError[3]?.isError).toBeUndefined();
    expect(observedMcpError[4]?.isError).toBeUndefined();
    expect(automationCalls).toBe(2);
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
            type: 'assistant',
            events: [
              { kind: 'text_delta', text: 'done' },
              { kind: 'turn_ended', outcome: { kind: 'completed' } },
            ],
          },
        } as unknown as RawEvent);
        return { kind: 'accepted' } as unknown as ControlOutcome;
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

  function acceptedOutcome(sessionId: string): ControlOutcome {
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
            type: 'assistant',
            events: [
              { kind: 'text_delta', text: '-' },
              { kind: 'turn_ended', outcome: { kind: 'completed' } },
            ],
          },
        } as unknown as RawEvent);
        return { kind: 'accepted' } as unknown as ControlOutcome;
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
    await flushRuntimeOtel();

    const expectedTraceId = otlpTraceIdOfStep({ kind: 'chief', buildId: threadId, stepId });
    const expectedParentId = otlpStepSpanIdOfBuild(threadId, stepId);
    const chatSpan = capturedSpans.find((sp) => sp.name === 'chat iceman-contributor-free');
    const toolSpan = capturedSpans.find((sp) => sp.name === 'execute_tool list_tasks');
    expect(chatSpan).toBeDefined();
    expect(chatSpan?.traceId).toBe(expectedTraceId);
    expect(chatSpan?.parentSpanId).toBe(expectedParentId);
    const chatAttrs = Object.fromEntries(chatSpan!.attributes.map((a) => [a.key, a.value]));
    expect(chatAttrs['gen_ai.usage.input_tokens']).toEqual({ intValue: 250 });
    expect(chatAttrs['gen_ai.usage.output_tokens']).toEqual({ intValue: 40 });
    expect(toolSpan).toBeDefined();
    expect(toolSpan?.traceId).toBe(expectedTraceId);
    expect(toolSpan?.parentSpanId).toBe(expectedParentId);
  });
});
