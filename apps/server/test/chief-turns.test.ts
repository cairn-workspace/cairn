import { ASK_USER_QUESTION_KIND, CHIEF_MESSAGE_READ, NOTHING_TO_STOP } from '@cairn/shared';
import { eq } from 'drizzle-orm';
import { describe, expect, test } from 'vitest';
import { chiefMessage, chiefThread, coordinatorInput } from '../src/db/schema.js';
import { HttpError } from '../src/lib/errors.js';
import { newUuidv7, nowMs } from '../src/lib/ids.js';
import {
  askQuestionContentOf,
  CHIEF_TURN_END_REASON,
} from '../src/services/coordinator/coordinator-question-store.js';
import {
  chiefPendingMessages,
  hasEarlierLiveChiefStep,
  hasRunningChiefTurn,
  type StepRow,
  steerChiefMessage,
  stopChiefTurn,
  sweepOverlongChiefTurns,
  waitingStepOf,
  withdrawChiefMessage,
} from '../src/services/coordinator/coordinator-turns.js';
import { H, registerChiefHarness } from './chief-harness.js';

registerChiefHarness();

function deps(isCoordinatorThreadActive?: (threadId: string) => boolean) {
  return {
    db: H.s.db,
    hub: H.s.hub,
    convHub: H.s.convHub,
    machineHub: H.s.machineHub,
    user: H.s.user,
    isCoordinatorThreadActive,
  };
}

function setActiveRun(activeRun: { phase: string; stepId?: string } | null) {
  H.s.db
    .update(chiefThread)
    .set({ activeRun, updatedAt: nowMs() })
    .where(eq(chiefThread.id, H.threadId))
    .run();
}

function currentActiveRun() {
  return (
    H.s.db.select().from(chiefThread).where(eq(chiefThread.id, H.threadId)).get()?.activeRun ?? null
  );
}

function insertCoordinatorInput(opts: {
  state: 'pending' | 'consumed' | 'released';
  ownerMessageIds?: string[];
  kind?: 'initial' | 'steer';
  stepId?: string;
}) {
  const id = newUuidv7();
  const stepId = opts.stepId ?? newUuidv7();
  H.s.db
    .insert(coordinatorInput)
    .values({
      id,
      threadId: H.threadId,
      stepId,
      kind: opts.kind ?? 'initial',
      ownerMessageIds: opts.ownerMessageIds ?? [],
      content: 'hello',
      conversationId: H.threadId,
      state: opts.state,
      entryId: opts.state === 'consumed' ? newUuidv7() : null,
      createdAt: nowMs(),
    })
    .run();
  return { id, stepId };
}

function insertUserMessage(id: string) {
  H.s.db
    .insert(chiefMessage)
    .values({
      id,
      threadId: H.threadId,
      role: 'user',
      content: 'hello',
      createdAt: nowMs(),
    })
    .run();
}

