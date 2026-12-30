import { join } from 'node:path';
import {
  type AvailableInstallation,
  createPiRuntime,
  type DeliverResult,
  type RawEvent,
  type Runtime,
  type Session,
  type SessionOptions,
} from '@cairn/oar-runtime';
import { asc, eq, sql } from 'drizzle-orm';
import { afterEach, describe, expect, test } from 'vitest';
import { chief, chiefMessage, chiefThread, coordinatorInput } from '../src/db/schema.js';
import { lastAssistantText, unsentFinalAssistantText } from '../src/integrations/im/formatting.js';
import { nowMs } from '../src/lib/ids.js';
import {
  claimPendingChiefStep,
  finishCoordinatorTurn,
} from '../src/services/coordinator/coordinator-steps.js';
import { chiefPendingMessages } from '../src/services/coordinator/coordinator-turns.js';
import { createCoordinatorRuntimeRegistry } from '../src/services/coordinator/oar-coordinator-runtime.js';
import { OarCoordinatorSupervisor } from '../src/services/coordinator/oar-coordinator-supervisor.js';
import { sendChiefMessageFromComposer } from '../src/services/coordinator/service.js';
import { OarStreamStore } from '../src/services/oar/oar-stream-store.js';
import { bootServer, seedRoute } from './helpers.js';

const disposables: Array<() => Promise<void> | void> = [];

afterEach(async () => {
  for (const dispose of disposables.splice(0)) {
    await dispose();
  }
});

type AssistantFrameEvent = NonNullable<
  Extract<RawEvent, { kind: 'frame' }>['body']['events']
>[number];

function createControlledRuntime() {
  let nextSeq = 0;
  let sessionId = 'fake-controlled-coord-1';
  const observers = new Set<(record: RawEvent) => void>();
  const delivered: string[] = [];
  let onPrompted!: () => void;
  const prompted = new Promise<void>((resolve) => {
    onPrompted = resolve;
  });

  const emitEvents = (events: readonly AssistantFrameEvent[]) => {
    const record: RawEvent = {
      kind: 'frame',
      seq: nextSeq++,
      receivedAt: Date.now(),
      sessionId,
      agentPath: [],
      body: {
        type: 'assistant',
        native: {},
        events: [...events],
      },
    };
    for (const observer of observers) observer(record);
  };

  const baseRuntime = createPiRuntime();
  const runtime: Runtime = {
    ...baseRuntime,
    async installation(): Promise<AvailableInstallation> {
      return { kind: 'available', via: 'executable', command: '/bin/pi', version: '1.0.0-fake' };
    },
    async session(_installation: AvailableInstallation, options: SessionOptions): Promise<Session> {
      sessionId = options.resume ?? sessionId;
      const fakeSession: Pick<
        Session,
        'id' | 'rawEvents' | 'prompt' | 'deliver' | 'abort' | 'dispose'
      > = {
        id: sessionId,
        rawEvents(observer: (record: RawEvent) => void) {
          observers.add(observer);
          return () => {
            observers.delete(observer);
          };
        },
        async prompt(input: string) {
          onPrompted();
          const seq = nextSeq++;
          return {
            kind: 'accepted',
            seq,
            requestId: `p-${seq}`,
            request: {
              kind: 'request',
              seq,
              receivedAt: Date.now(),
              sessionId,
              agentPath: [],
              id: `p-${seq}`,
              direction: 'toRuntime',
              body: { kind: 'prompt', input },
            },
            response: {
              kind: 'response',
              seq: nextSeq++,
              receivedAt: Date.now(),
              sessionId,
              agentPath: [],
              requestId: `p-${seq}`,
              body: { kind: 'accepted' },
            },
          };
        },
        async deliver(input: string): Promise<DeliverResult> {
          delivered.push(input);
          const seq = nextSeq++;
          return {
            landed: 'steered',
            inputId: `in-${seq}`,
            result: {
              kind: 'accepted',
              seq,
              requestId: `d-${seq}`,
              request: {
                kind: 'request',
                seq,
                receivedAt: Date.now(),
                sessionId,
                agentPath: [],
                id: `d-${seq}`,
                direction: 'toRuntime',
                body: { kind: 'steer', input },
              },
              response: {
                kind: 'response',
                seq: nextSeq++,
                receivedAt: Date.now(),
                sessionId,
                agentPath: [],
                requestId: `d-${seq}`,
                body: { kind: 'accepted' },
              },
            },
          };
        },
        async abort() {
          const seq = nextSeq++;
          return {
            kind: 'accepted',
            seq,
            requestId: `a-${seq}`,
            request: {
              kind: 'request',
              seq,
              receivedAt: Date.now(),
              sessionId,
              agentPath: [],
              id: `a-${seq}`,
              direction: 'toRuntime',
              body: { kind: 'abort' },
            },
            response: {
              kind: 'response',
              seq: nextSeq++,
              receivedAt: Date.now(),
              sessionId,
              agentPath: [],
              requestId: `a-${seq}`,
              body: { kind: 'accepted' },
            },
          };
        },
        async dispose() {},
      };
      return fakeSession as Session;
    },
  };

  return { runtime, emitEvents, delivered, prompted };
}

