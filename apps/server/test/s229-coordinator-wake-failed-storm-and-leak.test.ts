import { join } from 'node:path';
import type { RawEvent, Runtime } from '@cairn/oar-runtime';
import { eq } from 'drizzle-orm';
import { afterEach, describe, expect, test } from 'vitest';
import {
  chiefMessage,
  chief as chiefTable,
  coordinatorInput,
  provider as providerTable,
  session as sessionTable,
  todo as todoTable,
} from '../src/db/schema.js';
import { newRecordId, newUuidv7, nowMs } from '../src/lib/ids.js';
import { consumeCoordinatorInput } from '../src/services/coordinator/coordinator-inputs.js';
import {
  coordinatorThreadRow,
  ensureChief,
} from '../src/services/coordinator/coordinator-store.js';
import { startCoordinator } from '../src/services/coordinator/index.js';
import { createCoordinatorRuntimeRegistry } from '../src/services/coordinator/oar-coordinator-runtime.js';
import { OarStreamStore } from '../src/services/oar/oar-stream-store.js';
import { syncOarWorkerTodoStatus } from '../src/services/oar/oar-worker-todo-sync.js';
import { enqueueCoalescedWorkerWake } from '../src/services/oar/oar-worker-wake-coalesce.js';
import { reconcileOwners } from '../src/services/system/owner.js';
import { bootServer, postProject, seedRoute, type TestServer } from './helpers.js';

const disposables: Array<() => Promise<void> | void> = [];
afterEach(async () => {
  for (const dispose of disposables.splice(0).reverse()) {
    await dispose();
  }
});

function setupFailedTodoFixture(s: TestServer) {
  const teamId = s.team.id;
  const now = nowMs();
  const chiefDeps = {
    db: s.db,
    hub: s.hub,
    machineHub: s.machineHub,
    convHub: s.convHub,
    user: s.user,
  };
  const chiefRow = ensureChief(chiefDeps, teamId);
  const threadId = coordinatorThreadRow(chiefDeps, chiefRow).id;
  const todoId = `todo-${newRecordId()}`;
  const workerSessionId = `sess-${newRecordId()}`;
  return { teamId, now, chiefDeps, chiefRow, threadId, todoId, workerSessionId };
}

function insertTestTodo(
  s: TestServer,
  args: {
    id: string;
    teamId: string;
    projectId: string;
    title: string;
    spec: string;
    phase: 'building' | 'failed';
    workerSessionId: string;
    now: number;
  },
) {
  s.db
    .insert(todoTable)
    .values({
      id: args.id,
      teamId: args.teamId,
      projectId: args.projectId,
      title: args.title,
      spec: args.spec,
      phase: args.phase,
      phaseAt: args.now,
      seqNum: 1,
      orderIndex: 1,
      latestBuildId: args.workerSessionId,
    })
    .run();
}

function insertTestWorkerSession(
  s: TestServer,
  args: {
    id: string;
    teamId: string;
    threadId: string;
    status: 'active' | 'failed';
    now: number;
  },
) {
  s.db
    .insert(sessionTable)
    .values({
      id: args.id,
      teamId: args.teamId,
      kind: 'worker',
      runtime: 'pi',
      status: args.status,
      epochCursors: {},
      parentChiefThreadId: args.threadId,
      createdAt: args.now,
      updatedAt: args.now,
    })
    .run();
}

