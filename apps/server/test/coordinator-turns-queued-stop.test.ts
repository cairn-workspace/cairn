import { ASK_USER_QUESTION_KIND } from '@cairn/shared';
import { eq } from 'drizzle-orm';
import { describe, expect, test } from 'vitest';
import { chiefMessage, chiefThread, coordinatorInput } from '../src/db/schema.js';
import { newUuidv7, nowMs } from '../src/lib/ids.js';
import { askQuestionContentOf } from '../src/services/coordinator/coordinator-question-store.js';
import { stopChiefTurn } from '../src/services/coordinator/coordinator-turns.js';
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

describe('coordinator-turns queued stop preserves running turn (#5910)', () => {
  test('stopChiefTurn with queued messageId preserves running turn activeRun and pending questions', () => {
    const runningMsgId = newUuidv7();
    const queuedMsgId = newUuidv7();
    insertUserMessage(runningMsgId);
    insertUserMessage(queuedMsgId);
    const running = insertCoordinatorInput({ state: 'consumed', ownerMessageIds: [runningMsgId] });
    const queued = insertCoordinatorInput({ state: 'pending', ownerMessageIds: [queuedMsgId] });
    setActiveRun({ phase: 'chief', stepId: running.stepId });
    H.s.db
      .insert(chiefMessage)
      .values({
        id: 'ask-parked-running-keep',
        threadId: H.threadId,
        role: 'assistant',
        content: JSON.stringify({
          kind: ASK_USER_QUESTION_KIND,
          requestId: 'ask-parked-running-keep',
          status: 'pending',
          questions: [{ header: 'Scope', question: 'Keep waiting?', options: [{ label: 'Yes' }] }],
          answers: null,
          parkedAt: nowMs(),
        }),
        createdAt: nowMs(),
      })
      .run();

    const res = stopChiefTurn(
      deps(() => true),
      H.teamId,
      H.threadId,
      queuedMsgId,
    );
    expect(res).toEqual({ delegated: false });
    expect(
      H.s.db.select().from(coordinatorInput).where(eq(coordinatorInput.id, queued.id)).get()?.state,
    ).toBe('released');
    expect(
      H.s.db.select().from(coordinatorInput).where(eq(coordinatorInput.id, running.id)).get()
        ?.state,
    ).toBe('consumed');
    expect(currentActiveRun()).toEqual({ phase: 'chief', stepId: running.stepId });
    const card = askQuestionContentOf(
      H.s.db.select().from(chiefMessage).where(eq(chiefMessage.id, 'ask-parked-running-keep')).get()
        ?.content,
    );
    expect(card?.status).toBe('pending');
  });

  test('stopChiefTurn with queued messageId settles activeRun and cancels pending questions when no other turn is claimed', () => {
    const queuedMsgId = newUuidv7();
    insertUserMessage(queuedMsgId);
    const queued = insertCoordinatorInput({ state: 'pending', ownerMessageIds: [queuedMsgId] });
    setActiveRun({ phase: 'chief', stepId: 'unmatched-step-id' });
    H.s.db
      .insert(chiefMessage)
      .values({
        id: 'ask-parked-solo-cancel',
        threadId: H.threadId,
        role: 'assistant',
        content: JSON.stringify({
          kind: ASK_USER_QUESTION_KIND,
          requestId: 'ask-parked-solo-cancel',
          status: 'pending',
          questions: [{ header: 'Scope', question: 'Cancel me?', options: [{ label: 'Yes' }] }],
          answers: null,
          parkedAt: nowMs(),
        }),
        createdAt: nowMs(),
      })
      .run();

    const res = stopChiefTurn(
      deps(() => true),
      H.teamId,
      H.threadId,
      queuedMsgId,
    );
    expect(res).toEqual({ delegated: false });
    expect(
      H.s.db.select().from(coordinatorInput).where(eq(coordinatorInput.id, queued.id)).get()?.state,
    ).toBe('released');
    expect(currentActiveRun()).toBeNull();
    const card = askQuestionContentOf(
      H.s.db.select().from(chiefMessage).where(eq(chiefMessage.id, 'ask-parked-solo-cancel')).get()
        ?.content,
    );
    expect(card?.status).toBe('cancelled');
  });
});
