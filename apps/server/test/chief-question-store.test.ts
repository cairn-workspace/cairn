import {
  ASK_USER_QUESTION_KIND,
  type AskUserQuestionContent,
  newChiefThreadId,
} from '@cairn/shared';
import { eq } from 'drizzle-orm';
import { describe, expect, onTestFinished, test } from 'vitest';
import {
  chiefMessage as chiefMessageTable,
  chiefThread as chiefThreadTable,
} from '../src/db/schema.js';
import { newUuidv7, nowMs } from '../src/lib/ids.js';
import {
  askQuestionContentOf,
  CHIEF_TURN_END_REASON,
  cancelPendingQuestions,
  chiefQuestionWakeups,
  hasPendingParkedOarQuestion,
  parkPendingOarQuestionsForSession,
} from '../src/services/coordinator/coordinator-question-store.js';
import { ensureChief } from '../src/services/coordinator/coordinator-store.js';
import { OAR_QUESTION_SESSION_PREFIX } from '../src/services/oar/oar-card-markers.js';
import { bootServer, type TestServer } from './helpers.js';

function questionPayload(
  requestId: string,
  overrides: Partial<AskUserQuestionContent> = {},
): AskUserQuestionContent {
  return {
    kind: ASK_USER_QUESTION_KIND,
    requestId,
    status: 'pending',
    questions: [{ header: 'Choice', question: 'Pick an option?', options: [{ label: 'A' }] }],
    answers: null,
    ...overrides,
  };
}

function setupThread(s: TestServer): string {
  const chiefRow = ensureChief({ db: s.db, hub: s.ctx.hub, user: s.user }, s.team.id);
  const threadId = newChiefThreadId(newUuidv7());
  const now = nowMs();
  s.db
    .insert(chiefThreadTable)
    .values({
      id: threadId,
      chiefId: chiefRow.id,
      userId: s.user.id,
      teamId: s.team.id,
      title: 'Question Store Test Thread',
      createdAt: now,
      updatedAt: now,
      sessionRuntime: 'pi',
      sessionId: '',
      sessionOpenedAt: now,
      toolDefHashes: {},
      toolResultHashes: {},
    })
    .run();
  return threadId;
}

describe('chief-question-store parkPendingOarQuestionsForSession', () => {
  test('parks only pending unparked question cards bound to the target session', async () => {
    const s = bootServer({ authToken: null });
    onTestFinished(() => s.dispose());
    const threadId = setupThread(s);
    const now = nowMs();

    const sessionId = 'sess-park-target';
    const sessionMarker = `${OAR_QUESTION_SESSION_PREFIX}${sessionId}`;
    const otherSessionMarker = `${OAR_QUESTION_SESSION_PREFIX}${sessionId}-other`;

    s.db
      .insert(chiefMessageTable)
      .values([
        {
          id: 'msg-non-question',
          threadId,
          role: 'assistant',
          content: `Plain text mentioning ${sessionMarker}`,
          createdAt: now,
        },
        {
          id: 'q-pending-target',
          threadId,
          role: 'assistant',
          content: JSON.stringify(
            questionPayload('q-pending-target', {
              status: 'pending',
              askedFor: [sessionMarker],
            }),
          ),
          createdAt: now + 1,
        },
        {
          id: 'q-already-parked',
          threadId,
          role: 'assistant',
          content: JSON.stringify(
            questionPayload('q-already-parked', {
              status: 'pending',
              parkedAt: 12_345,
              askedFor: [sessionMarker],
            }),
          ),
          createdAt: now + 2,
        },
        {
          id: 'q-answered',
          threadId,
          role: 'assistant',
          content: JSON.stringify(
            questionPayload('q-answered', {
              status: 'answered',
              answers: [{ header: 'Choice', choices: ['A'] }],
              askedFor: [sessionMarker],
            }),
          ),
          createdAt: now + 3,
        },
        {
          id: 'q-other-session',
          threadId,
          role: 'assistant',
          content: JSON.stringify(
            questionPayload('q-other-session', {
              status: 'pending',
              askedFor: [sessionMarker, otherSessionMarker],
            }),
          ),
          createdAt: now + 4,
        },
      ])
      .run();

    const published: string[] = [];
    const unsubscribe = s.convHub.subscribe(threadId, {
      async send(event) {
        if ('type' in event && event.type === 'message' && 'message' in event) {
          const message = event.message;
          if (
            typeof message === 'object' &&
            message !== null &&
            'id' in message &&
            typeof message.id === 'string'
          ) {
            published.push(message.id);
          }
        }
      },
    });
    onTestFinished(unsubscribe);

    let woke = false;
    const waitWake = chiefQuestionWakeups.wait('q-pending-target', 500).then(() => {
      woke = true;
    });

    const parkedCount = parkPendingOarQuestionsForSession(
      { db: s.db, convHub: s.convHub },
      sessionId,
    );
    await waitWake;

    expect(parkedCount).toBe(1);
    expect(woke).toBe(true);
    expect(published).toEqual(['q-pending-target']);
    expect(hasPendingParkedOarQuestion(s.db, sessionId)).toBe(true);

    const readCard = (id: string) =>
      askQuestionContentOf(
        s.db.select().from(chiefMessageTable).where(eq(chiefMessageTable.id, id)).get()?.content,
      );

    expect(typeof readCard('q-pending-target')?.parkedAt).toBe('number');
    expect(readCard('q-already-parked')?.parkedAt).toBe(12_345);
    expect(readCard('q-answered')?.parkedAt).toBeUndefined();
    expect(readCard('q-other-session')?.parkedAt).toBeUndefined();
  });
});

describe('chief-question-store cancelPendingQuestions', () => {
  test('leaves parked pending questions open by default and cancels them only when includeParked is true', () => {
    const s = bootServer({ authToken: null });
    onTestFinished(() => s.dispose());
    const threadId = setupThread(s);
    const now = nowMs();

    s.db
      .insert(chiefMessageTable)
      .values([
        {
          id: 'q-unparked-1',
          threadId,
          role: 'assistant',
          content: JSON.stringify(questionPayload('q-unparked-1', { status: 'pending' })),
          createdAt: now,
        },
        {
          id: 'q-parked-1',
          threadId,
          role: 'assistant',
          content: JSON.stringify(
            questionPayload('q-parked-1', { status: 'pending', parkedAt: 12_345 }),
          ),
          createdAt: now + 1,
        },
      ])
      .run();

    cancelPendingQuestions({ db: s.db, convHub: s.convHub }, threadId, '对话已结束');

    const readCard = (id: string) =>
      askQuestionContentOf(
        s.db.select().from(chiefMessageTable).where(eq(chiefMessageTable.id, id)).get()?.content,
      );

    expect(readCard('q-unparked-1')?.status).toBe('cancelled');
    expect(readCard('q-unparked-1')?.cancelKind).toBe('skipped');
    expect(readCard('q-parked-1')?.status).toBe('pending');
    expect(readCard('q-parked-1')?.parkedAt).toBe(12_345);

    cancelPendingQuestions({ db: s.db, convHub: s.convHub }, threadId, CHIEF_TURN_END_REASON, {
      includeParked: true,
      cancelKind: 'turn_ended',
    });

    expect(readCard('q-parked-1')?.status).toBe('cancelled');
    expect(readCard('q-parked-1')?.cancelKind).toBe('turn_ended');
    expect(readCard('q-parked-1')?.cancelReason).toBe(CHIEF_TURN_END_REASON);
  });
});
