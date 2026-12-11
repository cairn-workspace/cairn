import { eq } from 'drizzle-orm';
import { afterEach, expect, test, vi } from 'vitest';
import {
  actionProposal,
  build,
  chiefMessage,
  chiefThread,
  coordinatorInput,
  dueEvent,
  schedule,
  session,
  todo,
} from '../src/db/schema.js';
import { nowMs } from '../src/lib/ids.js';
import { answerProposal } from '../src/services/action-proposals.js';
import {
  enqueueChiefStep,
  finishChiefTurn,
  sendChiefMessage,
  sendChiefMessageFromComposer,
} from '../src/services/chief.js';
import {
  CHIEF_TURN_MAX_MS,
  endDeadChiefTurn,
  hasRunningChiefTurn,
  recordChiefStop,
  steerChiefMessage,
  sweepOverlongChiefTurns,
  withdrawChiefMessage,
} from '../src/services/chief-turns.js';
import { coordinatorTurnRow, stoppedCoordinatorTurns } from '../src/services/coordinator-inputs.js';
import { setCoordinatorSignal } from '../src/services/coordinator-signal.js';
import { chiefTurnContext, finishCoordinatorTurn } from '../src/services/coordinator-steps.js';
import { DEAD_TURN_MS } from '../src/services/dispatch-timeouts.js';
import { handoffUnclaimedOwnershipWake, reconcileOwners } from '../src/services/owner.js';
import {
  activeOrchestrationTodoIds,
  adoptWakeStepId,
  COORDINATOR_TURN_DEADLINE_MS,
  ownershipHandoffEventId,
  ownershipOf,
  rescheduleOwnershipHandoff,
} from '../src/services/owner-state.js';
import { AGENT_ID, H, registerChiefHarness, toolDeps } from './chief-harness.js';

registerChiefHarness();

afterEach(() => setCoordinatorSignal(() => {}));

function failedTask(todoId: string) {
  const now = nowMs();
  const buildId = `${todoId}-build`;
  H.s.db
    .insert(todo)
    .values({
      id: todoId,
      teamId: H.teamId,
      projectId: H.projectId,
      title: 'Failed task',
      phase: 'failed',
      phaseAt: now,
      seqNum: 900,
      latestBuildId: buildId,
      v: 1,
    })
    .run();
  H.s.db
    .insert(build)
    .values({
      id: buildId,
      todoId,
      triggerSource: 'user',
      withPlan: false,
      retryParkReason: 'parked',
      createdAt: now,
    })
    .run();
  const row = H.s.db.select().from(todo).where(eq(todo.id, todoId)).get()!;
  return { row, buildId, workKey: `failed:${buildId}:${row.phaseAt}` };
}

function pendingWake(inputId: string, todoId: string, createdAt: number) {
  H.s.db
    .insert(coordinatorInput)
    .values({
      id: inputId,
      threadId: H.threadId,
      stepId: inputId,
      kind: 'initial',
      ownerMessageIds: [],
      content: `[wake:failed] provenance=watch:${todoId}\nTask failed.`,
      conversationId: null,
      state: 'pending',
      attempt: 1,
      entryId: null,
      successorStepId: null,
      createdAt,
    })
    .run();
}

function coordinatorRow(id: string) {
  const row = H.s.db.select().from(coordinatorInput).where(eq(coordinatorInput.id, id)).get();
  if (row === undefined) throw new Error(`missing coordinator input ${id}`);
  return row;
}

test('a consumed coordinator input stops pinning activeRun once its turn finishes', () => {
  const sent = sendChiefMessage({ db: H.s.db, user: H.s.user, hub: H.s.hub }, H.teamId, {
    threadId: H.threadId,
    content: 'Finish this turn.',
  });
  H.s.db
    .update(coordinatorInput)
    .set({ state: 'consumed', conversationId: '2', entryId: '3' })
    .where(eq(coordinatorInput.id, sent.message.id))
    .run();
  expect(hasRunningChiefTurn(H.s.db, H.threadId)).toBe(true);

  finishChiefTurn({ db: H.s.db }, H.threadId, { status: 'success' }, 'pi');

  expect(hasRunningChiefTurn(H.s.db, H.threadId)).toBe(false);
  expect(
    H.s.db
      .select({ activeRun: chiefThread.activeRun })
      .from(chiefThread)
      .where(eq(chiefThread.id, H.threadId))
      .get()?.activeRun,
  ).toBeNull();
});

