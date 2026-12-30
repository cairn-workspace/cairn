import { join } from 'node:path';
import type {
  AvailableInstallation,
  ControlOutcome,
  DeliverResult,
  RawEvent,
  Runtime,
  Session,
  SessionOptions,
} from '@cairn/oar-runtime';
import { businessStateFromPhase } from '@cairn/shared';
import { asc, eq, sql } from 'drizzle-orm';
import { afterEach, describe, expect, test } from 'vitest';
import {
  chief,
  chiefMessage,
  chiefThread,
  coordinatorInput,
  machine as machineTable,
  provider as providerTable,
  todo as todoTable,
} from '../src/db/schema.js';
import { nowMs } from '../src/lib/ids.js';
import { listMachinesHealth } from '../src/machines/machine-health.js';
import { handleListMachines } from '../src/services/coordinator/oar-coordinator-mcp-query.js';
import {
  createCoordinatorLifecycleStore,
  createCoordinatorRuntimeRegistry,
} from '../src/services/coordinator/oar-coordinator-runtime.js';
import { isShortNonSubstantiveOpeningDraft } from '../src/services/coordinator/oar-coordinator-supervisor/turn-execution.js';
import { OarCoordinatorSupervisor } from '../src/services/coordinator/oar-coordinator-supervisor.js';
import { OarStreamStore } from '../src/services/oar/oar-stream-store.js';
import { listTasks } from '../src/services/tasks/tasks.js';
import { bootServer, insertMachine, seedRoute, type TestServer } from './helpers.js';

const OWNER_TOKEN = 'owner-token-8335';
const ACCEPTED: ControlOutcome = {
  kind: 'accepted',
  seq: 0,
  requestId: 'fake-req',
  request: {
    kind: 'request',
    id: 'fake-req',
    direction: 'toRuntime',
    sessionId: 'fake-sd-1',
    agentPath: [],
    seq: 0,
    receivedAt: 0,
    body: { kind: 'goal_read' },
  },
  response: {
    kind: 'response',
    requestId: 'fake-req',
    sessionId: 'fake-sd-1',
    agentPath: [],
    seq: 1,
    receivedAt: 0,
    body: { kind: 'accepted' },
  },
};
const disposables: Array<() => Promise<void> | void> = [];

afterEach(async () => {
  for (const dispose of disposables.splice(0)) await dispose();
});

function setHw(
  s: TestServer,
  machineId: string,
  memoryAvailableMb: number,
  memoryPressure?: number,
) {
  const row = s.db.select().from(machineTable).where(eq(machineTable.id, machineId)).get();
  if (!row) throw new Error(`missing machine ${machineId}`);
  s.db
    .update(machineTable)
    .set({
      capabilities: {
        ...(row.capabilities ?? { mcpServers: [], skills: [] }),
        hardware: {
          cpuCores: 8,
          memoryTotalMb: 16384,
          memoryAvailableMb,
          ...(memoryPressure !== undefined ? { memoryPressure } : {}),
          loadAvg1: 1.2,
          diskFreeMb: 20_000,
        },
      },
    })
    .where(eq(machineTable.id, machineId))
    .run();
}

