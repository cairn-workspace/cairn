import { eq } from 'drizzle-orm';
import { describe, expect, test } from 'vitest';
import {
  chiefMessage,
  machine,
  session as sessionTable,
  todo as todoTable,
} from '../src/db/schema.js';
import { sha256Hex } from '../src/lib/crypto.js';
import { newRecordId, nowMs } from '../src/lib/ids.js';
import { askQuestionContentOf } from '../src/services/coordinator/coordinator-question-store.js';
import { forwardOarQuestion } from '../src/services/oar/oar-control-plane-hooks.js';
import { createTodo, getTodo } from '../src/services/tasks/todos.js';
import { H, registerChiefHarness } from './chief-harness.js';
import { insertMachine } from './helpers.js';

registerChiefHarness();

function insertWorker(
  machineId: string,
  status: (typeof sessionTable.$inferSelect)['status'],
): string {
  const id = newRecordId();
  const at = nowMs();
  H.s.db
    .insert(sessionTable)
    .values({
      id,
      teamId: H.teamId,
      kind: 'worker',
      runtime: 'opencode',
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

async function postSessionStatus(
  machineId: string,
  sessionId: string,
  status: (typeof sessionTable.$inferSelect)['status'],
): Promise<Response> {
  return H.s.app.request(`/api/machine/oar/sessions/${sessionId}/status`, {
    method: 'POST',
    headers: {
      authorization: `Bearer ${machineToken(machineId)}`,
      'content-type': 'application/json',
    },
    body: JSON.stringify({ sessionId, status, runEpoch: 1 }),
  });
}

describe('2-layer process reclaim invariants (#8468 / #8453)', () => {
  test('disposing a waiting_question worker parks the pending card and preserves needs_input business state', async () => {
    const machineId = insertMachine(H.s, { name: 'reclaim-host' });
    const sessionId = insertWorker(machineId, 'waiting_question');

    const created = createTodo(H.s.svc, {
      teamId: H.teamId,
      projectId: H.projectId,
      title: 'Owner waiting task',
      spec: 'Confirm rollout strategy',
      createdBy: H.userId,
      ownerId: H.userId,
    });
    H.s.db
      .update(todoTable)
      .set({ phase: 'needs_input', latestBuildId: sessionId })
      .where(eq(todoTable.id, created.id))
      .run();

    const forwarded = forwardOarQuestion(
      { db: H.s.db, hub: H.s.hub, convHub: H.s.convHub, user: H.s.user },
      {
        teamId: H.teamId,
        sessionId,
        record: {
          kind: 'ask_user',
          requestId: 'q-reclaim-1',
          questions: [
            {
              header: 'Deploy',
              question: 'Proceed with canary?',
              options: [{ label: 'Yes' }, { label: 'No' }],
            },
          ],
        },
      },
    );

    const res = await postSessionStatus(machineId, sessionId, 'disposed');
    expect(res.status).toBe(200);

    const msgRow = H.s.db
      .select()
      .from(chiefMessage)
      .where(eq(chiefMessage.id, forwarded.requestId))
      .get();
    const qContent = msgRow ? askQuestionContentOf(msgRow.content) : null;
    expect(qContent?.status).toBe('pending');
    expect(qContent?.parkedAt).toEqual(expect.any(Number));

    const todoRow = H.s.db.select().from(todoTable).where(eq(todoTable.id, created.id)).get();
    expect(todoRow?.phase).toBe('needs_input');

    const entry = getTodo(H.s.svc, created.id);
    expect(entry?.lifecycle).toBe('running');
    expect(entry?.waitReason).toBe('owner');
    expect(entry !== null && 'workState' in entry).toBe(false);
  });
});