test('a message already consumed by the running turn cannot be withdrawn', async () => {
  const sent = sendChiefMessage({ db: H.s.db, user: H.s.user, hub: H.s.hub }, H.teamId, {
    threadId: H.threadId,
    content: 'Already read.',
  });
  H.s.db
    .update(coordinatorInput)
    .set({ state: 'consumed', conversationId: '2', entryId: '3' })
    .where(eq(coordinatorInput.id, sent.message.id))
    .run();

  await expect(
    withdrawChiefMessage({ db: H.s.db }, H.teamId, H.threadId, sent.message.id),
  ).rejects.toMatchObject({ status: 409 });
  expect(
    H.s.db.select().from(chiefMessage).where(eq(chiefMessage.id, sent.message.id)).get(),
  ).toBeDefined();
});

test('the overlong sweep stops a claimed in-server coordinator turn', () => {
  const sent = sendChiefMessage({ db: H.s.db, user: H.s.user, hub: H.s.hub }, H.teamId, {
    threadId: H.threadId,
    content: 'Run too long.',
  });
  const now = nowMs();
  H.s.db
    .update(chiefThread)
    .set({
      activeRun: {
        phase: 'chief',
        stepId: sent.message.id,
        claimedAt: now - CHIEF_TURN_MAX_MS - 1_000,
      },
    })
    .where(eq(chiefThread.id, H.threadId))
    .run();

  sweepOverlongChiefTurns({ db: H.s.db }, now);

  expect(
    H.s.db
      .select()
      .from(chiefMessage)
      .where(eq(chiefMessage.id, `chief-stop-${sent.message.id}`))
      .get(),
  ).toBeDefined();
});

test('a stopped placed coordinator turn is exposed for durable stopped-note cancellation', () => {
  const sent = sendChiefMessage({ db: H.s.db, user: H.s.user, hub: H.s.hub }, H.teamId, {
    threadId: H.threadId,
    content: 'Stop this turn.',
  });
  H.s.db
    .update(coordinatorInput)
    .set({ state: 'consumed', conversationId: '2', entryId: '3' })
    .where(eq(coordinatorInput.id, sent.message.id))
    .run();
  recordChiefStop(
    { db: H.s.db },
    {
      id: sent.message.id,
      buildId: H.threadId,
      kind: 'chief',
      status: 'claimed',
      machineId: null,
      prompt: sent.message.content,
      ownerMessageIds: [sent.message.id],
      claimedAt: sent.message.createdAt,
      createdAt: sent.message.createdAt,
      finishedAt: null,
      holdReason: null,
    },
  );

  expect(stoppedCoordinatorTurns(H.s.db, H.threadId)).toEqual([
    { stepId: sent.message.id, requestIds: [sent.message.id] },
  ]);
});

test('ownership wakes are adopted from live coordinator inputs and handoff deadlines keep the wake creation time', () => {
  const todoId = 'todo-ownership-wake';
  const createdAt = nowMs() - 60_000;
  const wakeId = enqueueChiefStep(H.s.svc, H.threadId, {
    prompt: '任务 failed。',
    trigger: 'failed',
    provenance: `watch:${todoId}`,
    ownerMessageIds: [],
    createdAt,
  });

  expect(adoptWakeStepId(H.s.db, { id: todoId } as never, 'failed')).toBe(wakeId);

  rescheduleOwnershipHandoff(H.s.db, 'missing-step', wakeId);
  expect(
    H.s.db
      .select({ dueAt: dueEvent.dueAt })
      .from(dueEvent)
      .where(eq(dueEvent.id, ownershipHandoffEventId(wakeId)))
      .get()?.dueAt,
  ).toBe(createdAt + COORDINATOR_TURN_DEADLINE_MS);
});

test('active orchestration is read from live coordinator inputs instead of the retired step table', () => {
  const todoId = 'todo-active-orchestration';
  enqueueChiefStep(H.s.svc, H.threadId, {
    prompt: `开始任务 #1\n\n编排请求：[#1](todo:${todoId}) —— 核对上下文与依赖后直接派发任务线程`,
    trigger: 'user',
    ownerMessageIds: [],
  });

  expect(activeOrchestrationTodoIds(H.s.db, H.teamId).has(todoId)).toBe(true);
});

