import { ASK_USER_QUESTION_KIND } from '@cairn/shared';
import { eq } from 'drizzle-orm';
import { describe, expect, onTestFinished, test, vi } from 'vitest';
import {
  chiefMessage,
  chiefThread,
  oarSessionFollowup,
  session as sessionTable,
} from '../src/db/schema.js';
import { newRecordId, nowMs } from '../src/lib/ids.js';
import { closeTaskCardsForSession } from '../src/services/coordinator/coordinator-question-store.js';
import { coordinatorThreadRow, ensureChief } from '../src/services/coordinator/service.js';
import { bootServer, insertMachine } from './helpers.js';

const answerInFlight: { hold: Promise<void> | null } = { hold: null };

vi.mock('../src/services/oar/oar-worker-dispatch.js', async (importOriginal) => {
  const original =
    await importOriginal<typeof import('../src/services/oar/oar-worker-dispatch.js')>();
  return {
    ...original,
    deliverParkedQuestionOutcome: async (
      ...args: Parameters<typeof original.deliverParkedQuestionOutcome>
    ) => {
      const delivered = await original.deliverParkedQuestionOutcome(...args);
      if (args[1].clientMessageId.startsWith('question-answer-')) await answerInFlight.hold;
      return delivered;
    },
  };
});

const OWNER_TOKEN = 'owner-token-parked-question';

function owner(s: ReturnType<typeof bootServer>, path: string, body?: unknown) {
  return s.app.request(path, {
    method: 'POST',
    headers: { authorization: `Bearer ${OWNER_TOKEN}`, 'content-type': 'application/json' },
    ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
  });
}

function parkedTaskCard(requestId: string) {
  const s = bootServer({ authToken: OWNER_TOKEN });
  onTestFinished(() => s.dispose());
  const machineId = insertMachine(s, { name: 'runner-parked' });
  const threadId = coordinatorThreadRow(s.svc, ensureChief(s.svc, s.team.id)).id;
  const sessionId = newRecordId();
  const at = nowMs();
  s.db
    .insert(sessionTable)
    .values({
      id: sessionId,
      teamId: s.team.id,
      kind: 'worker',
      runtime: 'antigravity',
      machineId,
      parentChiefThreadId: threadId,
      status: 'completed',
      runEpoch: 1,
      epochCursors: {},
      createdAt: at,
      updatedAt: at,
    })
    .run();
  s.db
    .insert(chiefMessage)
    .values({
      id: requestId,
      threadId,
      role: 'assistant',
      content: JSON.stringify({
        kind: ASK_USER_QUESTION_KIND,
        requestId,
        status: 'pending',
        questions: [
          { header: '方案', question: '用哪个方案？', options: [{ label: 'A' }, { label: 'B' }] },
        ],
        answers: null,
        parkedAt: at,
        askedFor: [requestId, `oar-question-session:${sessionId}`],
      }),
      createdAt: at,
    })
    .run();
  const base = `/api/teams/${s.team.id}/chief/threads/${threadId}/questions/${requestId}`;
  const followups = () =>
    s.db
      .select({ id: oarSessionFollowup.clientMessageId })
      .from(oarSessionFollowup)
      .where(eq(oarSessionFollowup.sessionId, sessionId))
      .all()
      .map((row) => row.id);
  const cardStatus = () =>
    JSON.parse(
      String(s.db.select().from(chiefMessage).where(eq(chiefMessage.id, requestId)).get()?.content),
    ).status as string;
  void chiefThread;
  return { s, base, followups, cardStatus, sessionId };
}

describe('a parked task question settles exactly one way', () => {
  test('skipping the card while the owner answer is still on its way to the task does not also send a cancel', async () => {
    const { s, base, followups, cardStatus } = parkedTaskCard('q-parked-1');
    let release = () => {};
    answerInFlight.hold = new Promise<void>((resolve) => {
      release = resolve;
    });
    const answering = owner(s, `${base}/answer`, { answers: [{ header: '方案', choices: ['A'] }] });
    await vi.waitFor(() => expect(followups()).toEqual(['question-answer-q-parked-1']));

    const skipped = await owner(s, `${base}/cancel`);
    release();
    const answered = await answering;

    expect(skipped.status).toBe(200);
    expect(answered.status).toBe(200);
    expect(cardStatus()).toBe('answered');
    expect(followups()).toEqual(['question-answer-q-parked-1']);
  });

  test('skipping a parked card nobody answered still tells the task once', async () => {
    const { s, base, followups, cardStatus } = parkedTaskCard('q-parked-2');
    answerInFlight.hold = null;

    expect((await owner(s, `${base}/cancel`)).status).toBe(200);

    expect(cardStatus()).toBe('cancelled');
    expect(followups()).toEqual(['question-cancel-q-parked-2']);
  });

  test('the task ending while the owner answer is on its way does not turn the answered card into a closed one', async () => {
    const { s, base, followups, cardStatus, sessionId } = parkedTaskCard('q-parked-3');
    let release = () => {};
    answerInFlight.hold = new Promise<void>((resolve) => {
      release = resolve;
    });
    const answering = owner(s, `${base}/answer`, { answers: [{ header: '方案', choices: ['A'] }] });
    await vi.waitFor(() => expect(followups()).toEqual(['question-answer-q-parked-3']));

    closeTaskCardsForSession({ db: s.db }, sessionId, 'task ended');
    release();

    expect((await answering).status).toBe(200);
    expect(cardStatus()).toBe('answered');
  });
});
