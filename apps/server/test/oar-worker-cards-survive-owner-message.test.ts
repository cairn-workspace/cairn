import { eq } from 'drizzle-orm';
import { describe, expect, test } from 'vitest';
import { chiefMessage, machine, session as sessionTable } from '../src/db/schema.js';
import { sha256Hex } from '../src/lib/crypto.js';
import { newRecordId, nowMs } from '../src/lib/ids.js';
import {
  ASK_CLOSED_BY_MESSAGE_REASON,
  askQuestionContentOf,
  cancelPendingQuestions,
} from '../src/services/chief-question-store.js';
import { createOrGetQuestion } from '../src/services/chief-questions.js';
import { forwardOarApproval, forwardOarQuestion } from '../src/services/oar-control-plane-hooks.js';
import { settleOarSessionAfterControl } from '../src/services/queued-send.js';
import { H, registerChiefHarness } from './chief-harness.js';
import { insertMachine, req } from './helpers.js';

registerChiefHarness();

const TASK_ENDED_REASON = '任务已结束';

const WORKER_QUESTION = [
  {
    header: 'Scope',
    question: 'Which branch should this run on?',
    options: [{ label: 'main' }, { label: 'release' }],
  },
];

function insertWorker(machineId: string): string {
  const id = newRecordId();
  const at = nowMs();
  H.s.db
    .insert(sessionTable)
    .values({
      id,
      teamId: H.teamId,
      kind: 'worker',
      runtime: 'antigravity',
      machineId,
      status: 'active',
      runEpoch: 1,
      epochCursors: {},
      createdAt: at,
      updatedAt: at,
    })
    .run();
  return id;
}

function machineToken(machineId: string): string {
  const token = `machine-token-${machineId}`;
  H.s.db
    .update(machine)
    .set({ tokenHash: sha256Hex(token) })
    .where(eq(machine.id, machineId))
    .run();
  return token;
}

function cardOf(requestId: string) {
  const row = H.s.db.select().from(chiefMessage).where(eq(chiefMessage.id, requestId)).get();
  return row === undefined ? null : askQuestionContentOf(row.content);
}

function workerCards(sessionId: string) {
  const deps = { db: H.s.db, hub: H.s.hub, convHub: H.s.convHub, user: H.s.user };
  return {
    question: forwardOarQuestion(deps, {
      teamId: H.teamId,
      sessionId,
      record: { kind: 'ask_user', requestId: 'oar-q-owner-chat', questions: WORKER_QUESTION },
    }),
    approval: forwardOarApproval(deps, {
      teamId: H.teamId,
      sessionId,
      record: { requestId: 'approval-owner-chat', text: 'Deploy this build?' },
    }),
  };
}

async function ownerMessage(content: string): Promise<void> {
  const sent = await req(H.s.app, 'POST', `/api/conversations/${H.threadId}/messages`, { content });
  expect(sent.status).toBeLessThan(300);
}

describe('OAR worker cards follow the task, not the conversation', () => {
  test('a worker question and approval stay pending while the owner chats in the same thread', async () => {
    const machineId = insertMachine(H.s, { name: 'worker-cards-owner-chat' });
    const sessionId = insertWorker(machineId);
    const cards = workerCards(sessionId);
    expect(cards.question.threadId).toBe(H.threadId);

    await ownerMessage('meanwhile, check the deploy');

    expect(cardOf(cards.question.requestId)?.status).toBe('pending');
    expect(cardOf(cards.approval.cardId)?.status).toBe('pending');

    // The Coordinator turn that message starts also ends without touching task cards.
    cancelPendingQuestions({ db: H.s.db }, H.threadId, '回合已结束', { includeParked: true });
    expect(cardOf(cards.question.requestId)?.status).toBe('pending');
    expect(cardOf(cards.approval.cardId)?.status).toBe('pending');
  });

  test('a Coordinator question card in that thread still closes on the owner message', async () => {
    createOrGetQuestion(
      { db: H.s.db },
      {
        threadId: H.threadId,
        requestId: 'coordinator-owner-chat',
        questions: WORKER_QUESTION,
        askedFor: ['coordinator-owner-chat'],
      },
    );

    await ownerMessage('unrelated, check the deploy');

    expect(cardOf('coordinator-owner-chat')?.status).toBe('cancelled');
    expect(cardOf('coordinator-owner-chat')?.cancelReason).toBe(ASK_CLOSED_BY_MESSAGE_REASON);
  });

  test('a worker card closes when its session reports completed and other cards stay open', async () => {
    const machineId = insertMachine(H.s, { name: 'worker-cards-session-end' });
    const sessionId = insertWorker(machineId);
    const cards = workerCards(sessionId);
    createOrGetQuestion(
      { db: H.s.db },
      {
        threadId: H.threadId,
        requestId: 'coordinator-beside-task',
        questions: WORKER_QUESTION,
        askedFor: ['coordinator-beside-task'],
      },
    );

    const reported = await H.s.app.request(`/api/machine/oar/sessions/${sessionId}/status`, {
      method: 'POST',
      headers: {
        authorization: `Bearer ${machineToken(machineId)}`,
        'content-type': 'application/json',
      },
      body: JSON.stringify({ sessionId, status: 'completed' }),
    });
    expect(reported.status).toBe(200);

    expect(cardOf(cards.question.requestId)?.status).toBe('cancelled');
    expect(cardOf(cards.question.requestId)?.cancelReason).toBe(TASK_ENDED_REASON);
    expect(cardOf(cards.approval.cardId)?.status).toBe('cancelled');
    expect(cardOf(cards.approval.cardId)?.cancelReason).toBe(TASK_ENDED_REASON);
    expect(cardOf('coordinator-beside-task')?.status).toBe('pending');
  });

  test('a worker card closes when the owner stops the task', () => {
    const machineId = insertMachine(H.s, { name: 'worker-cards-stopped' });
    const sessionId = insertWorker(machineId);
    const cards = workerCards(sessionId);

    settleOarSessionAfterControl({ db: H.s.db, convHub: H.s.convHub }, sessionId, 'dispose');

    expect(cardOf(cards.question.requestId)?.status).toBe('cancelled');
    expect(cardOf(cards.question.requestId)?.cancelReason).toBe(TASK_ENDED_REASON);
    expect(cardOf(cards.approval.cardId)?.status).toBe('cancelled');
    expect(cardOf(cards.approval.cardId)?.cancelReason).toBe(TASK_ENDED_REASON);
  });
});