test('chief schedule turns recover their scheduled policy and settle the schedule row', () => {
  const stepId = enqueueChiefStep(H.s.svc, H.threadId, {
    prompt: 'Check whether anything needs attention.',
    trigger: 'user',
    ownerMessageIds: [],
  });
  H.s.db
    .insert(schedule)
    .values({
      id: 'schedule-residual-control',
      teamId: H.teamId,
      chiefThreadId: H.threadId,
      kind: 'daily',
      prompt: 'Check whether anything needs attention.',
      tz: 'Asia/Shanghai',
      createdBy: H.userId,
      lastRunStatus: 'started',
      lastRunStepId: stepId,
    })
    .run();
  const thread = H.s.db.select().from(chiefThread).where(eq(chiefThread.id, H.threadId)).get()!;
  const input = coordinatorRow(stepId);
  const stepRow = coordinatorTurnRow(input, thread, { status: 'claimed' });

  const context = chiefTurnContext(toolDeps(), stepRow, thread, AGENT_ID);
  expect(context.scheduled).toBe(true);
  expect(context.sections.join('\n')).toContain('Schedule time zone: Asia/Shanghai');
  expect(context.sections.join('\n')).toContain('Scheduled run policy:');

  finishCoordinatorTurn({ ...toolDeps(), attachmentsDir: H.s.attachmentsDir }, stepRow, {
    status: 'success',
  });
  expect(
    H.s.db
      .select({ lastRunStatus: schedule.lastRunStatus })
      .from(schedule)
      .where(eq(schedule.id, 'schedule-residual-control'))
      .get()?.lastRunStatus,
  ).toBe('completed');
});

test('todo.delete approval fails closed while its OAR worker session is still active', () => {
  const todoId = 'todo-delete-active-worker';
  const now = nowMs();
  H.s.db
    .insert(todo)
    .values({
      id: todoId,
      teamId: H.teamId,
      projectId: H.projectId,
      title: 'Delete protection',
      phase: 'building',
      phaseAt: now,
      seqNum: 991,
      latestBuildId: 'worker-session-active',
      v: 1,
    })
    .run();
  H.s.db
    .insert(session)
    .values({
      id: 'worker-session-active',
      teamId: H.teamId,
      kind: 'worker',
      runtime: 'antigravity',
      status: 'active',
      epochCursors: {},
      createdAt: now,
      updatedAt: now,
    })
    .run();
  H.s.db
    .insert(actionProposal)
    .values({
      id: 'proposal-delete-active-worker',
      teamId: H.teamId,
      actionId: 'todo.delete',
      targetId: todoId,
      inputJson: JSON.stringify({ todoIds: [todoId], versions: { [todoId]: 1 } }),
      inputHash: 'residual-control',
      status: 'pending',
      expiresAt: now + 60_000,
      createdAt: now,
    })
    .run();

  const result = answerProposal(
    { db: H.s.db, reposDir: H.s.reposDir, hub: H.s.hub, user: H.s.user },
    {
      proposalId: 'proposal-delete-active-worker',
      teamId: H.teamId,
      decision: 'allow-once',
      decidedBy: H.userId,
    },
  );

  expect(result.status).toBe('failed');
  expect(H.s.db.select().from(todo).where(eq(todo.id, todoId)).get()).toBeDefined();
});

test('an unclaimed ownership wake is cancelled and its handoff deadline is removed', () => {
  const todoId = 'todo-handoff-wake';
  const { workKey } = failedTask(todoId);
  const createdAt = nowMs() - COORDINATOR_TURN_DEADLINE_MS - 60_000;
  const stepId = 'wake-handoff';
  pendingWake(stepId, todoId, createdAt);
  H.s.db
    .insert(dueEvent)
    .values({
      id: ownershipHandoffEventId(stepId),
      kind: 'ownership-handoff',
      dueAt: createdAt + COORDINATOR_TURN_DEADLINE_MS,
    })
    .run();
  H.s.db
    .update(todo)
    .set({
      coordinatorTurn: { stepId, workKey },
      lastNotifiedOwner: 'coordinator',
      lastNotifiedWork: workKey,
    })
    .where(eq(todo.id, todoId))
    .run();
  const row = H.s.db.select().from(todo).where(eq(todo.id, todoId)).get()!;
  expect(ownershipOf(H.s.db, row)).toMatchObject({ owner: 'owner', reason: 'handoff' });

  expect(handoffUnclaimedOwnershipWake(H.s.svc, stepId, nowMs())).toBeNull();

  expect(coordinatorRow(stepId).state).toBe('released');
  expect(
    H.s.db
      .select()
      .from(dueEvent)
      .where(eq(dueEvent.id, ownershipHandoffEventId(stepId)))
      .get(),
  ).toBeUndefined();
});