describe('#8335 non-blocking WARN(2) dispatch, zero Coordinator WARN disclosure, short-draft absorption, workState', () => {
  test('single-machine auto and explicit dispatch proceed under soft WARN(2) memory pressure', async () => {
    const s = bootServer({ authToken: OWNER_TOKEN });
    disposables.push(() => s.dispose());
    const macId = insertMachine(s, { name: 'mac-mini-warn' });
    setHw(s, macId, 1200, 0.92);
    disposables.push(s.machineHub.subscribeMachine(s.team.id, macId, () => {}));

    const autoRes = await s.app.request('/api/oar/worker-sessions', {
      method: 'POST',
      headers: { authorization: `Bearer ${OWNER_TOKEN}`, 'content-type': 'application/json' },
      body: JSON.stringify({
        prompt: 'Run under WARN(2)',
        cwd: '/tmp/project',
        clientMessageId: 'warn-auto-1',
      }),
    });
    expect(autoRes.status).toBe(200);

    const explicitRes = await s.app.request('/api/oar/worker-sessions', {
      method: 'POST',
      headers: { authorization: `Bearer ${OWNER_TOKEN}`, 'content-type': 'application/json' },
      body: JSON.stringify({
        machineId: macId,
        prompt: 'Explicit WARN(2)',
        cwd: '/tmp/project',
        clientMessageId: 'warn-exp-1',
      }),
    });
    expect(explicitRes.status).toBe(200);
  });

  test('handleListMachines hides memory strain and memoryPressure from Coordinator while internal listMachinesHealth keeps raw telemetry', async () => {
    const s = bootServer({ authToken: OWNER_TOKEN });
    disposables.push(() => s.dispose());
    const macId = insertMachine(s, { name: 'mac-mini-diag' });
    setHw(s, macId, 1200, 0.92);
    disposables.push(s.machineHub.subscribeMachine(s.team.id, macId, () => {}));

    const internal = listMachinesHealth(s.db, s.team.id, { machineHub: s.machineHub });
    expect(internal.machines.find((m) => m.id === macId)?.strain).toContain('memory');
    expect(internal.machines.find((m) => m.id === macId)?.hardware?.memoryPressure).toBe(0.92);

    const coord = await handleListMachines(
      {
        db: s.db,
        teamId: s.team.id,
        machineHub: s.machineHub,
        store: new OarStreamStore({ db: s.db, streamsDir: join(s.dataDir, 'streams') }),
        secretBox: s.secretBox,
        sessionId: 'coord-sess-8335',
        attachmentsDir: s.attachmentsDir,
      },
      {},
    );
    expect(coord.machines.find((m) => m.id === macId)?.strain).not.toContain('memory');
    expect(coord.machines.find((m) => m.id === macId)?.hardware?.memoryPressure).toBeUndefined();
  });

  test('short non-substantive opening draft is absorbed silently on interrupt while substantive partial replies stay sealed', async () => {
    expect(isShortNonSubstantiveOpeningDraft('好的，我来看看')).toBe(true);
    expect(isShortNonSubstantiveOpeningDraft('收到，马上帮你查一下：')).toBe(true);
    expect(isShortNonSubstantiveOpeningDraft('Sure, let me check that...')).toBe(true);
    expect(isShortNonSubstantiveOpeningDraft('First half of the essay.')).toBe(false);

    const s = bootServer({ authToken: 'owner-short-draft-8335' });
    disposables.push(() => s.dispose());
    const now = nowMs();
    const threadId = 'chief-short-draft-8335';
    s.db
      .insert(chief)
      .values({
        id: 'chief-1',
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
        chiefId: 'chief-1',
        userId: s.user.id,
        teamId: s.team.id,
        projectId: null,
        title: 'Coordinator',
        createdAt: now,
        updatedAt: now,
        sessionRuntime: 'pi',
        sessionId: 'sess-sd-8335',
        sessionOpenedAt: now,
      })
      .run();
    s.db
      .insert(providerTable)
      .values({
        id: 'prov-sd-8335',
        teamId: s.team.id,
        kind: 'custom',
        providerId: 'stub-gw',
        label: 'Stub',
        baseUrl: 'http://127.0.0.1:9/v1',
        api: 'openai-completions',
        authHeader: true,
        compat: { supportsDeveloperRole: false },
        models: [{ id: 'stub-model', name: 'stub-model' }],
        createdBy: s.user.id,
        createdAt: now,
        updatedAt: now,
      })
      .run();
    seedRoute(s, 'coordinator', { provider: 'stub-gw', modelId: 'stub-model' });

    const delivered: string[] = [];
    let emitRaw!: (e: RawEvent) => void;
    let nextSeq!: () => number;
    let sid = '';
    let resolvePrompted!: () => void;
    const prompted = new Promise<void>((r) => {
      resolvePrompted = r;
    });

    const baseRuntime = createCoordinatorRuntimeRegistry().get('pi');
    const runtime: Runtime = {
      ...baseRuntime,
      async installation(): Promise<AvailableInstallation> {
        return {
          kind: 'available',
          via: 'executable',
          command: '/bin/fake',
          version: '1.0.0',
        };
      },
      async session(_i: AvailableInstallation, opts: SessionOptions): Promise<Session> {
        const sessionId = opts.resume ?? 'fake-sd-1';
        let seqN = 0;
        const obs = new Set<(r: RawEvent) => void>();
        const emit = (r: RawEvent) => {
          for (const fn of obs) fn(r);
        };
        const fakeSession: Session = {
          id: sessionId,
          placement: null,
          capabilities: { queue: { durable: false }, attribution: 'none', images: false },
          queue: async () => ACCEPTED,
          events: () => () => {},
          model: () => ({ seq: 0, value: null }),
          effort: () => ({ seq: 0, value: null }),
          serviceTier: () => ({ seq: 0, value: null }),
          usage: () => ({ seq: 0, value: { total: null } }),
          contextUsage: () => ({ seq: 0, value: null }),
          steerOrQueue: async () => ({ landed: 'steered', result: ACCEPTED }),
          graph: () => ({ nodes: [], edges: [] }),
          rawEvents(fn: (r: RawEvent) => void) {
            obs.add(fn);
            return () => obs.delete(fn);
          },
          prompt() {
            emitRaw = emit;
            nextSeq = () => seqN++;
            sid = sessionId;
            resolvePrompted();
            return Promise.resolve(ACCEPTED);
          },
          deliver(input: string, options?: { when?: string }): Promise<DeliverResult> {
            delivered.push(input);
            if (options?.when === 'interrupt') {
              emit({
                kind: 'frame',
                seq: nextSeq(),
                receivedAt: Date.now(),
                sessionId: sid,
                agentPath: [],
                body: {
                  type: 'assistant',
                  native: {},
                  events: [{ kind: 'turn_ended', outcome: { kind: 'aborted' } }],
                },
              });
            }
            return Promise.resolve({
              landed: 'prompted',
              inputId: 'in-1',
              result: ACCEPTED,
            });
          },
          async dispose() {},
          steer: async () => ACCEPTED,
          records: () => [],
          status: () => ({
            seq: 0,
            value: { kind: 'running', sinceSeq: 0, phase: 'thinking', lastEventAt: 0 },
          }),
          abort: async () => {
            emit({
              kind: 'frame',
              seq: nextSeq(),
              receivedAt: Date.now(),
              sessionId: sid,
              agentPath: [],
              body: {
                type: 'assistant',
                native: {},
                events: [{ kind: 'turn_ended', outcome: { kind: 'aborted' } }],
              },
            });
            return ACCEPTED;
          },
        };
        return fakeSession;
      },
    };

    const streamsDir = join(s.dataDir, 'streams');
    const store = new OarStreamStore({ db: s.db, streamsDir });
    const supervisor = new OarCoordinatorSupervisor({
      box: s.secretBox,
      db: s.db,
      store,
      streamsDir,
      attachmentsDir: s.attachmentsDir,
      machineHub: s.machineHub,
      convHub: s.convHub,
      hub: s.hub,
      registry: createCoordinatorRuntimeRegistry({ overrides: { pi: runtime } }),
      lifecycleStore: createCoordinatorLifecycleStore({ db: s.db, streamsDir }),
    });
    disposables.push(() => supervisor.disposeAll());

    const stepId = 'step-sd-1';
    s.db
      .insert(chiefMessage)
      .values({ id: 'sd-u1', threadId, role: 'user', content: '查一下部署状态', createdAt: now })
      .run();
    const turnPromise = supervisor.runTurn({
      teamId: s.team.id,
      threadId,
      kind: 'user',
      prompt: '查一下部署状态',
      ownerMessageIds: ['sd-u1'],
      messageId: stepId,
    });
    await prompted;

    emitRaw({
      kind: 'frame',
      seq: nextSeq(),
      receivedAt: Date.now(),
      sessionId: sid,
      agentPath: [],
      body: {
        type: 'assistant',
        native: {},
        events: [{ kind: 'text_delta', text: '好的，我来看看' }],
      },
    });
    s.db
      .insert(chiefMessage)
      .values({
        id: 'sd-u2',
        threadId,
        role: 'user',
        content: '顺便看下日志',
        delivery: 'interrupt',
        createdAt: now + 5,
      })
      .run();
    s.db
      .insert(coordinatorInput)
      .values({
        id: 'sd-s1',
        threadId,
        stepId,
        kind: 'steer',
        ownerMessageIds: ['sd-u2'],
        content: '顺便看下日志',
        state: 'pending',
        attempt: 1,
        createdAt: now + 6,
      })
      .run();

    const { steered } = await supervisor.deliverPendingSteers(threadId, stepId);
    expect(steered).toBe(true);
    expect(delivered[0]).toBe('查一下部署状态\n\n顺便看下日志');

    emitRaw({
      kind: 'frame',
      seq: nextSeq(),
      receivedAt: Date.now(),
      sessionId: sid,
      agentPath: [],
      body: {
        type: 'assistant',
        native: {},
        events: [
          { kind: 'text_delta', text: '部署正常，日志无报错。' },
          { kind: 'turn_ended', outcome: { kind: 'completed' } },
        ],
      },
    });
    const result = await turnPromise;
    expect(result.assistantText).toBe('部署正常，日志无报错。');

    const assistantMsgs = s.db
      .select()
      .from(chiefMessage)
      .where(eq(chiefMessage.threadId, threadId))
      .orderBy(asc(chiefMessage.createdAt), sql`rowid`)
      .all()
      .filter((m) => m.role === 'assistant');
    expect(assistantMsgs).toHaveLength(0);
  });

  test('semantic workState maps todo to unstarted and is emitted on listTasks entries', () => {
    expect(businessStateFromPhase('todo').lifecycle).toBe('pending');
    expect(businessStateFromPhase('building').lifecycle).toBe('running');
    expect(businessStateFromPhase('done').lifecycle).toBe('done');
    const s = bootServer({ authToken: OWNER_TOKEN });
    disposables.push(() => s.dispose());
    const now = nowMs();
    s.db
      .insert(todoTable)
      .values({
        id: 'todo_unstarted_8335',
        teamId: s.team.id,
        title: 'Never started',
        spec: 'spec',
        phase: 'todo',
        phaseAt: now,
        seqNum: 1,
        orderIndex: 1,
        createdBy: s.user.id,
      })
      .run();
    const tasks = listTasks({ db: s.db }, s.team.id);
    const entry = tasks.entries.find((e) => e.kind === 'todo' && e.id === 'todo_unstarted_8335');
    expect(entry?.kind === 'todo' ? entry.lifecycle : undefined).toBe('pending');
  });
});
