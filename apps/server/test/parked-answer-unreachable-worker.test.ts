import { and, eq } from 'drizzle-orm';
import { expect, test } from 'vitest';
import { chiefMessage, oarSessionFollowup, session } from '../src/db/schema.js';
import { createOrGetQuestion } from '../src/runtime/coordinator/coordinator-questions.js';
import { OAR_QUESTION_SESSION_PREFIX } from '../src/runtime/oar/oar-card-markers.js';
import { H, registerChiefHarness } from './chief-harness.js';
import { insertMachine, req } from './helpers.js';

registerChiefHarness();

test('an answer that cannot reach the worker leaves the question open', async () => {
  const machineId = insertMachine(H.s, { name: 'gone' });
  const now = Date.now();
  H.s.db
    .insert(session)
    .values({
      id: 'worker-q',
      teamId: H.teamId,
      machineId,
      kind: 'worker',
      status: 'completed',
      runtime: 'pi',
      runEpoch: 1,
      epochCursors: {},
      createdAt: now,
      updatedAt: now,
    } as never)
    .run();
  createOrGetQuestion(
    { db: H.s.db },
    {
      threadId: H.threadId,
      requestId: 'ask-w',
      questions: [{ header: 'scope', question: 'Which pages?', options: [] }],
      askedFor: [`${OAR_QUESTION_SESSION_PREFIX}worker-q`],
    },
  );
  // The computer it ran on was removed.
  H.s.db.update(session).set({ machineId: null }).where(eq(session.id, 'worker-q')).run();
  const answer = () =>
    req(
      H.s.app,
      'POST',
      `/api/teams/${H.teamId}/chief/threads/${H.threadId}/questions/ask-w/answer`,
      { answers: [{ header: 'scope', text: 'only the board' }] },
    );
  const first = (await answer()).status;
  const status = JSON.parse(
    H.s.db.select().from(chiefMessage).where(eq(chiefMessage.id, 'ask-w')).get()?.content as string,
  ).status;
  const sent = H.s.db
    .select()
    .from(oarSessionFollowup)
    .where(and(eq(oarSessionFollowup.sessionId, 'worker-q')))
    .all().length;
  expect({ first, status, sent }).toEqual({ first: 409, status: 'pending', sent: 0 });
});
