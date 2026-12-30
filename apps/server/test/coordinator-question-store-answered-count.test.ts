import { ASK_USER_QUESTION_KIND, type TasksQuery } from '@cairn/shared';
import { eq } from 'drizzle-orm';
import { describe, expect, onTestFinished, test, vi } from 'vitest';
import {
  chiefMessage,
  machine,
  oarSessionFollowup,
  project,
  session as sessionTable,
  todo,
} from '../src/db/schema.js';
import { sha256Hex } from '../src/lib/crypto.js';
import { newRecordId, newUuidv7, nowMs } from '../src/lib/ids.js';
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

const OWNER_TOKEN = 'owner-token-answered-count';
const REQUEST_ID = 'q-answered-count';

function parkedTaskWaitingOnOwner() {
  const s = bootServer({ authToken: OWNER_TOKEN });
  onTestFinished(() => s.dispose());
  const machineId = insertMachine(s, { name: 'runner-answered-count' });
  const machineToken = `machine-token-${machineId}`;
  s.db
    .update(machine)
    .set({ tokenHash: sha256Hex(machineToken) })
    .where(eq(machine.id, machineId))
    .run();
  s.machineHub.subscribeMachine(s.team.id, machineId, () => {});
  const threadId = coordinatorThreadRow(s.svc, ensureChief(s.svc, s.team.id)).id;
  const projectId = newUuidv7();
  s.db.insert(project).values({ id: projectId, name: 'answered-count', teamId: s.team.id }).run();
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
    .insert(todo)
    .values({
      id: newRecordId(),
      teamId: s.team.id,
      projectId,
      title: 'task that asked the owner',
      phase: 'needs_input',
      phaseAt: at,
      seqNum: 1,
      latestBuildId: sessionId,
    })
    .run();
  s.db
    .insert(chiefMessage)
    .values({
      id: REQUEST_ID,
      threadId,
      role: 'assistant',
      content: JSON.stringify({
        kind: ASK_USER_QUESTION_KIND,
        requestId: REQUEST_ID,
        status: 'pending',
        questions: [
          { header: '方案', question: '用哪个方案？', options: [{ label: 'A' }, { label: 'B' }] },
        ],
        answers: null,
        parkedAt: at,
        askedFor: [REQUEST_ID, `oar-question-session:${sessionId}`],
      }),
      createdAt: at,
    })
    .run();
  const ownerHeaders = {
    authorization: `Bearer ${OWNER_TOKEN}`,
    'content-type': 'application/json',
  };
  return {
    s,
    sessionId,
    answer: () =>
      s.app.request(
        `/api/teams/${s.team.id}/chief/threads/${threadId}/questions/${REQUEST_ID}/answer`,
        {
          method: 'POST',
          headers: ownerHeaders,
          body: JSON.stringify({ answers: [{ header: '方案', choices: ['A'] }] }),
        },
      ),
    followups: () =>
      s.db
        .select({ id: oarSessionFollowup.clientMessageId })
        .from(oarSessionFollowup)
        .where(eq(oarSessionFollowup.sessionId, sessionId))
        .all()
        .map((row) => row.id),
    reportStatus: (runEpoch: number, status: 'active' | 'completed') =>
      s.app.request(`/api/machine/oar/sessions/${sessionId}/status`, {
        method: 'POST',
        headers: { authorization: `Bearer ${machineToken}`, 'content-type': 'application/json' },
        body: JSON.stringify({ sessionId, runEpoch, status }),
      }),
    tasks: async () =>
      (await (await s.app.request('/api/tasks', { headers: ownerHeaders })).json()) as TasksQuery,
  };
}

describe('an answered task question stops counting as waiting on the owner', () => {
  test('the task finishing while the owner answer is still on its way ends with no pending answer', async () => {
    const { s, sessionId, answer, followups, reportStatus, tasks } = parkedTaskWaitingOnOwner();
    let release = () => {};
    answerInFlight.hold = new Promise<void>((resolve) => {
      release = resolve;
    });
    const answering = answer();
    await vi.waitFor(() => expect(followups()).toEqual([`question-answer-${REQUEST_ID}`]));

    expect((await reportStatus(2, 'active')).status).toBe(200);
    expect((await reportStatus(2, 'completed')).status).toBe(200);
    release();
    expect((await answering).status).toBe(200);

    const card = s.db.select().from(chiefMessage).where(eq(chiefMessage.id, REQUEST_ID)).get();
    expect(JSON.parse(String(card?.content)).status).toBe('answered');
    const entries = (await tasks()).entries;
    expect(entries.filter((entry) => entry.section === 'needs_input')).toEqual([]);
    expect(entries.map((entry) => (entry.kind === 'todo' ? entry.phase : entry.kind))).toEqual([
      'building',
    ]);
    expect(
      s.db.select().from(sessionTable).where(eq(sessionTable.id, sessionId)).get()?.status,
    ).toBe('completed');
  });
});
