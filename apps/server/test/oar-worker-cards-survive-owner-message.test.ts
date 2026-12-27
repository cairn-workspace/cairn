import { join } from 'node:path';
import { eq } from 'drizzle-orm';
import { describe, expect, test } from 'vitest';
import {
  build as buildTable,
  chiefMessage,
  machine,
  session as sessionTable,
  todo as todoTable,
} from '../src/db/schema.js';
import { sha256Hex } from '../src/lib/crypto.js';
import { newRecordId, nowMs } from '../src/lib/ids.js';
import {
  ASK_CLOSED_BY_MESSAGE_REASON,
  askQuestionContentOf,
  cancelPendingQuestions,
  parkPendingOarQuestionsForSession,
} from '../src/services/coordinator/coordinator-question-store.js';
import { createOrGetQuestion } from '../src/services/coordinator/coordinator-questions.js';
import {
  forwardOarApproval,
  forwardOarQuestion,
  oarQuestionRefOf,
} from '../src/services/oar/oar-control-plane-hooks.js';
import { OarStreamStore } from '../src/services/oar/oar-stream-store.js';
import {
  type OarWorkerDispatchDeps,
  relayOarWorkerInput,
} from '../src/services/oar/oar-worker-dispatch.js';
import { parkOarWorkerTodoForQuestion } from '../src/services/oar/oar-worker-todo-sync.js';
import { requestStop } from '../src/services/tasks/build-stop.js';
import { listTasks } from '../src/services/tasks/tasks.js';
import { createTodo } from '../src/services/tasks/todos.js';
import { H, registerChiefHarness } from './chief-harness.js';
import { insertMachine, req } from './helpers.js';

registerChiefHarness();

const TASK_ENDED_REASON = 'The task ended.';

const WORKER_QUESTION = [
  {
    header: 'Scope',
    question: 'Which branch should this run on?',
    options: [{ label: 'main' }, { label: 'release' }],
  },
];

