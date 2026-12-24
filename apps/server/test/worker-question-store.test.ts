import {
  AGENT_ASK_CLOSED_BY_MESSAGE_REASON,
  ASK_USER_QUESTION_KIND,
  type AskUserQuestionContent,
} from '@cairn/shared';
import { eq } from 'drizzle-orm';
import { describe, expect, test } from 'vitest';
import { chiefMessage } from '../src/db/schema.js';
import { newUuidv7, nowMs } from '../src/lib/ids.js';
import { askQuestionContentOf } from '../src/services/coordinator/coordinator-question-store.js';
import {
  cancelPendingWorkerQuestions,
  forwardCardId,
  readWorkerQuestion,
  updateWorkerQuestion,
  writeWorkerQuestion,
} from '../src/services/oar/worker-question-store.js';
import { H, registerChiefHarness } from './chief-harness.js';

registerChiefHarness();

function makePendingQuestion(requestId: string): AskUserQuestionContent {
  return {
    kind: ASK_USER_QUESTION_KIND,
    requestId,
    status: 'pending',
    questions: [{ header: 'Env', question: 'Which environment?', options: [{ label: 'Staging' }] }],
    answers: null,
  };
}

function insertForwardedCard(requestId: string, content: AskUserQuestionContent): string {
  const cardId = forwardCardId(requestId);
  H.s.db
    .insert(chiefMessage)
    .values({
      id: cardId,
      threadId: H.threadId,
      role: 'assistant',
      content: JSON.stringify(content),
      createdAt: nowMs(),
    })
    .run();
  return cardId;
}

describe('worker-question-store settlement and forwarded card cancelKind propagation', () => {
  test('cancelPendingWorkerQuestions cancels worker question and preserves cancelKind on forwarded card', () => {
    const buildId = `build-${newUuidv7()}`;
    const requestId = `wq-cancel-${newUuidv7()}`;
    const pending = makePendingQuestion(requestId);
    const createdAt = nowMs();

    expect(
      writeWorkerQuestion(
        { db: H.s.db, convHub: H.s.convHub },
        buildId,
        requestId,
        pending,
        createdAt,
      ),
    ).toBe(true);
    const cardId = insertForwardedCard(requestId, pending);

    cancelPendingWorkerQuestions(
      { db: H.s.db, convHub: H.s.convHub },
      buildId,
      AGENT_ASK_CLOSED_BY_MESSAGE_REASON,
      'superseded_by_message',
    );

    const workerAfter = readWorkerQuestion(H.s.db, buildId, requestId);
    expect(workerAfter?.status).toBe('cancelled');
    expect(workerAfter?.cancelKind).toBe('superseded_by_message');
    expect(workerAfter?.cancelReason).toBe(AGENT_ASK_CLOSED_BY_MESSAGE_REASON);

    const cardAfter = askQuestionContentOf(
      H.s.db.select().from(chiefMessage).where(eq(chiefMessage.id, cardId)).get()?.content,
    );
    expect(cardAfter?.status).toBe('cancelled');
    expect(cardAfter?.cancelKind).toBe('superseded_by_message');
    expect(cardAfter?.cancelReason).toBe(AGENT_ASK_CLOSED_BY_MESSAGE_REASON);
  });

  test('updateWorkerQuestion settles answered forwarded card without adding cancelKind when undefined', () => {
    const buildId = `build-${newUuidv7()}`;
    const requestId = `wq-answer-${newUuidv7()}`;
    const pending = makePendingQuestion(requestId);
    const createdAt = nowMs();

    expect(
      writeWorkerQuestion(
        { db: H.s.db, convHub: H.s.convHub },
        buildId,
        requestId,
        pending,
        createdAt,
      ),
    ).toBe(true);
    const cardId = insertForwardedCard(requestId, pending);

    updateWorkerQuestion(
      { db: H.s.db, convHub: H.s.convHub },
      buildId,
      requestId,
      {
        ...pending,
        status: 'answered',
        answers: [{ header: 'Env', choices: ['Staging'] }],
        answeredAt: createdAt + 10,
      },
      createdAt,
    );

    const cardAfter = askQuestionContentOf(
      H.s.db.select().from(chiefMessage).where(eq(chiefMessage.id, cardId)).get()?.content,
    );
    expect(cardAfter?.status).toBe('answered');
    expect(cardAfter?.answers).toEqual([{ header: 'Env', choices: ['Staging'] }]);
    expect(cardAfter).not.toHaveProperty('cancelKind');
  });
});
