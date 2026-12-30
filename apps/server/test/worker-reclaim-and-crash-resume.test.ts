import { newChiefThreadId } from '@cairn/shared';
import { eq } from 'drizzle-orm';
import { describe, expect, onTestFinished, test } from 'vitest';
import {
  chiefMessage as chiefMessageTable,
  chiefThread as chiefThreadTable,
  machine as machineTable,
  project as projectTable,
  session as sessionTable,
  todo as todoTable,
} from '../src/db/schema.js';
import { sha256Hex } from '../src/lib/crypto.js';
import { newRecordId, newUuidv7, nowMs } from '../src/lib/ids.js';
import { askQuestionContentOf } from '../src/services/coordinator/coordinator-question-store.js';
import { ensureChief } from '../src/services/coordinator/coordinator-store.js';
import { bootServer, insertMachine, type TestServer } from './helpers.js';

const OWNER_TOKEN = 'owner-token-8453';
const authHeaders = (token: string) => ({
  authorization: `Bearer ${token}`,
  'content-type': 'application/json',
});

function setupWorker(s: TestServer, label: string) {
  const now = nowMs();
  const machineId = insertMachine(s, { name: `runner-${label}` });
  const mToken = `token-${label}`;
  s.db
    .update(machineTable)
    .set({ tokenHash: sha256Hex(mToken), online: true, lastSeenAt: now })
    .where(eq(machineTable.id, machineId))
    .run();
  const projectId = newRecordId();
  s.db
    .insert(projectTable)
    .values({
      id: projectId,
      teamId: s.team.id,
      name: `Proj ${label}`,
    })
    .run();
  const chief = ensureChief({ db: s.db, hub: s.hub, user: s.user }, s.team.id);
  const threadId = newChiefThreadId(newUuidv7());
  s.db
    .insert(chiefThreadTable)
    .values({
      id: threadId,
      teamId: s.team.id,
      projectId,
      chiefId: chief.id,
      userId: s.user.id,
      sessionId: newRecordId(),
      sessionOpenedAt: now,
      title: `Thread ${label}`,
      sessionRuntime: 'pi',
      toolDefHashes: {},
      toolResultHashes: {},
      createdAt: now,
      updatedAt: now,
    })
    .run();
  const sessionId = newRecordId();
  s.db
    .insert(sessionTable)
    .values({
      id: sessionId,
      teamId: s.team.id,
      projectId,
      parentChiefThreadId: threadId,
      kind: 'worker',
      runtime: 'codex',
      runtimeSessionId: `native-${label}`,
      machineId,
      status: 'active',
      runEpoch: 1,
      epochCursors: {},
      createdAt: now,
      updatedAt: now,
    })
    .run();
  const todoId = newUuidv7();
  s.db
    .insert(todoTable)
    .values({
      id: todoId,
      teamId: s.team.id,
      projectId,
      seqNum: 1,
      title: `Task ${label}`,
      spec: 'test',
      phase: 'building',
      phaseAt: now,
      latestBuildId: sessionId,
      createdBy: s.user.id,
      v: 1,
    })
    .run();
  return { machineId, mToken, threadId, sessionId, todoId };
}

describe('worker warm retention policy and crash/OOM ask_user preservation (#8453)', () => {
  test('status endpoint returns reclaim_promptly for done/archived todos and preserve for needs_input/waiting_merge', async () => {
    const s = bootServer({ authToken: OWNER_TOKEN });
    onTestFinished(() => s.dispose());
    const cases = [
      { label: 'done', phase: 'done', archived: false, expected: 'reclaim_promptly' },
      { label: 'archived', phase: 'needs_input', archived: true, expected: 'reclaim_promptly' },
      { label: 'waiting-merge', phase: 'waiting_merge', archived: false, expected: 'preserve' },
      { label: 'needs-input', phase: 'needs_input', archived: false, expected: 'preserve' },
    ] as const;
    for (const c of cases) {
      const w = setupWorker(s, c.label);
      s.db
        .update(todoTable)
        .set({ phase: c.phase, archivedAt: c.archived ? nowMs() : null })
        .where(eq(todoTable.id, w.todoId))
        .run();
      const res = await s.app.request(`/api/machine/oar/sessions/${w.sessionId}/status`, {
        method: 'POST',
        headers: authHeaders(w.mToken),
        body: JSON.stringify({
          sessionId: w.sessionId,
          runEpoch: 1,
          epochCursors: {},
          status: 'warm_idle',
        }),
      });
      expect(res.status).toBe(200);
      expect(((await res.json()) as { warmRetention?: string }).warmRetention).toBe(c.expected);
    }
  });

  test.each(['disposed', 'failed'] as const)(
    'forced crash/OOM (%s) from waiting_question preserves pending ask_user card and resumes epoch 2 on answer',
    async (crashStatus) => {
      const s = bootServer({ authToken: OWNER_TOKEN });
      onTestFinished(() => s.dispose());
      s.ctx.oarQuestionParkMs = 30_000;
      const { machineId, mToken, threadId, sessionId, todoId } = setupWorker(
        s,
        `crash-${crashStatus}`,
      );
      const dispatchedEvents: Array<Record<string, unknown>> = [];
      onTestFinished(
        s.machineHub.subscribeMachine(s.team.id, machineId, (event) => {
          dispatchedEvents.push(event as Record<string, unknown>);
        }),
      );
      const reqId = `req-crash-${crashStatus}`;
      const askPromise = s.app.request('/api/machine/oar/questions', {
        method: 'POST',
        headers: authHeaders(mToken),
        body: JSON.stringify({
          sessionId,
          runEpoch: 1,
          epochCursors: {},
          requestId: reqId,
          questions: [
            {
              header: 'Confirm',
              question: 'Pick A or B?',
              options: [{ label: 'A' }, { label: 'B' }],
            },
          ],
        }),
      });
      await new Promise((r) => setTimeout(r, 30));
      expect(
        s.db.select().from(sessionTable).where(eq(sessionTable.id, sessionId)).get()?.status,
      ).toBe('waiting_question');

      const crashRes = await s.app.request(`/api/machine/oar/sessions/${sessionId}/status`, {
        method: 'POST',
        headers: authHeaders(mToken),
        body: JSON.stringify({ sessionId, runEpoch: 1, epochCursors: {}, status: crashStatus }),
      });
      expect(crashRes.status).toBe(200);

      const cardAfterCrash = askQuestionContentOf(
        s.db.select().from(chiefMessageTable).where(eq(chiefMessageTable.id, reqId)).get()?.content,
      );
      expect(cardAfterCrash?.status).toBe('pending');
      expect(typeof cardAfterCrash?.parkedAt).toBe('number');
      expect(s.db.select().from(todoTable).where(eq(todoTable.id, todoId)).get()?.phase).toBe(
        'needs_input',
      );

      const answerRes = await s.app.request(
        `/api/teams/${s.team.id}/chief/threads/${threadId}/questions/${reqId}/answer`,
        {
          method: 'POST',
          headers: authHeaders(OWNER_TOKEN),
          body: JSON.stringify({ answers: [{ header: 'Confirm', choices: ['B'] }] }),
        },
      );
      expect(answerRes.status).toBe(200);
      await askPromise;

      const resumedStart = dispatchedEvents.find(
        (ev) => ev.type === 'oar.worker' && ev.sessionId === sessionId,
      );
      expect(resumedStart?.runEpoch).toBe(2);
    },
  );
});
