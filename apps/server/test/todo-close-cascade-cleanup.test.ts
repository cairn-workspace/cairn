import { eq } from 'drizzle-orm';
import { afterEach, describe, expect, test } from 'vitest';
import { OAR_QUOTA_CONTROL_PREFIX } from '../src/accounts/providers/quota-classifier.js';
import { applyOarQuotaWait, quotaWaitForSession } from '../src/accounts/providers/quota-wait.js';
import {
  chief,
  chiefMessage,
  chiefThread,
  machine as machineTable,
  oarSessionFollowup,
  session as sessionTable,
  todoRun,
  todo as todoTable,
} from '../src/db/schema.js';
import { sha256Hex } from '../src/lib/crypto.js';
import { oarWorkerDispatchOf } from '../src/routes/oar-streams.js';
import {
  pendingTaskCardIds,
  writeQuestion,
} from '../src/runtime/coordinator/coordinator-question-store.js';
import { createTodo, setTodoPhase, updateTodo } from '../src/runtime/tasks/todos.js';
import type { AppContext } from '../src/system/context.js';
import { bootServer, insertMachine, postProject, req, type TestServer } from './helpers.js';

const servers: TestServer[] = [];
afterEach(() => {
  for (const s of servers.splice(0)) s.dispose();
});

async function seedRunningTodo(s: TestServer, title: string) {
  const machineId = insertMachine(s, { name: `runner-${title}` });
  const token = `machine-token-${machineId}`;
  s.db
    .update(machineTable)
    .set({ tokenHash: sha256Hex(token) })
    .where(eq(machineTable.id, machineId))
    .run();
  const projectId = await postProject(s.app, `proj-${title}`, { localPath: `/tmp/cairn-${title}` });
  const created = await req(s.app, 'POST', `/api/projects/${projectId}/todos`, {
    title,
    spec: 'test',
  });
  const { id: todoId } = (await created.json()) as { id: string };
  const sessionRes = await s.app.request('/api/machine/oar/sessions', {
    method: 'POST',
    headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' },
    body: JSON.stringify({
      teamId: s.team.id,
      kind: 'worker',
      runtime: 'antigravity',
      runtimeSessionId: `agy-${todoId}`,
    }),
  });
  const { session } = (await sessionRes.json()) as { session: { id: string } };
  const now = Date.now();
  s.db
    .update(todoTable)
    .set({ phase: 'building', latestBuildId: session.id })
    .where(eq(todoTable.id, todoId))
    .run();
  s.db
    .insert(todoRun)
    .values({ todoId, runId: session.id, createdAt: now })
    .onConflictDoNothing()
    .run();
  return { todoId, sessionId: session.id, projectId };
}

function seedCard(s: TestServer, id: string, sessionId: string, projectId: string) {
  const now = Date.now();
  const existing = s.db.select().from(chiefThread).where(eq(chiefThread.teamId, s.team.id)).get();
  let effectiveThreadId = existing?.id;
  if (!effectiveThreadId) {
    effectiveThreadId = `thread-${id}`;
    const chiefRow = s.db.select().from(chief).where(eq(chief.teamId, s.team.id)).get();
    if (!chiefRow) throw new Error('missing chief row');
    const chiefId = chiefRow.id;
    s.db
      .insert(chiefThread)
      .values({
        id: effectiveThreadId,
        chiefId,
        teamId: s.team.id,
        userId: s.user.id,
        sessionId: `chief-sess-${id}`,
        sessionOpenedAt: now,
        projectId,
        title: 'T',
        createdAt: now,
        updatedAt: now,
      })
      .run();
  }
  writeQuestion(
    s.db,
    effectiveThreadId,
    id,
    {
      kind: 'ask_user_question',
      requestId: id,
      status: 'pending',
      answers: [],
      askedFor: [`oar-session:${sessionId}`],
      questions: [
        {
          question: 'Proceed?',
          header: 'Check',
          options: [{ label: 'Yes', description: 'Yes' }],
          multiSelect: false,
        },
      ],
    },
    now,
    projectId,
  );
}

function seedFollowup(s: TestServer, id: string, sessionId: string) {
  const now = Date.now();
  s.db
    .insert(oarSessionFollowup)
    .values({
      id,
      sessionId,
      teamId: s.team.id,
      machineId: 'm-1',
      clientMessageId: `cm-${id}`,
      text: 'hi',
      origin: 'owner',
      state: 'queued_turn',
      targetEpoch: 1,
      userRecordEmitted: 0,
      failureStreak: 0,
      failureCause: null,
      createdAt: now,
      updatedAt: now,
    })
    .run();
}

