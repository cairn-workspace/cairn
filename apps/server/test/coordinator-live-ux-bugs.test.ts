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
import { nowMs } from '../src/lib/ids.js';
import { sendChiefMessageFromComposer } from '../src/services/chief.js';
import { chiefPendingMessages } from '../src/services/chief-turns.js';
import { claimPendingChiefStep, finishCoordinatorTurn } from '../src/services/coordinator-steps.js';
import { createCoordinatorRuntimeRegistry } from '../src/services/oar-coordinator-runtime.js';
import { OarCoordinatorSupervisor } from '../src/services/oar-coordinator-supervisor.js';
import { OarStreamStore } from '../src/services/oar-stream-store.js';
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
      { kind: 'tool_call_started', callId: 'tc-1', tool: 'mcp__acp_cairn__attachment' },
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
      ['tool', 'attachment', false],
      ['awaiting_model', null, false],
      ['responding', null, true],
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
      { kind: 'tool_call_started', callId: 'tc-1', tool: 'attachment' },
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
    expect(teamEvents).toContainEqual({ type: 'chief.updated' });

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
    expect(teamEvents).toContainEqual({ type: 'chief.updated' });
    expect(s.convHub.getLastActivity(threadId)).toBeNull();
  });
});