describe('stopChiefTurn & sweepOverlongChiefTurns orphaned activeRun recovery', () => {
  test('throws 409 NOTHING_TO_STOP when activeRun is null and no live steps exist', () => {
    setActiveRun(null);
    let err: unknown;
    try {
      stopChiefTurn(
        deps(() => false),
        H.teamId,
        H.threadId,
      );
    } catch (e) {
      err = e;
    }
    expect(err).toBeInstanceOf(HttpError);
    expect((err as HttpError).status).toBe(409);
    expect((err as HttpError).reason).toBe(NOTHING_TO_STOP);
  });

  test('stopChiefTurn settles orphaned activeRun when no claimed or queued steps exist', () => {
    setActiveRun({ phase: 'thinking', stepId: 'run-orphan-1' });
    const res = stopChiefTurn(
      deps(() => false),
      H.teamId,
      H.threadId,
    );
    expect(res).toEqual({ delegated: false });
    expect(currentActiveRun()).toBeNull();
  });

  test('stopChiefTurn with messageId handles queued-only and empty orphaned activeRun states', () => {
    const msgId = newUuidv7();
    insertUserMessage(msgId);
    insertCoordinatorInput({ state: 'pending', ownerMessageIds: [msgId] });
    setActiveRun({ phase: 'thinking', stepId: 'run-queued-1' });

    const res1 = stopChiefTurn(
      deps(() => false),
      H.teamId,
      H.threadId,
      'nonexistent-msg',
    );
    expect(res1).toEqual({ delegated: false });
    expect(currentActiveRun()).toEqual({ phase: 'thinking', stepId: 'run-queued-1' });

    const res2 = stopChiefTurn(
      deps(() => false),
      H.teamId,
      H.threadId,
      msgId,
    );
    expect(res2).toEqual({ delegated: false });

    setActiveRun({ phase: 'thinking', stepId: 'run-orphan-2' });
    const res3 = stopChiefTurn(
      deps(() => false),
      H.teamId,
      H.threadId,
      'nonexistent-msg',
    );
    expect(res3).toEqual({ delegated: false });
    expect(currentActiveRun()).toBeNull();
  });

  test('stopChiefTurn on claimed turn settles activeRun when supervisor is inactive, keeps pending when active', () => {
    const msgId1 = newUuidv7();
    const msgId2 = newUuidv7();
    insertUserMessage(msgId1);
    insertUserMessage(msgId2);
    const claimed1 = insertCoordinatorInput({ state: 'consumed', ownerMessageIds: [msgId1] });
    const pending = insertCoordinatorInput({ state: 'pending', ownerMessageIds: [msgId2] });
    setActiveRun({ phase: 'thinking', stepId: claimed1.stepId });

    const resActive = stopChiefTurn(
      deps(() => true),
      H.teamId,
      H.threadId,
    );
    expect(resActive).toEqual({ delegated: false });
    expect(
      H.s.db.select().from(coordinatorInput).where(eq(coordinatorInput.id, pending.id)).get()
        ?.state,
    ).toBe('pending');
    expect(currentActiveRun()).toEqual({ phase: 'thinking', stepId: claimed1.stepId });

    const claimed2 = insertCoordinatorInput({ state: 'consumed', ownerMessageIds: [msgId1] });
    setActiveRun({ phase: 'thinking', stepId: claimed2.stepId });
    const resInactiveMsg = stopChiefTurn(
      deps(() => false),
      H.teamId,
      H.threadId,
      msgId1,
    );
    expect(resInactiveMsg).toEqual({ delegated: false });
    expect(
      H.s.db.select().from(coordinatorInput).where(eq(coordinatorInput.id, pending.id)).get()
        ?.state,
    ).toBe('pending');
    expect(currentActiveRun()).toEqual({ phase: 'chief' });

    const claimed3 = insertCoordinatorInput({ state: 'consumed', ownerMessageIds: [msgId1] });
    setActiveRun({ phase: 'thinking', stepId: claimed3.stepId });
    const resInactiveAll = stopChiefTurn(
      deps(() => false),
      H.teamId,
      H.threadId,
    );
    expect(resInactiveAll).toEqual({ delegated: false });
    expect(currentActiveRun()).toBeNull();
    expect(
      H.s.db.select().from(coordinatorInput).where(eq(coordinatorInput.id, pending.id)).get()
        ?.state,
    ).toBe('released');
  });

  test('stopChiefTurn cancels parked pending questions on the stopped turn with turn_ended', () => {
    const claimed = insertCoordinatorInput({ state: 'consumed' });
    setActiveRun({ phase: 'thinking', stepId: claimed.stepId });
    H.s.db
      .insert(chiefMessage)
      .values({
        id: 'ask-parked-stop-1',
        threadId: H.threadId,
        role: 'assistant',
        content: JSON.stringify({
          kind: ASK_USER_QUESTION_KIND,
          requestId: 'ask-parked-stop-1',
          status: 'pending',
          questions: [{ header: 'Scope', question: 'Which scope?', options: [{ label: 'A' }] }],
          answers: null,
          parkedAt: nowMs(),
        }),
        createdAt: nowMs(),
      })
      .run();

    stopChiefTurn(
      deps(() => false),
      H.teamId,
      H.threadId,
    );

    const stoppedCard = askQuestionContentOf(
      H.s.db.select().from(chiefMessage).where(eq(chiefMessage.id, 'ask-parked-stop-1')).get()
        ?.content,
    );
    expect(stoppedCard?.status).toBe('cancelled');
    expect(stoppedCard?.cancelKind).toBe('turn_ended');
    expect(stoppedCard?.cancelReason).toBe(CHIEF_TURN_END_REASON);
  });

  test('sweepOverlongChiefTurns settles orphaned activeRun when no pending input exists, keeps when pending exists', () => {
    setActiveRun({ phase: 'thinking', stepId: 'run-sweep-orphan' });
    sweepOverlongChiefTurns(
      deps(() => false),
      nowMs(),
    );
    expect(currentActiveRun()).toBeNull();

    setActiveRun({ phase: 'thinking', stepId: 'run-sweep-pending' });
    insertCoordinatorInput({ state: 'pending' });
    sweepOverlongChiefTurns(
      deps(() => false),
      nowMs(),
    );
    expect(currentActiveRun()).toEqual({ phase: 'thinking', stepId: 'run-sweep-pending' });
  });
});