function seedQuota(s: TestServer, sessionId: string) {
  applyOarQuotaWait(
    { ...s.svc, oarWorkers: () => oarWorkerDispatchOf(s.ctx as AppContext) },
    {
      sessionId,
      teamId: s.team.id,
      block: {
        providerId: 'antigravity',
        kind: 'quota',
        label: 'Antigravity',
        reason: 'exhausted',
        retryAfterMs: 1_000,
      },
    },
  );
}

describe('todo close and manual terminal phase cascade cleanup', () => {
  test('updateTodo to closed cancels followups, closes cards, and cancels superseded quota waits', async () => {
    const s = bootServer();
    servers.push(s);
    const { todoId, sessionId: oldSid, projectId } = await seedRunningTodo(s, 'close-update');
    seedQuota(s, oldSid);
    const newSid = 'sess-latest-close';
    s.db.update(todoTable).set({ latestBuildId: newSid }).where(eq(todoTable.id, todoId)).run();
    seedFollowup(s, 'f-close-old', oldSid);
    seedFollowup(s, 'f-close-new', newSid);
    seedCard(s, 'card-close', newSid, projectId);

    const updated = updateTodo(s.svc, todoId, { phase: 'closed' }, { manualPhase: true });
    expect(updated?.phase).toBe('closed');
    expect(quotaWaitForSession({ db: s.db }, oldSid)).toBeNull();
    const qRow = s.db
      .select()
      .from(chiefMessage)
      .where(eq(chiefMessage.id, `${OAR_QUOTA_CONTROL_PREFIX}${oldSid}`))
      .get();
    expect((JSON.parse(String(qRow?.content)) as { state: string }).state).toBe('cancelled');
    expect(s.db.select({ id: oarSessionFollowup.id }).from(oarSessionFollowup).all()).toEqual([]);
    expect(pendingTaskCardIds(s.db, newSid)).toEqual([]);
  });

  test('updateTodo manual transition to done closes pending task cards and cancels quota waits', async () => {
    const s = bootServer();
    servers.push(s);
    const { todoId, sessionId, projectId } = await seedRunningTodo(s, 'done-update');
    seedQuota(s, sessionId);
    seedCard(s, 'card-done', sessionId, projectId);

    const updated = updateTodo(s.svc, todoId, { phase: 'done' }, { manualPhase: true });
    expect(updated?.phase).toBe('done');
    expect(quotaWaitForSession({ db: s.db }, sessionId)).toBeNull();
    expect(pendingTaskCardIds(s.db, sessionId)).toEqual([]);
  });

  test('setTodoPhase to closed cancels pending OAR followups', () => {
    const s = bootServer();
    servers.push(s);
    const created = createTodo(s.svc, {
      teamId: s.team.id,
      projectId: null,
      title: 'p-close',
      spec: '',
      createdBy: s.user.id,
      ownerId: null,
    });
    s.db
      .update(todoTable)
      .set({ latestBuildId: 'sess-p-close', phase: 'failed' })
      .where(eq(todoTable.id, created.id))
      .run();
    seedFollowup(s, 'f-p-close', 'sess-p-close');

    const closed = setTodoPhase(s.svc, created.id, 'closed');
    expect(closed?.phase).toBe('closed');
    expect(s.db.select({ id: oarSessionFollowup.id }).from(oarSessionFollowup).all()).toEqual([]);
  });

  test('PATCH /api/todos/:id with phase=closed settles offline worker session to interrupted', async () => {
    const s = bootServer();
    servers.push(s);
    const { todoId, sessionId } = await seedRunningTodo(s, 'patch-close-offline');
    s.db.update(sessionTable).set({ status: 'active' }).where(eq(sessionTable.id, sessionId)).run();

    const res = await req(s.app, 'PATCH', `/api/todos/${todoId}`, { phase: 'closed' });
    expect(res.status).toBe(200);
    const row = s.db
      .select({ status: sessionTable.status, closedAt: sessionTable.closedAt })
      .from(sessionTable)
      .where(eq(sessionTable.id, sessionId))
      .get();
    expect(row?.status).toBe('interrupted');
    expect(row?.closedAt).not.toBeNull();
  });
});
