import { ASK_USER_QUESTION_KIND, type AskUserQuestionContent } from '@cairn/shared';
import { eq } from 'drizzle-orm';
import { expect, test } from 'vitest';
import { chiefMessage } from '../src/db/schema.js';
import {
  askQuestionContentOf,
  cancelPendingQuestions,
  closeMergeCardsForSession,
  closeQuestionsOwnerWrotePast,
  pendingQuestionInThread,
  questionsAnsweredBy,
} from '../src/runtime/coordinator/coordinator-question-store.js';
import { listLocalApiPending } from '../src/system/local-api-pending.js';
import { H, registerChiefHarness } from './chief-harness.js';

registerChiefHarness();

const BASE = 1_700_000_000_000;

function insertQuestionRow(id: string, content: AskUserQuestionContent, createdAt = BASE): void {
  H.s.db
    .insert(chiefMessage)
    .values({
      id,
      threadId: H.threadId,
      role: 'assistant',
      content: JSON.stringify(content),
      createdAt,
    })
    .run();
}

function readQuestion(id: string): AskUserQuestionContent | null {
  const row = H.s.db
    .select({ content: chiefMessage.content })
    .from(chiefMessage)
    .where(eq(chiefMessage.id, id))
    .get();
  return askQuestionContentOf(row?.content);
}

test('questionsAnsweredBy and closeQuestionsOwnerWrotePast exempt pending merge cards', () => {
  insertQuestionRow('merge-q', {
    kind: ASK_USER_QUESTION_KIND,
    requestId: 'merge-q',
    status: 'pending',
    questions: [{ header: 'Merge', question: '确认合并？', options: [] }],
    answers: null,
    merge: { sessionId: 'sess-merge-1', headSha: 'a'.repeat(40), option: '确认合并' },
  });
  insertQuestionRow('normal-q', {
    kind: ASK_USER_QUESTION_KIND,
    requestId: 'normal-q',
    status: 'pending',
    questions: [{ header: 'Choice', question: '继续吗？', options: [] }],
    answers: null,
  });

  const matched = questionsAnsweredBy(H.s.db, H.threadId, null, '确认合并', 'user-msg-1');
  expect(matched.map((item) => item.requestId)).toEqual(['normal-q']);

  H.s.db
    .insert(chiefMessage)
    .values({
      id: 'user-after-1',
      threadId: H.threadId,
      role: 'user',
      origin: 'user',
      content: '换个话题',
      createdAt: BASE + 100,
    })
    .run();

  expect(closeQuestionsOwnerWrotePast(H.s.db)).toBe(1);
  expect(readQuestion('normal-q')?.status).toBe('cancelled');
  expect(readQuestion('normal-q')?.cancelKind).toBe('superseded_by_message');
  expect(readQuestion('merge-q')?.status).toBe('pending');
});

test('closeMergeCardsForSession only cancels pending merge cards for the target session', () => {
  insertQuestionRow('merge-target-pending', {
    kind: ASK_USER_QUESTION_KIND,
    requestId: 'merge-target-pending',
    status: 'pending',
    questions: [{ header: 'Merge', question: 'Merge target?', options: [] }],
    answers: null,
    merge: { sessionId: 'sess-target', headSha: 'b'.repeat(40), option: 'Merge' },
  });
  insertQuestionRow('merge-target-answered', {
    kind: ASK_USER_QUESTION_KIND,
    requestId: 'merge-target-answered',
    status: 'answered',
    questions: [{ header: 'Merge', question: 'Merge target old?', options: [] }],
    answers: [{ header: 'Merge', text: 'ok' }],
    merge: { sessionId: 'sess-target', headSha: 'c'.repeat(40), option: 'Merge' },
  });
  insertQuestionRow('merge-sibling-pending', {
    kind: ASK_USER_QUESTION_KIND,
    requestId: 'merge-sibling-pending',
    status: 'pending',
    questions: [{ header: 'Merge', question: 'Merge sibling?', options: [] }],
    answers: null,
    merge: { sessionId: 'sess-sibling', headSha: 'd'.repeat(40), option: 'Merge' },
  });

  expect(
    closeMergeCardsForSession({ db: H.s.db }, 'sess-target', 'Merge started', 'task_ended'),
  ).toBe(1);
  const targetPending = readQuestion('merge-target-pending');
  expect(targetPending?.status).toBe('cancelled');
  expect(targetPending?.cancelKind).toBe('task_ended');
  expect(targetPending?.cancelReason).toBe('Merge started');
  expect(readQuestion('merge-target-answered')?.status).toBe('answered');
  expect(readQuestion('merge-sibling-pending')?.status).toBe('pending');
});

test('cancelPendingQuestions parks unparked merge cards, keeps existing parkedAt, and cancels sibling normal cards', () => {
  insertQuestionRow('merge-unparked', {
    kind: ASK_USER_QUESTION_KIND,
    requestId: 'merge-unparked',
    status: 'pending',
    questions: [{ header: 'Merge', question: 'Merge unparked?', options: [] }],
    answers: null,
    merge: { sessionId: 'sess-unparked', headSha: 'e'.repeat(40), option: 'Merge' },
  });
  insertQuestionRow('merge-already-parked', {
    kind: ASK_USER_QUESTION_KIND,
    requestId: 'merge-already-parked',
    status: 'pending',
    questions: [{ header: 'Merge', question: 'Merge parked?', options: [] }],
    answers: null,
    parkedAt: BASE - 500,
    merge: { sessionId: 'sess-parked', headSha: 'f'.repeat(40), option: 'Merge' },
  });
  insertQuestionRow('normal-pending', {
    kind: ASK_USER_QUESTION_KIND,
    requestId: 'normal-pending',
    status: 'pending',
    questions: [{ header: 'Normal', question: 'Normal pending?', options: [] }],
    answers: null,
  });

  cancelPendingQuestions({ db: H.s.db }, H.threadId, 'Turn aborted', { includeParked: true });

  expect(readQuestion('normal-pending')?.status).toBe('cancelled');
  const unparked = readQuestion('merge-unparked');
  expect(unparked?.status).toBe('pending');
  expect(typeof unparked?.parkedAt).toBe('number');
  const alreadyParked = readQuestion('merge-already-parked');
  expect(alreadyParked?.status).toBe('pending');
  expect(alreadyParked?.parkedAt).toBe(BASE - 500);
});

test('askQuestionContentOf, pendingQuestionInThread, and listLocalApiPending accept object-form JSON content', () => {
  const objCard: AskUserQuestionContent = {
    kind: ASK_USER_QUESTION_KIND,
    requestId: 'obj-pending-q',
    status: 'pending',
    questions: [{ header: '缓存清理', question: '是否开启自动清理旧缓存？', options: [] }],
    answers: null,
  };
  H.s.db
    .insert(chiefMessage)
    .values({
      id: 'obj-pending-q',
      threadId: H.threadId,
      role: 'assistant',
      content: objCard,
      createdAt: BASE + 200,
    })
    .run();

  expect(readQuestion('obj-pending-q')?.requestId).toBe('obj-pending-q');
  expect(pendingQuestionInThread(H.s.db, H.threadId)?.requestId).toBe('obj-pending-q');
  expect(listLocalApiPending(H.s.db, H.s.team.id).questions.map((q) => q.requestId)).toContain(
    'obj-pending-q',
  );
});