test('a re-adopted unstarted wake keeps the handoff deadline of its original input', () => {
  const todoId = 'todo-wake-deadline';
  const { workKey } = failedTask(todoId);
  const createdAt = nowMs() - 60_000;
  const stepId = 'wake-deadline';
  pendingWake(stepId, todoId, createdAt);
  H.s.db
    .update(todo)
    .set({
      coordinatorTurn: { stepId, workKey },
      lastNotifiedOwner: 'coordinator',
      lastNotifiedWork: workKey,
    })
    .where(eq(todo.id, todoId))
    .run();

  reconcileOwners(H.s.svc, [todoId]);

  expect(coordinatorRow(stepId).state).toBe('pending');
  expect(
    H.s.db
      .select({ dueAt: dueEvent.dueAt })
      .from(dueEvent)
      .where(eq(dueEvent.id, ownershipHandoffEventId(stepId)))
      .get()?.dueAt,
  ).toBe(createdAt + COORDINATOR_TURN_DEADLINE_MS);
});

test('steering a queued owner message signals the running in-server turn', () => {
  const now = nowMs();
  const sent = sendChiefMessage({ db: H.s.db, user: H.s.user, hub: H.s.hub }, H.teamId, {
    threadId: H.threadId,
    content: 'Steer this turn.',
  });
  const runningStepId = 'running-turn';
  H.s.db
    .insert(coordinatorInput)
    .values({
      id: runningStepId,
      threadId: H.threadId,
      stepId: runningStepId,
      kind: 'initial',
      ownerMessageIds: [],
      content: 'Running turn.',
      conversationId: '2',
      state: 'consumed',
      attempt: 1,
      entryId: '1',
      successorStepId: null,
      createdAt: now - 1_000,
    })
    .run();
  H.s.db
    .update(chiefThread)
    .set({ activeRun: { phase: 'chief', stepId: runningStepId, claimedAt: now - 1_000 } })
    .where(eq(chiefThread.id, H.threadId))
    .run();
  const signal = vi.fn();
  setCoordinatorSignal(signal);

  expect(steerChiefMessage(H.s.svc, H.teamId, H.threadId, sent.message.id)).toEqual({
    steered: true,
  });
  expect(signal).toHaveBeenCalledWith(H.threadId, 'steer');
  expect(coordinatorRow(sent.message.id)).toMatchObject({
    kind: 'steer',
    stepId: runningStepId,
    state: 'pending',
  });
});

test('a claimed turn without recent OAR activity is ended for the next message', () => {
  const now = nowMs();
  const sent = sendChiefMessage({ db: H.s.db, user: H.s.user, hub: H.s.hub }, H.teamId, {
    threadId: H.threadId,
    content: 'Start a turn.',
  });
  const stepId = sent.message.id;
  const claimedAt = now - DEAD_TURN_MS - 5_000;
  H.s.db
    .update(coordinatorInput)
    .set({ state: 'consumed', conversationId: '2', entryId: '1' })
    .where(eq(coordinatorInput.id, stepId))
    .run();
  H.s.db
    .update(chiefThread)
    .set({ activeRun: { phase: 'chief', stepId, claimedAt }, updatedAt: claimedAt })
    .where(eq(chiefThread.id, H.threadId))
    .run();

  expect(
    endDeadChiefTurn(
      { db: H.s.db, hub: H.s.hub, machineHub: H.s.machineHub },
      H.teamId,
      H.threadId,
      now,
    ),
  ).toBe(true);
  expect(
    H.s.db
      .select()
      .from(chiefMessage)
      .where(eq(chiefMessage.id, `chief-stop-${stepId}`))
      .get(),
  ).toBeDefined();
  // The consumed receipt stays as durable history; only the live claim is settled.
  expect(coordinatorRow(stepId).state).toBe('consumed');
  expect(
    H.s.db
      .select({ activeRun: chiefThread.activeRun })
      .from(chiefThread)
      .where(eq(chiefThread.id, H.threadId))
      .get()?.activeRun,
  ).toBeNull();
});