function insertWorker(
  machineId: string,
  status: (typeof sessionTable.$inferSelect)['status'] = 'active',
): string {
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
      status,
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

function postRunnerStatus(machineId: string, sessionId: string, status: string) {
  return H.s.app.request(`/api/machine/oar/sessions/${sessionId}/status`, {
    method: 'POST',
    headers: {
      authorization: `Bearer ${machineToken(machineId)}`,
      'content-type': 'application/json',
    },
    body: JSON.stringify({ sessionId, status, runEpoch: 1 }),
  });
}

function cardOf(requestId: string) {
  const row = H.s.db.select().from(chiefMessage).where(eq(chiefMessage.id, requestId)).get();
  return row === undefined ? null : askQuestionContentOf(row.content);
}

function workerCards(sessionId: string, requestIds = ['oar-q-owner-chat', 'approval-owner-chat']) {
  const deps = { db: H.s.db, hub: H.s.hub, convHub: H.s.convHub, user: H.s.user };
  const [questionId, approvalId] = requestIds;
  return {
    question: forwardOarQuestion(deps, {
      teamId: H.teamId,
      sessionId,
      record: { kind: 'ask_user', requestId: questionId as string, questions: WORKER_QUESTION },
    }),
    approval: forwardOarApproval(deps, {
      teamId: H.teamId,
      sessionId,
      record: { requestId: approvalId as string, text: 'Deploy this build?' },
    }),
  };
}

async function ownerMessage(content: string): Promise<void> {
  const sent = await req(H.s.app, 'POST', `/api/conversations/${H.threadId}/messages`, { content });
  expect(sent.status).toBeLessThan(300);
}

describe('Tasks lists a worker question once', () => {
  test('the question rides on its task row instead of a second standalone row', () => {
    const machineId = insertMachine(H.s, { name: 'worker-question-once' });
    const sessionId = insertWorker(machineId);
    const task = createTodo(H.s.svc, {
      teamId: H.teamId,
      projectId: H.projectId,
      title: 'tiny: 新增 div(a,b)',
      spec: 'div',
      createdBy: H.userId,
      ownerId: H.userId,
    });
    H.s.db
      .update(todoTable)
      .set({ phase: 'building', latestBuildId: sessionId })
      .where(eq(todoTable.id, task.id))
      .run();
    const deps = { db: H.s.db, hub: H.s.hub, convHub: H.s.convHub, user: H.s.user };
    const forwarded = forwardOarQuestion(deps, {
      teamId: H.teamId,
      sessionId,
      record: { kind: 'ask_user', requestId: 'oar-q-once', questions: WORKER_QUESTION },
    });
    parkOarWorkerTodoForQuestion(
      { ...deps, machineHub: H.s.machineHub },
      { id: sessionId, teamId: H.teamId },
    );

    const { entries } = listTasks(H.s.svc, H.teamId);
    expect(entries.filter((entry) => entry.kind === 'question')).toEqual([]);
    expect(entries.find((entry) => entry.kind === 'todo' && entry.id === task.id)).toMatchObject({
      section: 'needs_input',
      projectId: H.projectId,
      question: {
        requestId: forwarded.requestId,
        threadId: forwarded.threadId,
        projectId: null,
        text: 'Which branch should this run on?',
      },
    });
  });
});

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
    expect(cardOf('coordinator-owner-chat')?.cancelKind).toBe('superseded_by_message');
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

    const reported = await postRunnerStatus(machineId, sessionId, 'completed');
    expect(reported.status).toBe(200);

    expect(cardOf(cards.question.requestId)?.status).toBe('cancelled');
    expect(cardOf(cards.question.requestId)?.cancelKind).toBe('task_ended');
    expect(cardOf(cards.question.requestId)?.cancelReason).toBe(TASK_ENDED_REASON);
    expect(cardOf(cards.approval.cardId)?.status).toBe('cancelled');
    expect(cardOf(cards.approval.cardId)?.cancelKind).toBe('task_ended');
    expect(cardOf(cards.approval.cardId)?.cancelReason).toBe(TASK_ENDED_REASON);
    expect(cardOf('coordinator-beside-task')?.status).toBe('pending');
  });

  test('stopping a task whose worker waits on a card closes the card through the public stop path', async () => {
    const machineId = insertMachine(H.s, { name: 'worker-cards-waiting-stop' });
    const sessionId = insertWorker(machineId, 'waiting_question');
    const events: unknown[] = [];
    const release = H.s.machineHub.subscribeMachine(H.teamId, machineId, (event) => {
      events.push(event);
    });
    const at = nowMs();
    H.s.db
      .insert(todoTable)
      .values({
        id: 'todo-waiting-stop',
        teamId: H.teamId,
        projectId: H.projectId,
        title: 'waiting task',
        phase: 'needs_input',
        phaseAt: at,
        seqNum: 1,
        latestBuildId: sessionId,
      })
      .run();
    H.s.db
      .insert(buildTable)
      .values({
        id: sessionId,
        todoId: 'todo-waiting-stop',
        withPlan: false,
        triggerSource: 'user',
        createdAt: at,
      })
      .run();
    const cards = workerCards(sessionId);

    try {
      const stopped = requestStop(
        H.s.svc,
        sessionId,
        { discard: true },
        {
          actor: 'person',
          reason: 'stop this task',
        },
      );
      expect(stopped).toEqual({ delegated: false });
      expect(events).toEqual([
        { type: 'oar.worker.abort', sessionId, runEpoch: 1, reason: 'stop this task' },
      ]);
      expect(
        H.s.db.select().from(sessionTable).where(eq(sessionTable.id, sessionId)).get()?.status,
      ).toBe('stopping');
      expect(
        H.s.db.select().from(todoTable).where(eq(todoTable.id, 'todo-waiting-stop')).get()?.phase,
      ).toBe('stopped');

      expect(cardOf(cards.question.requestId)?.status).toBe('cancelled');
      expect(cardOf(cards.question.requestId)?.cancelKind).toBe('task_ended');
      expect(cardOf(cards.question.requestId)?.cancelReason).toBe(TASK_ENDED_REASON);
      expect(cardOf(cards.approval.cardId)?.status).toBe('cancelled');
      expect(cardOf(cards.approval.cardId)?.cancelKind).toBe('task_ended');
      expect(cardOf(cards.approval.cardId)?.cancelReason).toBe(TASK_ENDED_REASON);

      const ack = await postRunnerStatus(machineId, sessionId, 'disposed');
      expect(ack.status).toBe(200);
      expect(
        H.s.db.select().from(sessionTable).where(eq(sessionTable.id, sessionId)).get()?.status,
      ).toBe('disposed');
      expect(cardOf(cards.question.requestId)?.status).toBe('cancelled');
    } finally {
      release();
    }
  });

  test('the question-cancel endpoint cancels a worker card so its blocking tool call resolves', async () => {
    const machineId = insertMachine(H.s, { name: 'worker-cards-manual-cancel' });
    const sessionId = insertWorker(machineId);
    const cards = workerCards(sessionId);

    const cancelled = await req(
      H.s.app,
      'POST',
      `/api/teams/${H.teamId}/chief/threads/${H.threadId}/questions/${cards.question.requestId}/cancel`,
      {},
    );

    expect(cancelled.status).toBe(200);
    expect(cardOf(cards.question.requestId)?.status).toBe('cancelled');
    expect(cardOf(cards.question.requestId)?.cancelKind).toBe('skipped');
  });

  test('a worker cannot bind its card to a session marker it chose', async () => {
    const machineId = insertMachine(H.s, { name: 'worker-cards-spoofed-session' });
    const sessionId = insertWorker(machineId);
    const ghost = 'oar-question-session:ghost-session';
    forwardOarQuestion(
      { db: H.s.db, hub: H.s.hub, convHub: H.s.convHub, user: H.s.user },
      {
        teamId: H.teamId,
        sessionId,
        record: {
          kind: 'ask_user',
          requestId: 'oar-q-spoofed-session',
          questions: WORKER_QUESTION,
          askedFor: [ghost, 'worker-note'],
        },
      },
    );

    const card = cardOf('oar-q-spoofed-session');
    expect(card?.askedFor).not.toContain(ghost);
    expect(card?.askedFor).toContain(`oar-question-session:${sessionId}`);
    expect(card === null ? null : oarQuestionRefOf(card)).toEqual({ sessionId });

    const reported = await postRunnerStatus(machineId, sessionId, 'completed');
    expect(reported.status).toBe(200);
    expect(cardOf('oar-q-spoofed-session')?.status).toBe('cancelled');
  });

  test('non-user worker relays close parked cards as turn_ended instead of superseded_by_message', async () => {
    const machineId = insertMachine(H.s, { name: 'worker-cards-coord-relay' });
    const sessionId = insertWorker(machineId, 'completed');
    const deps = { db: H.s.db, hub: H.s.hub, convHub: H.s.convHub, user: H.s.user };
    const dispatchDeps: OarWorkerDispatchDeps = {
      db: H.s.db,
      teamId: H.teamId,
      hub: H.s.hub,
      convHub: H.s.convHub,
      machineHub: H.s.machineHub,
      store: new OarStreamStore({ db: H.s.db, streamsDir: join(H.s.dataDir, 'streams') }),
      secretBox: H.s.secretBox,
    };
    const coordCard = forwardOarQuestion(deps, {
      teamId: H.teamId,
      sessionId,
      record: { kind: 'ask_user', requestId: 'oar-q-coord-relay', questions: WORKER_QUESTION },
    });
    parkPendingOarQuestionsForSession(deps, sessionId);

    await relayOarWorkerInput(
      dispatchDeps,
      sessionId,
      { text: 'system steer', clientMessageId: 'coord-steer-1' },
      { origin: 'coordinator' },
    );

    expect(cardOf(coordCard.requestId)?.status).toBe('cancelled');
    expect(cardOf(coordCard.requestId)?.cancelKind).toBe('turn_ended');
    expect(cardOf(coordCard.requestId)?.cancelReason).not.toBe(ASK_CLOSED_BY_MESSAGE_REASON);

    const userCard = forwardOarQuestion(deps, {
      teamId: H.teamId,
      sessionId,
      record: { kind: 'ask_user', requestId: 'oar-q-user-relay', questions: WORKER_QUESTION },
    });
    parkPendingOarQuestionsForSession(deps, sessionId);

    await relayOarWorkerInput(
      dispatchDeps,
      sessionId,
      { text: 'owner follow-up', clientMessageId: 'user-steer-1' },
      { origin: 'user' },
    );

    expect(cardOf(userCard.requestId)?.status).toBe('cancelled');
    expect(cardOf(userCard.requestId)?.cancelKind).toBe('superseded_by_message');
    expect(cardOf(userCard.requestId)?.cancelReason).toBe(ASK_CLOSED_BY_MESSAGE_REASON);
  });
});