describe('hasRunningChiefTurn, hasEarlierLiveChiefStep & chiefPendingMessages', () => {
  function stepCandidate(stepId: string): StepRow {
    return {
      id: stepId,
      buildId: H.threadId,
      kind: 'chief',
      status: 'pending',
      machineId: null,
      prompt: 'hello',
      ownerMessageIds: [],
      claimedAt: null,
      createdAt: nowMs(),
      finishedAt: null,
      holdReason: null,
    };
  }

  test('hasRunningChiefTurn is true only for consumed initial input, false for pending or consumed steer', () => {
    expect(hasRunningChiefTurn(H.s.db, H.threadId)).toBe(false);

    insertCoordinatorInput({ state: 'pending', kind: 'initial' });
    expect(hasRunningChiefTurn(H.s.db, H.threadId)).toBe(false);

    insertCoordinatorInput({ state: 'consumed', kind: 'steer' });
    expect(hasRunningChiefTurn(H.s.db, H.threadId)).toBe(false);

    const running = insertCoordinatorInput({ state: 'consumed', kind: 'initial' });
    setActiveRun({ phase: 'thinking', stepId: running.stepId });
    expect(hasRunningChiefTurn(H.s.db, H.threadId)).toBe(true);
  });

  test('hasEarlierLiveChiefStep distinguishes head pending initial turn from later queued turns', () => {
    const first = insertCoordinatorInput({ state: 'pending', kind: 'initial' });
    const second = insertCoordinatorInput({ state: 'pending', kind: 'initial' });

    expect(hasEarlierLiveChiefStep(H.s.db, stepCandidate(first.stepId))).toBe(false);
    expect(hasEarlierLiveChiefStep(H.s.db, stepCandidate(second.stepId))).toBe(true);
    expect(hasEarlierLiveChiefStep(H.s.db, stepCandidate('missing-step-id'))).toBe(false);
  });

  test('chiefPendingMessages reports queued pending and steering steer messages while skipping claimed, steer_sent, and missing user rows', () => {
    const runningMsg = newUuidv7();
    const headMsg = newUuidv7();
    const secondMsg = newUuidv7();
    const pendingSteerMsg = newUuidv7();
    const consumedSteerMsg = newUuidv7();
    const assistantMsg = newUuidv7();
    insertUserMessage(runningMsg);
    insertUserMessage(headMsg);
    insertUserMessage(secondMsg);
    insertUserMessage(pendingSteerMsg);
    insertUserMessage(consumedSteerMsg);
    H.s.db
      .insert(chiefMessage)
      .values({
        id: assistantMsg,
        threadId: H.threadId,
        role: 'assistant',
        content: 'reply',
        createdAt: nowMs(),
      })
      .run();

    insertCoordinatorInput({ state: 'pending', kind: 'initial', ownerMessageIds: [headMsg] });
    expect(chiefPendingMessages(H.s.db, H.threadId)).toEqual([]);

    insertCoordinatorInput({
      state: 'pending',
      kind: 'initial',
      ownerMessageIds: [secondMsg, assistantMsg, 'missing-msg-id'],
    });
    insertCoordinatorInput({ state: 'pending', kind: 'steer', ownerMessageIds: [pendingSteerMsg] });
    insertCoordinatorInput({
      state: 'consumed',
      kind: 'steer',
      ownerMessageIds: [consumedSteerMsg],
    });

    expect(chiefPendingMessages(H.s.db, H.threadId)).toEqual([
      { messageId: secondMsg, state: 'queued' },
      { messageId: pendingSteerMsg, state: 'steering' },
    ]);

    const running = insertCoordinatorInput({
      state: 'consumed',
      kind: 'initial',
      ownerMessageIds: [runningMsg],
    });
    setActiveRun({ phase: 'thinking', stepId: running.stepId });
    expect(chiefPendingMessages(H.s.db, H.threadId)).toEqual([
      { messageId: headMsg, state: 'queued' },
      { messageId: secondMsg, state: 'queued' },
      { messageId: pendingSteerMsg, state: 'steering' },
    ]);
  });
});