test('a claimed turn that is still streaming text is not ended by a follow-up sent after the dead-turn window', () => {
  const now = nowMs();
  const sent = sendChiefMessage({ db: H.s.db, user: H.s.user, hub: H.s.hub }, H.teamId, {
    threadId: H.threadId,
    content: 'Long answer.',
  });
  const stepId = sent.message.id;
  const claimedAt = now - DEAD_TURN_MS - 5_000;
  H.s.db
    .update(coordinatorInput)
    .set({ state: 'consumed', conversationId: '2', entryId: '1' })
    .where(eq(coordinatorInput.id, stepId))
    .run();
  H.s.db
    .update(chiefThread)
    .set({ activeRun: { phase: 'chief', stepId, claimedAt }, updatedAt: claimedAt })
    .where(eq(chiefThread.id, H.threadId))
    .run();
  // The model is mid-answer: a text delta arrived moments ago.
  H.s.convHub.publishTextDelta(H.threadId, 'still writing');

  expect(
    endDeadChiefTurn(
      { db: H.s.db, hub: H.s.hub, machineHub: H.s.machineHub, convHub: H.s.convHub },
      H.teamId,
      H.threadId,
      now,
    ),
  ).toBe(false);
  expect(
    H.s.db
      .select()
      .from(chiefMessage)
      .where(eq(chiefMessage.id, `chief-stop-${stepId}`))
      .get(),
  ).toBeUndefined();
  expect(hasRunningChiefTurn(H.s.db, H.threadId)).toBe(true);
});

test('a follow-up composer message after a finished turn queues as pending instead of steering', () => {
  const first = sendChiefMessage({ db: H.s.db, user: H.s.user, hub: H.s.hub }, H.teamId, {
    threadId: H.threadId,
    content: 'First turn.',
  });
  H.s.db
    .update(coordinatorInput)
    .set({ state: 'consumed', conversationId: '2', entryId: '1' })
    .where(eq(coordinatorInput.id, first.message.id))
    .run();
  H.s.db
    .update(chiefThread)
    .set({ activeRun: { phase: 'chief', stepId: first.message.id, claimedAt: nowMs() - 500 } })
    .where(eq(chiefThread.id, H.threadId))
    .run();
  finishChiefTurn({ db: H.s.db }, H.threadId, { status: 'success' }, 'pi');

  const followUp = sendChiefMessageFromComposer(H.s.svc, H.teamId, {
    threadId: H.threadId,
    content: 'Follow-up turn.',
  });

  expect(followUp.replayed).toBe(false);
  expect(coordinatorRow(followUp.result.message.id)).toMatchObject({
    kind: 'initial',
    stepId: followUp.result.message.id,
    state: 'pending',
  });
});

test('a follow-up composer message preserves activeRun.stepId and steers the running turn', () => {
  const first = sendChiefMessage({ db: H.s.db, user: H.s.user, hub: H.s.hub }, H.teamId, {
    threadId: H.threadId,
    content: 'Running turn.',
  });
  const claimedAt = nowMs() - 1_000;
  H.s.db
    .update(coordinatorInput)
    .set({ state: 'consumed', conversationId: '2', entryId: '1' })
    .where(eq(coordinatorInput.id, first.message.id))
    .run();
  H.s.db
    .update(chiefThread)
    .set({ activeRun: { phase: 'chief', stepId: first.message.id, claimedAt } })
    .where(eq(chiefThread.id, H.threadId))
    .run();
  const signal = vi.fn();
  setCoordinatorSignal(signal);

  const followUp = sendChiefMessageFromComposer(H.s.svc, H.teamId, {
    threadId: H.threadId,
    content: 'Steer running turn.',
  });

  expect(followUp.replayed).toBe(false);
  expect(signal).toHaveBeenCalledWith(H.threadId, 'steer');
  expect(coordinatorRow(followUp.result.message.id)).toMatchObject({
    kind: 'steer',
    stepId: first.message.id,
    state: 'pending',
  });
  expect(
    H.s.db
      .select({ activeRun: chiefThread.activeRun })
      .from(chiefThread)
      .where(eq(chiefThread.id, H.threadId))
      .get()?.activeRun,
  ).toEqual({ phase: 'chief', stepId: first.message.id, claimedAt });
});