function seedThread(s: ReturnType<typeof bootServer>, threadId: string) {
  const now = nowMs();
  s.db
    .insert(chief)
    .values({
      id: `chief-${threadId}`,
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
      chiefId: `chief-${threadId}`,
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
}

describe('coordinator live activity, mid-turn steer ordering, and turn settlement', () => {
  test('publishes live activity phases across awaiting_model, thinking, responding, and normalized tool calls', async () => {
    const s = bootServer({ authToken: 'owner-token-live-act' });
    disposables.push(() => s.dispose());
    const threadId = 'chief-thread-live-act';
    seedThread(s, threadId);

    const events: Array<Record<string, unknown>> = [];
    disposables.push(
      s.convHub.subscribe(threadId, {
        nextSeq: () => 1,
        send: (payload: object) => {
          events.push(payload as Record<string, unknown>);
          return Promise.resolve();
        },
      }),
    );

    const ctrl = createControlledRuntime();
    const store = new OarStreamStore({ db: s.db, streamsDir: join(s.dataDir, 'streams') });
    const registry = createCoordinatorRuntimeRegistry({ overrides: { pi: ctrl.runtime } });
    const supervisor = new OarCoordinatorSupervisor({
      box: s.secretBox,
      db: s.db,
      store,
      streamsDir: join(s.dataDir, 'streams'),
      attachmentsDir: s.attachmentsDir,
      machineHub: s.machineHub,
      convHub: s.convHub,
      hub: s.hub,
      registry,
    });
    disposables.push(() => supervisor.disposeAll());

    const turnPromise = supervisor.runTurn({
      teamId: s.team.id,
      threadId,
      kind: 'user',
      prompt: '看看截图',
      messageId: 'step-act-1',
    });

    await ctrl.prompted;
    ctrl.emitEvents([
      { kind: 'reasoning', content: { kind: 'text', text: 'checking screenshot' } },
      { kind: 'text_delta', text: '我先看一下你的截图。' },
      { kind: 'tool_call_started', callId: 'tc-1', tool: 'mcp__acp_cairn__read_attachment' },
      { kind: 'tool_call_ended', callId: 'tc-1', result: 'ok' },
      { kind: 'text_delta', text: '已经看完了。' },
      { kind: 'turn_ended', outcome: { kind: 'completed' } },
    ]);

    await turnPromise;

    const activities = events
      .filter((ev) => ev.type === 'activity')
      .map((ev) => ev.activity as { phase: string; tool?: string; resetLive?: boolean });

    expect(activities.map((a) => [a.phase, a.tool ?? null, a.resetLive === true])).toEqual([
      ['awaiting_model', null, false],
      ['thinking', null, false],
      ['responding', null, false],
      ['tool', 'read_attachment', false],
      ['awaiting_model', null, false],
      ['responding', null, false],
    ]);
  });

  test('sendChiefMessageFromComposer keeps mid-turn steer as steering (never queued) so it stays in transcript', () => {
    const s = bootServer({ authToken: 'owner-token-steer-state' });
    disposables.push(() => s.dispose());
    seedRoute(s, 'coordinator');
    const threadId = 'chief-thread-steer-state';
    seedThread(s, threadId);

    const svc = {
      db: s.db,
      user: s.user,
      hub: s.hub,
      convHub: s.convHub,
      machineHub: s.machineHub,
      box: s.secretBox,
    };

    const first = sendChiefMessageFromComposer(svc, s.team.id, {
      threadId,
      content: '帮我看下截图',
    });
    const firstInput = s.db
      .select()
      .from(coordinatorInput)
      .where(eq(coordinatorInput.threadId, threadId))
      .get();
    expect(firstInput).toBeDefined();
    claimPendingChiefStep(
      s.db,
      {
        id: firstInput!.stepId,
        buildId: threadId,
        kind: 'chief',
        machineId: null,
        status: 'pending',
        archiveStop: null,
        stallState: null,
        sessionId: null,
        checkpointCommit: null,
        claimedAt: null,
        lastHeartbeatAt: null,
        lastProgressAt: null,
        finishedAt: null,
        prompt: firstInput!.content,
        turnOrigin: null,
        promptOrigin: null,
        scopeProjectId: null,
        ownerMessageIds: firstInput!.ownerMessageIds,
        ownerSaid: null,
        byPerson: false,
        freshSession: false,
        holdReason: null,
        holdUntil: null,
        holdCount: 0,
        claimCount: 0,
        failureCode: null,
        mcpGrant: null,
        claimedRepo: null,
        claimedRepoId: null,
        targetMachineId: null,
        routedFromMachineId: null,
        routedReason: null,
        createdAt: firstInput!.createdAt,
      },
      { machineId: null },
    );

    const second = sendChiefMessageFromComposer(svc, s.team.id, {
      threadId,
      content: '你不用看我的截图',
    });

    expect(chiefPendingMessages(s.db, threadId)).toEqual([
      { messageId: second.result.message.id, state: 'steering' },
    ]);
    expect(second.result.thread.pending).toEqual([
      { messageId: second.result.message.id, state: 'steering' },
    ]);
    expect(first.result.message.id).not.toBe(second.result.message.id);
  });

  test('deliverPendingSteers seals pre-steer streamed text chronologically before user steer and publishes chief.updated', async () => {
    const s = bootServer({ authToken: 'owner-token-pre-steer' });
    disposables.push(() => s.dispose());
    const threadId = 'chief-thread-pre-steer';
    seedThread(s, threadId);

    const teamEvents: Array<{ type?: string }> = [];
    disposables.push(
      s.hub.subscribe(s.team.id, {
        send: (payload: object) => {
          teamEvents.push(payload as { type?: string });
          return Promise.resolve();
        },
      }),
    );

    const ctrl = createControlledRuntime();
    const store = new OarStreamStore({ db: s.db, streamsDir: join(s.dataDir, 'streams') });
    const registry = createCoordinatorRuntimeRegistry({ overrides: { pi: ctrl.runtime } });
    const supervisor = new OarCoordinatorSupervisor({
      box: s.secretBox,
      db: s.db,
      store,
      streamsDir: join(s.dataDir, 'streams'),
      attachmentsDir: s.attachmentsDir,
      machineHub: s.machineHub,
      convHub: s.convHub,
      hub: s.hub,
      registry,
    });
    disposables.push(() => supervisor.disposeAll());

    const stepId = 'step-pre-steer-1';
    const sameMsAt = nowMs();
    s.db
      .insert(chiefMessage)
      .values({
        id: 'user-msg-1',
        threadId,
        role: 'user',
        content: '看看这张截图',
        createdAt: sameMsAt,
      })
      .run();

    const turnPromise = supervisor.runTurn({
      teamId: s.team.id,
      threadId,
      kind: 'user',
      prompt: '看看这张截图',
      messageId: stepId,
    });

    await ctrl.prompted;
    ctrl.emitEvents([
      { kind: 'text_delta', text: '我先看一下你的截图。' },
      { kind: 'tool_call_started', callId: 'tc-1', tool: 'read_attachment' },
    ]);

    const user2At = sameMsAt;
    s.db
      .insert(chiefMessage)
      .values({
        id: 'user-msg-2',
        threadId,
        role: 'user',
        content: '你不用看我的截图',
        createdAt: user2At,
      })
      .run();
    s.db
      .insert(coordinatorInput)
      .values({
        id: 'steer-input-1',
        threadId,
        stepId,
        kind: 'steer',
        ownerMessageIds: ['user-msg-2'],
        content: '你不用看我的截图',
        state: 'pending',
        attempt: 1,
        createdAt: user2At,
      })
      .run();

    const { steered } = await supervisor.deliverPendingSteers(threadId, stepId);
    expect(steered).toBe(true);
    expect(teamEvents).toContainEqual({ type: 'chief.updated', teamSeq: expect.any(Number) });

    const rowsAfterSteer = s.db
      .select()
      .from(chiefMessage)
      .where(eq(chiefMessage.threadId, threadId))
      .orderBy(asc(chiefMessage.createdAt), sql`rowid`)
      .all();

    expect(rowsAfterSteer.map((r) => r.role)).toEqual(['user', 'assistant', 'user']);
    expect(rowsAfterSteer[1]?.content).toEqual([{ type: 'text', text: '我先看一下你的截图。' }]);
    expect(rowsAfterSteer[1]!.createdAt).toBeLessThan(rowsAfterSteer[2]!.createdAt);

    ctrl.emitEvents([
      { kind: 'tool_call_ended', callId: 'tc-1', result: 'ok' },
      { kind: 'text_delta', text: '好的，那我不看截图了。' },
      { kind: 'turn_ended', outcome: { kind: 'completed' } },
    ]);

    const result = await turnPromise;
    expect(result.assistantText).toBe('好的，那我不看截图了。');
  });

  test('finishCoordinatorTurn broadcasts terminal step event and chief.updated so 处理中 never lingers', () => {
    const s = bootServer({ authToken: 'owner-token-settle-broadcast' });
    disposables.push(() => s.dispose());
    const threadId = 'chief-thread-settle-broadcast';
    seedThread(s, threadId);

    s.db
      .update(chiefThread)
      .set({ activeRun: { phase: 'chief', stepId: 'step-settle-1', claimedAt: nowMs() } })
      .where(eq(chiefThread.id, threadId))
      .run();
    s.convHub.publishTextDelta(threadId, '残余流式文本');
    s.convHub.publishActivity(threadId, {
      stepId: 'step-settle-1',
      phase: 'thinking',
      at: nowMs(),
    });

    const convEvents: Array<{ type?: string; step?: { status?: string } }> = [];
    disposables.push(
      s.convHub.subscribe(threadId, {
        nextSeq: () => 1,
        send: (payload: object) => {
          convEvents.push(payload as { type?: string; step?: { status?: string } });
          return Promise.resolve();
        },
      }),
    );
    const teamEvents: Array<{ type?: string }> = [];
    disposables.push(
      s.hub.subscribe(s.team.id, {
        send: (payload: object) => {
          teamEvents.push(payload as { type?: string });
          return Promise.resolve();
        },
      }),
    );

    finishCoordinatorTurn(
      {
        db: s.db,
        hub: s.hub,
        convHub: s.convHub,
        machineHub: s.machineHub,
        user: s.user,
        box: s.secretBox,
        reposDir: s.reposDir,
        attachmentsDir: s.attachmentsDir,
        skillsDir: s.skillsDir,
      },
      {
        id: 'step-settle-1',
        buildId: threadId,
        kind: 'chief',
        machineId: null,
        status: 'claimed',
        archiveStop: null,
        stallState: null,
        sessionId: null,
        checkpointCommit: null,
        claimedAt: nowMs(),
        lastHeartbeatAt: null,
        lastProgressAt: null,
        finishedAt: null,
        prompt: '你不用看我的截图',
        turnOrigin: null,
        promptOrigin: null,
        scopeProjectId: null,
        ownerMessageIds: [],
        ownerSaid: null,
        byPerson: false,
        freshSession: false,
        holdReason: null,
        holdUntil: null,
        holdCount: 0,
        claimCount: 0,
        failureCode: null,
        mcpGrant: null,
        claimedRepo: null,
        claimedRepoId: null,
        targetMachineId: null,
        routedFromMachineId: null,
        routedReason: null,
        createdAt: nowMs(),
      },
      { status: 'success', sessionId: 'sess-1' },
    );

    expect(convEvents.some((ev) => ev.type === 'step' && ev.step?.status === 'done')).toBe(true);
    expect(teamEvents).toContainEqual({ type: 'chief.updated', teamSeq: expect.any(Number) });
    expect(s.convHub.getLastActivity(threadId)).toBeNull();
  });

  test('seals pre-tool streamed text into chief_message instead of wiping it with resetLive across multiple tool calls', async () => {
    const s = bootServer({ authToken: 'owner-token-multi-seg' });
    disposables.push(() => s.dispose());
    const threadId = 'chief-thread-multi-seg';
    seedThread(s, threadId);

    const convEvents: Array<Record<string, unknown>> = [];
    disposables.push(
      s.convHub.subscribe(threadId, {
        nextSeq: () => 1,
        send: (payload: object) => {
          convEvents.push(payload as Record<string, unknown>);
          return Promise.resolve();
        },
      }),
    );

    const ctrl = createControlledRuntime();
    const store = new OarStreamStore({ db: s.db, streamsDir: join(s.dataDir, 'streams') });
    const registry = createCoordinatorRuntimeRegistry({ overrides: { pi: ctrl.runtime } });
    const supervisor = new OarCoordinatorSupervisor({
      box: s.secretBox,
      db: s.db,
      store,
      streamsDir: join(s.dataDir, 'streams'),
      attachmentsDir: s.attachmentsDir,
      machineHub: s.machineHub,
      convHub: s.convHub,
      hub: s.hub,
      registry,
    });
    disposables.push(() => supervisor.disposeAll());

    const stepId = 'step-multi-seg-1';
    const turnPromise = supervisor.runTurn({
      teamId: s.team.id,
      threadId,
      kind: 'user',
      prompt: '查一下然后新开任务排查',
      messageId: stepId,
    });

    await ctrl.prompted;
    ctrl.emitEvents([
      { kind: 'text_delta', text: '前面那句话已经记下了。' },
      { kind: 'tool_call_started', callId: 'tc-1', tool: 'mcp__cairn__list_tasks' },
      { kind: 'tool_call_ended', callId: 'tc-1', result: 'ok' },
      { kind: 'text_delta', text: '新开任务排查。' },
      { kind: 'tool_call_started', callId: 'tc-2', tool: 'mcp__cairn__dispatch_task' },
      { kind: 'tool_call_ended', callId: 'tc-2', result: 'ok' },
      { kind: 'text_delta', text: '任务已派发，稍后汇报结果。' },
      { kind: 'turn_ended', outcome: { kind: 'completed' } },
    ]);

    const result = await turnPromise;
    expect(result.status).toBe('completed');
    expect(result.assistantText).toBe('任务已派发，稍后汇报结果。');
    expect(result.sealedSegments).toEqual(['前面那句话已经记下了。', '新开任务排查。']);

    const resetEvents = convEvents.filter(
      (ev) =>
        ev.type === 'activity' &&
        (ev.activity as { resetLive?: boolean } | undefined)?.resetLive === true,
    );
    expect(resetEvents).toEqual([]);

    const persistedRows = s.db
      .select()
      .from(chiefMessage)
      .where(eq(chiefMessage.threadId, threadId))
      .orderBy(asc(chiefMessage.createdAt), sql`rowid`)
      .all();
    expect(persistedRows.map((row) => ({ id: row.id, content: row.content }))).toEqual([
      {
        id: `chief-msg-${stepId}-seg-0`,
        content: [{ type: 'text', text: '前面那句话已经记下了。' }],
      },
      { id: `chief-msg-${stepId}-seg-1`, content: [{ type: 'text', text: '新开任务排查。' }] },
    ]);

    const publishedMessages = convEvents
      .filter((ev) => ev.type === 'message')
      .map((ev) => (ev.message as { id: string }).id);
    expect(publishedMessages).toEqual([`chief-msg-${stepId}-seg-0`, `chief-msg-${stepId}-seg-1`]);
  });

  test('preserves pre-tool text ending with trailing punctuation when no post-tool text follows', async () => {
    const s = bootServer({ authToken: 'owner-token-pre-tool-only' });
    disposables.push(() => s.dispose());
    const threadId = 'chief-thread-pre-tool-only';
    seedThread(s, threadId);

    const ctrl = createControlledRuntime();
    const store = new OarStreamStore({ db: s.db, streamsDir: join(s.dataDir, 'streams') });
    const registry = createCoordinatorRuntimeRegistry({ overrides: { pi: ctrl.runtime } });
    const supervisor = new OarCoordinatorSupervisor({
      box: s.secretBox,
      db: s.db,
      store,
      streamsDir: join(s.dataDir, 'streams'),
      attachmentsDir: s.attachmentsDir,
      machineHub: s.machineHub,
      convHub: s.convHub,
      hub: s.hub,
      registry,
    });
    disposables.push(() => supervisor.disposeAll());

    const stepId = 'step-pre-tool-only-1';
    const turnPromise = supervisor.runTurn({
      teamId: s.team.id,
      threadId,
      kind: 'user',
      prompt: '新开任务排查这个 bug',
      messageId: stepId,
    });

    await ctrl.prompted;
    ctrl.emitEvents([
      { kind: 'text_delta', text: '新开任务排查：' },
      { kind: 'tool_call_started', callId: 'tc-1', tool: 'mcp__cairn__dispatch_task' },
      { kind: 'tool_call_ended', callId: 'tc-1', result: 'ok' },
      { kind: 'turn_ended', outcome: { kind: 'completed' } },
    ]);

    const result = await turnPromise;
    expect(result.status).toBe('completed');
    expect(result.assistantText).toBe('');
    expect(result.sealedSegments).toEqual(['新开任务排查：']);

    const persistedRows = s.db
      .select()
      .from(chiefMessage)
      .where(eq(chiefMessage.threadId, threadId))
      .orderBy(asc(chiefMessage.createdAt), sql`rowid`)
      .all();
    expect(persistedRows).toHaveLength(1);
    expect(persistedRows[0]?.id).toBe(`chief-msg-${stepId}-seg-0`);
    expect(persistedRows[0]?.content).toEqual([{ type: 'text', text: '新开任务排查：' }]);
  });

  test('does not seal bare punctuation or noop before tool calls on non-user wake turns', async () => {
    const s = bootServer({ authToken: 'owner-token-wake-punct' });
    disposables.push(() => s.dispose());
    const threadId = 'chief-thread-wake-punct';
    seedThread(s, threadId);

    const ctrl = createControlledRuntime();
    const store = new OarStreamStore({ db: s.db, streamsDir: join(s.dataDir, 'streams') });
    const registry = createCoordinatorRuntimeRegistry({ overrides: { pi: ctrl.runtime } });
    const supervisor = new OarCoordinatorSupervisor({
      box: s.secretBox,
      db: s.db,
      store,
      streamsDir: join(s.dataDir, 'streams'),
      attachmentsDir: s.attachmentsDir,
      machineHub: s.machineHub,
      convHub: s.convHub,
      hub: s.hub,
      registry,
    });
    disposables.push(() => supervisor.disposeAll());

    const convEvents: Array<Record<string, unknown>> = [];
    disposables.push(
      s.convHub.subscribe(threadId, {
        nextSeq: () => 1,
        send: (payload: object) => {
          convEvents.push(payload as Record<string, unknown>);
          return Promise.resolve();
        },
      }),
    );

    const turnPromise = supervisor.runTurn({
      teamId: s.team.id,
      threadId,
      kind: 'worker_completion',
      prompt: 'Worker finished',
      messageId: 'step-wake-punct-1',
    });

    await ctrl.prompted;
    ctrl.emitEvents([
      { kind: 'text_delta', text: '-' },
      { kind: 'tool_call_started', callId: 'tc-1', tool: 'mcp__cairn__message_task' },
      { kind: 'tool_call_ended', callId: 'tc-1', result: 'ok' },
      { kind: 'text_delta', text: '任务完成。' },
      { kind: 'turn_ended', outcome: { kind: 'completed' } },
    ]);

    const result = await turnPromise;
    expect(result.status).toBe('completed');
    expect(result.sealedSegments ?? []).toEqual([]);
    expect(result.assistantText).toBe('任务完成。');
    const persistedRows = s.db
      .select()
      .from(chiefMessage)
      .where(eq(chiefMessage.threadId, threadId))
      .all();
    expect(persistedRows).toHaveLength(0);
    expect(
      convEvents.some(
        (ev) =>
          ev.type === 'activity' &&
          (ev.activity as { resetLive?: boolean } | undefined)?.resetLive === true,
      ),
    ).toBe(true);
    const catchup: Array<{ type?: string; text?: string }> = [];
    disposables.push(
      s.convHub.subscribe(threadId, {
        nextSeq: () => 1,
        send: (payload: object) => {
          catchup.push(payload as { type?: string; text?: string });
          return Promise.resolve();
        },
      }),
    );
    expect(catchup.filter((ev) => ev.type === 'text_delta').map((ev) => ev.text)).toEqual([
      '任务完成。',
    ]);
  });

  test('IM lastAssistantText and unsentFinalAssistantText preserve all sealed pre-tool segments with final reply', () => {
    const s = bootServer({ authToken: 'owner-token-im-multi-seg' });
    disposables.push(() => s.dispose());
    const threadId = 'chief-thread-im-multi-seg';
    seedThread(s, threadId);

    const stepId = 'step-im-seg-1';
    const baseAt = nowMs();
    s.db
      .insert(chiefMessage)
      .values([
        {
          id: `chief-msg-${stepId}-seg-0`,
          threadId,
          role: 'assistant',
          content: [{ type: 'text', text: '前面那句话已经记下了。' }],
          createdAt: baseAt + 1,
        },
        {
          id: 'dispatch-call-w1',
          threadId,
          role: 'assistant',
          content: { kind: 'toolcall', call: { id: 'd1', name: 'dispatch_task', arguments: {} } },
          createdAt: baseAt + 2,
        },
        {
          id: `chief-msg-${stepId}`,
          threadId,
          role: 'assistant',
          content: [{ type: 'text', text: '新开任务排查。' }],
          createdAt: baseAt + 3,
        },
      ])
      .run();

    const step = {
      id: stepId,
      buildId: threadId,
      kind: 'chief',
      status: 'done',
      claimedAt: baseAt,
      createdAt: baseAt,
    };
    expect(lastAssistantText(s.db, step)).toBe('前面那句话已经记下了。\n\n新开任务排查。');
    expect(unsentFinalAssistantText(s.db, step, { isDirectUserTurn: true })).toBe(
      '前面那句话已经记下了。\n\n新开任务排查。',
    );
  });

  test('post-steer sealed segment keeps createdAt strictly after bumped steer user row', async () => {
    const s = bootServer({ authToken: 'owner-token-steer-monotonic' });
    disposables.push(() => s.dispose());
    const threadId = 'chief-thread-steer-monotonic';
    seedThread(s, threadId);

    const ctrl = createControlledRuntime();
    const store = new OarStreamStore({ db: s.db, streamsDir: join(s.dataDir, 'streams') });
    const registry = createCoordinatorRuntimeRegistry({ overrides: { pi: ctrl.runtime } });
    const supervisor = new OarCoordinatorSupervisor({
      box: s.secretBox,
      db: s.db,
      store,
      streamsDir: join(s.dataDir, 'streams'),
      attachmentsDir: s.attachmentsDir,
      machineHub: s.machineHub,
      convHub: s.convHub,
      hub: s.hub,
      registry,
    });
    disposables.push(() => supervisor.disposeAll());

    const stepId = 'step-steer-mono-1';
    const sameMsAt = nowMs();
    s.db
      .insert(chiefMessage)
      .values({
        id: 'user-mono-1',
        threadId,
        role: 'user',
        content: '第一条',
        createdAt: sameMsAt,
      })
      .run();

    const turnPromise = supervisor.runTurn({
      teamId: s.team.id,
      threadId,
      kind: 'user',
      prompt: '第一条',
      messageId: stepId,
    });

    await ctrl.prompted;
    ctrl.emitEvents([
      { kind: 'text_delta', text: '先查一下。' },
      { kind: 'tool_call_started', callId: 'tc-1', tool: 'list_tasks' },
    ]);

    s.db
      .insert(chiefMessage)
      .values({
        id: 'user-mono-2',
        threadId,
        role: 'user',
        content: '插话一下',
        createdAt: sameMsAt,
      })
      .run();
    s.db
      .insert(coordinatorInput)
      .values({
        id: 'steer-mono-1',
        threadId,
        stepId,
        kind: 'steer',
        ownerMessageIds: ['user-mono-2'],
        content: '插话一下',
        state: 'pending',
        attempt: 1,
        createdAt: sameMsAt,
      })
      .run();

    await supervisor.deliverPendingSteers(threadId, stepId);

    ctrl.emitEvents([
      { kind: 'tool_call_ended', callId: 'tc-1', result: 'ok' },
      { kind: 'text_delta', text: '新开任务排查。' },
      { kind: 'tool_call_started', callId: 'tc-2', tool: 'dispatch_task' },
      { kind: 'tool_call_ended', callId: 'tc-2', result: 'ok' },
      { kind: 'text_delta', text: '已派发。' },
      { kind: 'turn_ended', outcome: { kind: 'completed' } },
    ]);

    const result = await turnPromise;
    const rows = s.db
      .select()
      .from(chiefMessage)
      .where(eq(chiefMessage.threadId, threadId))
      .orderBy(asc(chiefMessage.createdAt), sql`rowid`)
      .all();

    expect(rows.map((r) => r.id)).toEqual([
      'user-mono-1',
      `chief-msg-${stepId}-seg-0`,
      'user-mono-2',
      `chief-msg-${stepId}-seg-1`,
    ]);
    expect(rows[1]!.createdAt).toBeLessThan(rows[2]!.createdAt);
    expect(rows[2]!.createdAt).toBeLessThan(rows[3]!.createdAt);
    expect(result.minReplyCreatedAt).toBeGreaterThan(rows[2]!.createdAt);
  });

  test('trims leading and trailing blank lines from sealed and final coordinator reply segments', async () => {
    const s = bootServer({ authToken: 'owner-token-trim-blank-lines' });
    disposables.push(() => s.dispose());
    const threadId = 'chief-thread-trim-blank-lines';
    seedThread(s, threadId);

    const ctrl = createControlledRuntime();
    const store = new OarStreamStore({ db: s.db, streamsDir: join(s.dataDir, 'streams') });
    const registry = createCoordinatorRuntimeRegistry({ overrides: { pi: ctrl.runtime } });
    const supervisor = new OarCoordinatorSupervisor({
      box: s.secretBox,
      db: s.db,
      store,
      streamsDir: join(s.dataDir, 'streams'),
      attachmentsDir: s.attachmentsDir,
      machineHub: s.machineHub,
      convHub: s.convHub,
      hub: s.hub,
      registry,
    });
    disposables.push(() => supervisor.disposeAll());

    const streamedDeltas: string[] = [];
    disposables.push(
      s.convHub.subscribe(threadId, {
        nextSeq: () => 1,
        send: (payload: object) => {
          const ev = payload as { type?: string; text?: string };
          if (ev.type === 'text_delta' && typeof ev.text === 'string') {
            streamedDeltas.push(ev.text);
          }
          return Promise.resolve();
        },
      }),
    );

    const stepId = 'step-trim-1';
    const turnPromise = supervisor.runTurn({
      teamId: s.team.id,
      threadId,
      kind: 'user',
      prompt: '查一下',
      messageId: stepId,
    });

    await ctrl.prompted;
    ctrl.emitEvents([
      { kind: 'text_delta', text: '\n\n前面一句。\n' },
      { kind: 'tool_call_started', callId: 'tc-1', tool: 'mcp__cairn__list_tasks' },
      { kind: 'tool_call_ended', callId: 'tc-1', result: 'ok' },
      { kind: 'text_delta', text: '\n\n后面一句。\n\n' },
      { kind: 'turn_ended', outcome: { kind: 'completed' } },
    ]);

    const result = await turnPromise;
    expect(result.sealedSegments).toEqual(['前面一句。']);
    expect(result.assistantText).toBe('后面一句。');
    expect(streamedDeltas[0]?.startsWith('\n')).toBe(false);

    const persistedRows = s.db
      .select()
      .from(chiefMessage)
      .where(eq(chiefMessage.threadId, threadId))
      .all();
    expect(persistedRows[0]?.content).toEqual([{ type: 'text', text: '前面一句。' }]);
  });

  test('does not split one continuous reply across an un-intercepted harness ask_question call', async () => {
    const s = bootServer({ authToken: 'owner-token-harness-ask-question' });
    disposables.push(() => s.dispose());
    const threadId = 'chief-thread-harness-ask-question';
    seedThread(s, threadId);

    const ctrl = createControlledRuntime();
    const store = new OarStreamStore({ db: s.db, streamsDir: join(s.dataDir, 'streams') });
    const registry = createCoordinatorRuntimeRegistry({ overrides: { pi: ctrl.runtime } });
    const supervisor = new OarCoordinatorSupervisor({
      box: s.secretBox,
      db: s.db,
      store,
      streamsDir: join(s.dataDir, 'streams'),
      attachmentsDir: s.attachmentsDir,
      machineHub: s.machineHub,
      convHub: s.convHub,
      hub: s.hub,
      registry,
    });
    disposables.push(() => supervisor.disposeAll());

    const stepId = 'step-ask-q-1';
    const turnPromise = supervisor.runTurn({
      teamId: s.team.id,
      threadId,
      kind: 'user',
      prompt: '确认一下',
      messageId: stepId,
    });

    await ctrl.prompted;
    ctrl.emitEvents([
      { kind: 'text_delta', text: '先确认一下你的复现情况。' },
      { kind: 'tool_call_started', callId: 'tc-ask', tool: 'ask_question' },
      { kind: 'tool_call_ended', callId: 'tc-ask', result: 'ok' },
      { kind: 'text_delta', text: '\n窗口是完全拖不动？\n- [1] 选项一\n' },
      { kind: 'turn_ended', outcome: { kind: 'completed' } },
    ]);

    const result = await turnPromise;
    expect(result.sealedSegments).toBeUndefined();
    expect(result.assistantText).toBe(
      '先确认一下你的复现情况。\n\n窗口是完全拖不动？\n- [1] 选项一',
    );

    const persistedRows = s.db
      .select()
      .from(chiefMessage)
      .where(eq(chiefMessage.threadId, threadId))
      .all();
    expect(persistedRows).toHaveLength(0);
  });

  test('discards partial assistant text and resets live stream when the runtime emits retry mid-reply (#6582)', async () => {
    const s = bootServer({ authToken: 'owner-token-retry-mid-reply' });
    disposables.push(() => s.dispose());
    const threadId = 'chief-thread-retry-mid-reply';
    seedThread(s, threadId);

    const ctrl = createControlledRuntime();
    const store = new OarStreamStore({ db: s.db, streamsDir: join(s.dataDir, 'streams') });
    const registry = createCoordinatorRuntimeRegistry({ overrides: { pi: ctrl.runtime } });
    const supervisor = new OarCoordinatorSupervisor({
      box: s.secretBox,
      db: s.db,
      store,
      streamsDir: join(s.dataDir, 'streams'),
      attachmentsDir: s.attachmentsDir,
      machineHub: s.machineHub,
      convHub: s.convHub,
      hub: s.hub,
      registry,
    });
    disposables.push(() => supervisor.disposeAll());

    const liveEvents: Array<Record<string, unknown>> = [];
    const unsubscribe = s.convHub.subscribe(threadId, {
      send: async (event) => {
        liveEvents.push(event as unknown as Record<string, unknown>);
      },
    });
    disposables.push(unsubscribe);

    const turnPromise = supervisor.runTurn({
      teamId: s.team.id,
      threadId,
      kind: 'user',
      prompt: 'Summarize the changelog',
      messageId: 'step-retry-1',
    });

    await ctrl.prompted;
    ctrl.emitEvents([
      { kind: 'text_delta', text: 'Changelog ready: checkout merged three requests, loads' },
      { kind: 'retry', attempt: 1, maxAttempts: 3, delayMs: 1000, reason: 'connection dropped' },
      {
        kind: 'text_delta',
        text: 'Changelog ready: checkout merged three requests, loads faster.',
      },
      { kind: 'turn_ended', outcome: { kind: 'completed' } },
    ]);

    const result = await turnPromise;
    expect(result.assistantText).toBe(
      'Changelog ready: checkout merged three requests, loads faster.',
    );

    const retryReset = liveEvents.find(
      (ev) =>
        ev.type === 'activity' &&
        (ev.activity as { phase?: string; resetLive?: boolean } | undefined)?.phase ===
          'awaiting_model' &&
        (ev.activity as { resetLive?: boolean } | undefined)?.resetLive === true,
    );
    expect(retryReset).toBeDefined();
  });

  test('preserves sealed pre-tool text while discarding only the failed post-tool attempt on retry', async () => {
    const s = bootServer({ authToken: 'owner-token-retry-after-tool' });
    disposables.push(() => s.dispose());
    const threadId = 'chief-thread-retry-after-tool';
    seedThread(s, threadId);

    const ctrl = createControlledRuntime();
    const store = new OarStreamStore({ db: s.db, streamsDir: join(s.dataDir, 'streams') });
    const registry = createCoordinatorRuntimeRegistry({ overrides: { pi: ctrl.runtime } });
    const supervisor = new OarCoordinatorSupervisor({
      box: s.secretBox,
      db: s.db,
      store,
      streamsDir: join(s.dataDir, 'streams'),
      attachmentsDir: s.attachmentsDir,
      machineHub: s.machineHub,
      convHub: s.convHub,
      hub: s.hub,
      registry,
    });
    disposables.push(() => supervisor.disposeAll());

    const turnPromise = supervisor.runTurn({
      teamId: s.team.id,
      threadId,
      kind: 'user',
      prompt: 'Check the release notes',
      messageId: 'step-retry-tool-1',
    });

    await ctrl.prompted;
    ctrl.emitEvents([
      { kind: 'text_delta', text: 'Checking the release notes.' },
      { kind: 'tool_call_started', callId: 'tc-read', tool: 'read_file' },
      { kind: 'tool_call_ended', callId: 'tc-read', result: 'ok' },
      { kind: 'text_delta', text: 'Found the' },
      { kind: 'retry', attempt: 1, maxAttempts: 3, delayMs: 500, reason: 'socket hang up' },
      { kind: 'text_delta', text: 'Found the updated changelog.' },
      { kind: 'turn_ended', outcome: { kind: 'completed' } },
    ]);

    const result = await turnPromise;
    expect(result.assistantText).toBe('Found the updated changelog.');

    const persistedRows = s.db
      .select()
      .from(chiefMessage)
      .where(eq(chiefMessage.threadId, threadId))
      .all();
    expect(persistedRows).toHaveLength(1);
    expect(persistedRows[0]?.content).toEqual([
      { type: 'text', text: 'Checking the release notes.' },
    ]);
  });
});