describe('waitingStepOf, withdrawChiefMessage & steerChiefMessage', () => {
  test('waitingStepOf returns unstarted step owning messageId and throws 409 CHIEF_MESSAGE_READ when claimed', () => {
    const pendingMsg = newUuidv7();
    const runningMsg = newUuidv7();
    insertUserMessage(pendingMsg);
    insertUserMessage(runningMsg);
    const pending = insertCoordinatorInput({
      state: 'pending',
      kind: 'initial',
      ownerMessageIds: [pendingMsg],
    });
    const running = insertCoordinatorInput({
      state: 'consumed',
      kind: 'initial',
      ownerMessageIds: [runningMsg],
    });
    setActiveRun({ phase: 'thinking', stepId: running.stepId });

    expect(waitingStepOf(H.s.db, H.threadId, pendingMsg).id).toBe(pending.id);
    expect(() => waitingStepOf(H.s.db, H.threadId, runningMsg)).toThrowError(HttpError);
    try {
      waitingStepOf(H.s.db, H.threadId, runningMsg);
    } catch (err) {
      expect((err as HttpError).status).toBe(409);
      expect((err as HttpError).reason).toBe(CHIEF_MESSAGE_READ);
    }
  });

  test('withdrawChiefMessage deletes pending user message, releases input, and rejects ended/running/non-user messages', async () => {
    const pendingMsg = newUuidv7();
    const endedMsg = newUuidv7();
    const runningMsg = newUuidv7();
    const steerSentMsg = newUuidv7();
    const assistantMsg = newUuidv7();
    insertUserMessage(pendingMsg);
    insertUserMessage(endedMsg);
    insertUserMessage(runningMsg);
    insertUserMessage(steerSentMsg);
    H.s.db
      .insert(chiefMessage)
      .values({
        id: assistantMsg,
        threadId: H.threadId,
        role: 'assistant',
        content: 'reply',
        createdAt: nowMs(),
      })
      .run();

    const pending = insertCoordinatorInput({
      state: 'pending',
      kind: 'initial',
      ownerMessageIds: [pendingMsg],
    });
    const running = insertCoordinatorInput({
      state: 'consumed',
      kind: 'initial',
      ownerMessageIds: [runningMsg],
    });
    setActiveRun({ phase: 'thinking', stepId: running.stepId });
    insertCoordinatorInput({
      state: 'consumed',
      kind: 'steer',
      ownerMessageIds: [steerSentMsg],
      stepId: running.stepId,
    });

    await expect(withdrawChiefMessage(deps(), H.teamId, H.threadId, pendingMsg)).resolves.toEqual({
      ok: true,
    });
    expect(
      H.s.db.select().from(chiefMessage).where(eq(chiefMessage.id, pendingMsg)).get(),
    ).toBeUndefined();
    expect(
      H.s.db.select().from(coordinatorInput).where(eq(coordinatorInput.id, pending.id)).get()
        ?.state,
    ).toBe('released');

    await expect(
      withdrawChiefMessage(deps(), H.teamId, H.threadId, assistantMsg),
    ).rejects.toMatchObject({ status: 404 });
    await expect(
      withdrawChiefMessage(deps(), H.teamId, H.threadId, endedMsg),
    ).rejects.toMatchObject({
      status: 409,
      reason: NOTHING_TO_STOP,
    });
    setActiveRun({ phase: 'thinking', stepId: running.stepId });
    await expect(
      withdrawChiefMessage(deps(), H.teamId, H.threadId, runningMsg),
    ).rejects.toMatchObject({ status: 409, reason: CHIEF_MESSAGE_READ });
    await expect(
      withdrawChiefMessage(deps(), H.teamId, H.threadId, steerSentMsg),
    ).rejects.toMatchObject({ status: 409, reason: CHIEF_MESSAGE_READ });
  });

  test('steerChiefMessage returns steered:false without running turn and steered:true when running turn can be steered', () => {
    const queuedMsg = newUuidv7();
    insertUserMessage(queuedMsg);
    const queued = insertCoordinatorInput({
      state: 'pending',
      kind: 'initial',
      ownerMessageIds: [queuedMsg],
    });

    expect(steerChiefMessage(deps(), H.teamId, H.threadId, queuedMsg, 'steer')).toEqual({
      steered: false,
    });

    const running = insertCoordinatorInput({ state: 'consumed', kind: 'initial' });
    setActiveRun({ phase: 'thinking', stepId: running.stepId });

    expect(steerChiefMessage(deps(), H.teamId, H.threadId, queuedMsg, 'steer')).toEqual({
      steered: true,
    });
    expect(
      H.s.db.select().from(coordinatorInput).where(eq(coordinatorInput.id, queued.id)).get()?.kind,
    ).toBe('steer');
  });
});