describe('s229: watch:failed wake storm & [wake:…] plain-text leak', () => {
  test('enqueueCoalescedWorkerWake deduplicates provenance=watch:<todoId> when folding into a pending wake', () => {
    const s = bootServer();
    disposables.push(() => s.dispose());
    const { chiefDeps, threadId, todoId, workerSessionId } = setupFailedTodoFixture(s);

    enqueueCoalescedWorkerWake(chiefDeps, threadId, {
      todoId,
      sessionId: workerSessionId,
      status: 'failed',
      body: 'first failure',
      scopeProjectId: null,
    });
    enqueueCoalescedWorkerWake(chiefDeps, threadId, {
      todoId: `other-${newRecordId()}`,
      sessionId: `sess-${newRecordId()}`,
      status: 'failed',
      body: 'sibling failure',
      scopeProjectId: null,
    });
    enqueueCoalescedWorkerWake(chiefDeps, threadId, {
      todoId,
      sessionId: workerSessionId,
      status: 'failed',
      body: 'repeated failure for same todo',
      scopeProjectId: null,
    });

    const wakes = s.db
      .select()
      .from(coordinatorInput)
      .where(eq(coordinatorInput.threadId, threadId))
      .all();
    expect(wakes).toHaveLength(1);
    const occurrences = (wakes[0]?.content ?? '').split(`provenance=watch:${todoId} `).length - 1;
    expect(occurrences).toBe(1);
    expect(wakes[0]?.content).toContain('repeated failure for same todo');
    expect(wakes[0]?.content).not.toContain('first failure');
  });

  test('repeated syncOarWorkerTodoStatus(..., failed, { fromStatus: active/warm_idle }) does not re-wake an already-failed todo', async () => {
    const s = bootServer();
    disposables.push(() => s.dispose());
    const { teamId, now, chiefRow, threadId, todoId, workerSessionId } = setupFailedTodoFixture(s);
    const projectId = await postProject(s.app, 's229-storm-sync');

    s.db
      .update(chiefTable)
      .set({
        watches: [
          {
            todoId,
            projectId,
            seqNum: 1,
            title: 'Failing task',
            projectName: 's229-storm-sync',
            phase: 'building',
            reason: 'watch',
            createdAt: now,
            threadId,
            threadTitle: 'Coordinator',
          },
        ],
      })
      .where(eq(chiefTable.id, chiefRow.id))
      .run();

    insertTestTodo(s, {
      id: todoId,
      teamId,
      projectId,
      title: 'Failing task',
      spec: 'Test repeated fail',
      phase: 'building',
      workerSessionId,
      now,
    });
    insertTestWorkerSession(s, {
      id: workerSessionId,
      teamId,
      threadId,
      status: 'active',
      now,
    });

    const store = new OarStreamStore({ db: s.db, streamsDir: join(s.dataDir, 'streams') });
    await store.append({
      sessionId: workerSessionId,
      runEpoch: 1,
      records: [{ oarSeq: 0, at: now + 1, kind: 'error', payload: { message: 'boom once' } }],
    });

    const syncDeps = { db: s.db, hub: s.hub, convHub: s.convHub, user: s.user, store };
    const sessionRow = {
      id: workerSessionId,
      teamId,
      kind: 'worker' as const,
      parentChiefThreadId: threadId,
    };

    await syncOarWorkerTodoStatus(syncDeps, sessionRow, 'failed', { fromStatus: 'active' });
    const firstWakes = s.db
      .select()
      .from(coordinatorInput)
      .where(eq(coordinatorInput.threadId, threadId))
      .all();
    expect(firstWakes).toHaveLength(1);

    consumeCoordinatorInput(s.db, firstWakes[0]!.stepId);
    await syncOarWorkerTodoStatus(syncDeps, sessionRow, 'failed', { fromStatus: 'warm_idle' });
    await syncOarWorkerTodoStatus(syncDeps, sessionRow, 'failed', { fromStatus: 'active' });

    const wakesAfter = s.db
      .select()
      .from(coordinatorInput)
      .where(eq(coordinatorInput.threadId, threadId))
      .all();
    expect(wakesAfter).toHaveLength(1);
  });

  test('concurrent syncOarWorkerTodoStatus(..., failed) calls produce at most one wake', async () => {
    const s = bootServer();
    disposables.push(() => s.dispose());
    const { teamId, now, chiefRow, threadId, todoId, workerSessionId } = setupFailedTodoFixture(s);
    const projectId = await postProject(s.app, 's229-concurrent');

    s.db
      .update(chiefTable)
      .set({
        watches: [
          {
            todoId,
            projectId,
            seqNum: 1,
            title: 'Concurrent fail',
            projectName: 's229-concurrent',
            phase: 'building',
            reason: 'watch',
            createdAt: now,
            threadId,
            threadTitle: 'Coordinator',
          },
        ],
      })
      .where(eq(chiefTable.id, chiefRow.id))
      .run();

    insertTestTodo(s, {
      id: todoId,
      teamId,
      projectId,
      title: 'Concurrent fail',
      spec: 'Test concurrent fail',
      phase: 'building',
      workerSessionId,
      now,
    });
    insertTestWorkerSession(s, {
      id: workerSessionId,
      teamId,
      threadId,
      status: 'active',
      now,
    });

    const store = new OarStreamStore({ db: s.db, streamsDir: join(s.dataDir, 'streams') });
    await store.append({
      sessionId: workerSessionId,
      runEpoch: 1,
      records: [{ oarSeq: 0, at: now + 1, kind: 'error', payload: { message: 'boom concurrent' } }],
    });

    const syncDeps = { db: s.db, hub: s.hub, convHub: s.convHub, user: s.user, store };
    const sessionRow = {
      id: workerSessionId,
      teamId,
      kind: 'worker' as const,
      parentChiefThreadId: threadId,
    };

    await Promise.all([
      syncOarWorkerTodoStatus(syncDeps, sessionRow, 'failed', { fromStatus: 'active' }),
      syncOarWorkerTodoStatus(syncDeps, sessionRow, 'failed', { fromStatus: 'active' }),
    ]);

    const wakes = s.db
      .select()
      .from(coordinatorInput)
      .where(eq(coordinatorInput.threadId, threadId))
      .all();
    expect(wakes).toHaveLength(1);
  });

  test('reconcileOwners adopts an existing live [wake:failed] instead of enqueueing a second wake', async () => {
    const s = bootServer();
    disposables.push(() => s.dispose());
    const { teamId, now, chiefDeps, threadId, todoId, workerSessionId } = setupFailedTodoFixture(s);
    const projectId = await postProject(s.app, 's229-adopt');

    insertTestWorkerSession(s, {
      id: workerSessionId,
      teamId,
      threadId,
      status: 'failed',
      now,
    });
    insertTestTodo(s, {
      id: todoId,
      teamId,
      projectId,
      title: 'Failed todo without checkpoint',
      spec: 'Should adopt existing wake',
      phase: 'failed',
      workerSessionId,
      now,
    });

    const { stepId } = enqueueCoalescedWorkerWake(chiefDeps, threadId, {
      todoId,
      sessionId: workerSessionId,
      status: 'failed',
      body: 'boom',
      scopeProjectId: projectId,
    });

    reconcileOwners(chiefDeps, [todoId]);

    const wakes = s.db
      .select()
      .from(coordinatorInput)
      .where(eq(coordinatorInput.threadId, threadId))
      .all();
    expect(wakes).toHaveLength(1);
    expect(wakes[0]?.stepId).toBe(stepId);
  });

  test('plain assistant text from non-schedule [wake:wake] turns never leaks, a [wake:failed] explanation reaches the owner once, and <noop/> stays silent', async () => {
    const s = bootServer();
    disposables.push(() => s.dispose());
    const { teamId, now, threadId } = setupFailedTodoFixture(s);
    seedRoute(s, 'coordinator', { provider: 'stub-gw', modelId: 'stub-model' });

    s.db
      .insert(providerTable)
      .values({
        id: `provider-${newRecordId()}`,
        teamId,
        kind: 'custom',
        providerId: 'stub-gw',
        label: 'Stub Gateway',
        baseUrl: 'http://127.0.0.1:9/v1',
        api: 'openai-completions',
        authHeader: false,
        compat: { supportsDeveloperRole: false },
        models: [{ id: 'stub-model', name: 'stub-model' }],
        createdBy: s.user.id,
        createdAt: now,
        updatedAt: now,
      })
      .run();

    const streamedDeltas: string[] = [];
    const unsubscribe = s.convHub.subscribe(threadId, {
      async send(event: object) {
        const e = event as Record<string, unknown>;
        if (e.type === 'text_delta' && typeof e.text === 'string') {
          streamedDeltas.push(e.text);
        }
      },
    });
    disposables.push(unsubscribe);

    const basePiRuntime = createCoordinatorRuntimeRegistry().get('pi');
    const fakeRuntime: Runtime = {
      ...basePiRuntime,
      async installation() {
        return { kind: 'available', via: 'bundled' } as const;
      },
      async session() {
        let nextSeq = 0;
        const observers = new Set<(record: RawEvent) => void>();
        const emit = (record: RawEvent) => {
          for (const observer of observers) observer(record);
        };
        const queryIdle = () => ({
          value: { kind: 'idle' as const },
          freshness: 'live' as const,
          seq: nextSeq,
        });
        const queryNull = () => ({ value: null, freshness: 'live' as const, seq: nextSeq });
        const acceptedOutcome = (seq: number) => ({
          kind: 'accepted' as const,
          inputId: `fake-input-${seq}`,
          seq,
          requestId: `fake-req-${seq}`,
          request: {
            kind: 'request' as const,
            id: `fake-req-${seq}`,
            seq,
            receivedAt: Date.now(),
            sessionId: 'fake-coord-sess-s229',
            agentPath: [],
            direction: 'toRuntime' as const,
            body: { kind: 'native' as const, type: 'control', native: {} },
          },
          response: {
            kind: 'response' as const,
            requestId: `fake-req-${seq}`,
            seq,
            receivedAt: Date.now(),
            sessionId: 'fake-coord-sess-s229',
            agentPath: [],
            body: { kind: 'answered' as const, native: {} },
          },
        });
        return {
          id: 'fake-coord-sess-s229',
          placement: null,
          capabilities: {
            steer: false,
            queue: { durable: false },
            withdraw: false,
            stopTask: false,
            compact: false,
            askUser: false,
            goal: false,
            attribution: 'none' as const,
            images: false,
          },
          rawEvents(observer: (record: RawEvent) => void) {
            observers.add(observer);
            return () => {
              observers.delete(observer);
            };
          },
          events() {
            return () => {};
          },
          async prompt(input: string) {
            const text = input.includes('USER_HELLO')
              ? '用户可见回复。'
              : input.includes('boom-again')
                ? '<noop/>'
                : input.includes('boom')
                  ? '任务 #1 失败了：boom。'
                  : '重复报错，无新进展。';
            emit({
              kind: 'frame',
              seq: nextSeq++,
              receivedAt: Date.now(),
              sessionId: 'fake-coord-sess-s229',
              agentPath: [],
              body: {
                type: 'assistant',
                native: {},
                events: [
                  { kind: 'text_delta', text },
                  { kind: 'turn_ended', outcome: { kind: 'completed' } },
                ],
              },
            });
            return acceptedOutcome(nextSeq);
          },
          async queue() {
            return acceptedOutcome(nextSeq);
          },
          async abort() {
            return acceptedOutcome(nextSeq);
          },
          async deliver() {
            return {
              landed: 'steered' as const,
              inputId: 'fake-deliver-id',
              result: acceptedOutcome(nextSeq),
            };
          },
          async steerOrQueue() {
            return { landed: 'queued' as const, result: acceptedOutcome(nextSeq) };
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
            seq: nextSeq,
          }),
          contextUsage: queryNull,
          status: queryIdle,
          records: () => [],
          graph: () => ({ nodes: [], edges: [] }),
          async dispose() {},
        };
      },
    };

    const coordinator = startCoordinator({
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
      oarRegistry: createCoordinatorRuntimeRegistry({ overrides: { pi: fakeRuntime } }),
      disableAutoSuggestions: true,
      tickMs: 60_000,
    });
    disposables.push(() => coordinator.close());

    const failedStepId = newUuidv7();
    s.db
      .insert(coordinatorInput)
      .values({
        id: failedStepId,
        threadId,
        stepId: failedStepId,
        kind: 'initial',
        ownerMessageIds: [],
        content: '[wake:failed] provenance=watch:todo-s229\n任务 #1 运行失败：boom',
        conversationId: null,
        state: 'pending',
        attempt: 1,
        entryId: null,
        successorStepId: null,
        createdAt: now,
      })
      .run();

    const failedAgainStepId = newUuidv7();
    s.db
      .insert(coordinatorInput)
      .values({
        id: failedAgainStepId,
        threadId,
        stepId: failedAgainStepId,
        kind: 'initial',
        ownerMessageIds: [],
        content: '[wake:failed] provenance=watch:todo-s229-b\n任务 #2 运行失败：boom-again',
        conversationId: null,
        state: 'pending',
        attempt: 1,
        entryId: null,
        successorStepId: null,
        createdAt: now + 0.5,
      })
      .run();

    const wakeStepId = newUuidv7();
    s.db
      .insert(coordinatorInput)
      .values({
        id: wakeStepId,
        threadId,
        stepId: wakeStepId,
        kind: 'initial',
        ownerMessageIds: [],
        content: '[wake:wake] provenance=wake:wake-1\n约定时间已到。',
        conversationId: null,
        state: 'pending',
        attempt: 1,
        entryId: null,
        successorStepId: null,
        createdAt: now + 1,
      })
      .run();

    const userStepId = newUuidv7();
    s.db
      .insert(coordinatorInput)
      .values({
        id: userStepId,
        threadId,
        stepId: userStepId,
        kind: 'initial',
        ownerMessageIds: ['user-msg-1'],
        content: 'USER_HELLO',
        conversationId: null,
        state: 'pending',
        attempt: 1,
        entryId: null,
        successorStepId: null,
        createdAt: now + 2,
      })
      .run();

    coordinator.wake(threadId);
    await coordinator.idle();

    const assistantRows = s.db
      .select()
      .from(chiefMessage)
      .where(eq(chiefMessage.threadId, threadId))
      .all()
      .filter((m) => m.role === 'assistant');

    expect(assistantRows).toHaveLength(2);
    const stored = JSON.stringify(assistantRows);
    expect(stored).toContain('任务 #1 失败了：boom。');
    expect(stored).toContain('用户可见回复。');
    expect(stored).not.toContain('重复报错，无新进展。');
    expect(stored).not.toContain('noop');
    expect(streamedDeltas).not.toContain('重复报错，无新进展。');
    expect(streamedDeltas).toContain('用户可见回复。');
  });
});
