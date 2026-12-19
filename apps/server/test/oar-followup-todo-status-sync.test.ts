import { todoRecordSchema } from '@cairn/shared';
import { eq } from 'drizzle-orm';
import { afterEach, describe, expect, test } from 'vitest';
import {
  chief,
  chiefThread,
  machine as machineTable,
  session as sessionTable,
  todo as todoTable,
} from '../src/db/schema.js';
import { sha256Hex } from '../src/lib/crypto.js';
import { oarWorkerDispatchOf } from '../src/routes/oar-streams.js';
import { ensureChief } from '../src/services/coordinator/coordinator-store.js';
import {
  forwardOarApproval,
  forwardOarQuestion,
} from '../src/services/oar/oar-control-plane-hooks.js';
import { reopenTodoForFollowup } from '../src/services/oar/oar-worker-dispatch.js';
import { bootServer, insertMachine, type TestServer } from './helpers.js';
import { testCoordinatorMcpTool } from './oar-coordinator-mcp-tools.js';

const disposables: Array<() => void> = [];
afterEach(() => {
  for (const dispose of disposables.splice(0)) dispose();
});

const THREAD_ID = 'chief-thread-followup-status-sync';

function seedCoordinatorThread(s: TestServer): void {
  const chiefRow = ensureChief({ db: s.db, hub: s.hub, user: s.user }, s.team.id);
  const now = Date.now();
  s.db
    .insert(chiefThread)
    .values({
      id: THREAD_ID,
      chiefId: chiefRow.id,
      userId: s.user.id,
      teamId: s.team.id,
      title: 'Coordinator',
      createdAt: now,
      updatedAt: now,
      sessionId: '',
      sessionOpenedAt: now,
    })
    .run();
}

function machineToken(s: TestServer, machineId: string): string {
  const token = `machine-token-${machineId}`;
  s.db
    .update(machineTable)
    .set({ tokenHash: sha256Hex(token) })
    .where(eq(machineTable.id, machineId))
    .run();
  return token;
}

function machineHeaders(token: string) {
  return { authorization: `Bearer ${token}`, 'content-type': 'application/json' };
}

function ownerHeaders(authToken: string) {
  return { authorization: `Bearer ${authToken}`, 'content-type': 'application/json' };
}

async function setStatus(
  s: TestServer,
  token: string,
  sessionId: string,
  status: string,
  runEpoch = 1,
) {
  return s.app.request(`/api/machine/oar/sessions/${sessionId}/status`, {
    method: 'POST',
    headers: machineHeaders(token),
    body: JSON.stringify({ sessionId, runEpoch, status }),
  });
}

async function dispatchTask(s: TestServer, machineId: string, title: string) {
  return (await testCoordinatorMcpTool(s, 'dispatch_task', {
    threadId: THREAD_ID,
    sessionId: 'coord-session-followup-status-sync',
  }).invoke({
    title,
    prompt: `Do ${title}.`,
    machineId,
  })) as { id: string; workerSessionId: string };
}

function captureTodoEvents(s: TestServer): Array<Record<string, unknown>> {
  const events: Array<Record<string, unknown>> = [];
  const unsubscribe = s.hub.subscribe(s.team.id, {
    send: async (payload: object) => {
      const record = payload as Record<string, unknown>;
      if (record.type === 'todo') events.push(record);
    },
  });
  disposables.push(unsubscribe);
  return events;
}

describe('OAR follow-up and question answer todo status sync', () => {
  test('owner reply to a warm_idle worker reopens the done todo, publishes a schema-valid todo event, and restores chief watch', async () => {
    const authToken = 'owner-token-warm-idle-sync';
    const s = bootServer({ authToken });
    disposables.push(() => s.dispose());
    seedCoordinatorThread(s);
    const machineId = insertMachine(s, { name: 'sync-warm-idle-reply' });
    const token = machineToken(s, machineId);
    const sent: Array<Record<string, unknown>> = [];
    const release = s.machineHub.subscribeMachine(s.team.id, machineId, (event: unknown) => {
      sent.push(event as Record<string, unknown>);
    });
    disposables.push(release);

    const task = await dispatchTask(s, machineId, 'Needs answer thread');
    expect((await setStatus(s, token, task.workerSessionId, 'active', 1)).status).toBe(200);
    expect((await setStatus(s, token, task.workerSessionId, 'completed', 1)).status).toBe(200);
    expect((await setStatus(s, token, task.workerSessionId, 'warm_idle', 1)).status).toBe(200);

    expect(s.db.select().from(todoTable).where(eq(todoTable.id, task.id)).get()?.phase).toBe(
      'done',
    );
    const todoEvents = captureTodoEvents(s);

    const inputRes = await s.app.request(`/api/oar/sessions/${task.workerSessionId}/input`, {
      method: 'POST',
      headers: ownerHeaders(authToken),
      body: JSON.stringify({ text: 'Yes, please proceed', clientMessageId: 'cm-warm-reply-1' }),
    });
    expect(inputRes.status).toBe(200);

    expect(
      s.db.select().from(sessionTable).where(eq(sessionTable.id, task.workerSessionId)).get()
        ?.status,
    ).toBe('active');
    expect(s.db.select().from(todoTable).where(eq(todoTable.id, task.id)).get()?.phase).toBe(
      'building',
    );
    expect(sent.some((ev) => ev.type === 'oar.worker.input')).toBe(true);

    const reopenedEvents = todoEvents.filter(
      (ev) => (ev.doc as { id?: string; phase?: string } | undefined)?.id === task.id,
    );
    expect(reopenedEvents.length).toBeGreaterThan(0);
    const parsed = todoRecordSchema.safeParse(reopenedEvents[reopenedEvents.length - 1]?.doc);
    expect(parsed.success).toBe(true);
    if (parsed.success) {
      expect(parsed.data.phase).toBe('building');
      expect(parsed.data.section).toBe('working');
    }

    const chiefRow = s.db.select().from(chief).where(eq(chief.teamId, s.team.id)).get();
    expect(chiefRow?.watches.some((watch) => watch.todoId === task.id)).toBe(true);

    expect((await setStatus(s, token, task.workerSessionId, 'active', 1)).status).toBe(200);
    expect(s.db.select().from(todoTable).where(eq(todoTable.id, task.id)).get()?.phase).toBe(
      'building',
    );
  });

  test('cold resume from completed publishes a schema-valid todo doc with buildHistory and working section', async () => {
    const authToken = 'owner-token-cold-resume-sse';
    const s = bootServer({ authToken });
    disposables.push(() => s.dispose());
    seedCoordinatorThread(s);
    const machineId = insertMachine(s, { name: 'sync-cold-resume-sse' });
    const token = machineToken(s, machineId);
    const release = s.machineHub.subscribeMachine(s.team.id, machineId, () => {});
    disposables.push(release);

    const task = await dispatchTask(s, machineId, 'Cold resume task');
    expect((await setStatus(s, token, task.workerSessionId, 'active', 1)).status).toBe(200);
    expect((await setStatus(s, token, task.workerSessionId, 'completed', 1)).status).toBe(200);
    expect(s.db.select().from(todoTable).where(eq(todoTable.id, task.id)).get()?.phase).toBe(
      'done',
    );

    const todoEvents = captureTodoEvents(s);
    const inputRes = await s.app.request(`/api/oar/sessions/${task.workerSessionId}/input`, {
      method: 'POST',
      headers: ownerHeaders(authToken),
      body: JSON.stringify({ text: 'Follow up after completed', clientMessageId: 'cm-cold-1' }),
    });
    expect(inputRes.status).toBe(200);

    const published = todoEvents.find(
      (ev) => (ev.doc as { id?: string } | undefined)?.id === task.id,
    );
    expect(published).toBeDefined();
    const parsed = todoRecordSchema.safeParse(published?.doc);
    expect(parsed.success).toBe(true);
    if (parsed.success) {
      expect(parsed.data.phase).toBe('building');
      expect(parsed.data.section).toBe('working');
      expect(Array.isArray(parsed.data.buildHistory)).toBe(true);
    }
  });

  test('runner active status self-heals a done todo even when session status was already active', async () => {
    const authToken = 'owner-token-active-heal';
    const s = bootServer({ authToken });
    disposables.push(() => s.dispose());
    seedCoordinatorThread(s);
    const machineId = insertMachine(s, { name: 'sync-active-heal' });
    const token = machineToken(s, machineId);
    const release = s.machineHub.subscribeMachine(s.team.id, machineId, () => {});
    disposables.push(release);

    const task = await dispatchTask(s, machineId, 'Active self-heal task');
    expect((await setStatus(s, token, task.workerSessionId, 'active', 1)).status).toBe(200);
    expect((await setStatus(s, token, task.workerSessionId, 'completed', 1)).status).toBe(200);

    s.db
      .update(sessionTable)
      .set({ status: 'active', closedAt: null })
      .where(eq(sessionTable.id, task.workerSessionId))
      .run();
    expect(s.db.select().from(todoTable).where(eq(todoTable.id, task.id)).get()?.phase).toBe(
      'done',
    );

    expect((await setStatus(s, token, task.workerSessionId, 'active', 1)).status).toBe(200);
    expect(s.db.select().from(todoTable).where(eq(todoTable.id, task.id)).get()?.phase).toBe(
      'building',
    );
    const chiefRow = s.db.select().from(chief).where(eq(chief.teamId, s.team.id)).get();
    expect(chiefRow?.watches.some((watch) => watch.todoId === task.id)).toBe(true);
  });

  test('POST /api/todos/:id/messages on a done task with a warm_idle session reopens the todo to building', async () => {
    const authToken = 'owner-token-todo-messages-warm';
    const s = bootServer({ authToken });
    disposables.push(() => s.dispose());
    seedCoordinatorThread(s);
    const machineId = insertMachine(s, { name: 'sync-todo-msg-warm' });
    const token = machineToken(s, machineId);
    const release = s.machineHub.subscribeMachine(s.team.id, machineId, () => {});
    disposables.push(release);

    const task = await dispatchTask(s, machineId, 'Todo message warm idle task');
    expect((await setStatus(s, token, task.workerSessionId, 'active', 1)).status).toBe(200);
    expect((await setStatus(s, token, task.workerSessionId, 'completed', 1)).status).toBe(200);
    expect((await setStatus(s, token, task.workerSessionId, 'warm_idle', 1)).status).toBe(200);

    const res = await s.app.request(`/api/todos/${task.id}/messages`, {
      method: 'POST',
      headers: ownerHeaders(authToken),
      body: JSON.stringify({
        content: 'Continue via thread message',
        clientMessageId: 'cm-thread-msg-warm-1',
      }),
    });
    expect(res.status).toBe(201);
    expect(s.db.select().from(todoTable).where(eq(todoTable.id, task.id)).get()?.phase).toBe(
      'building',
    );
  });

  test('answering an OAR question card reopens the todo for completed, warm_idle, and waiting_question workers', async () => {
    const authToken = 'owner-token-question-reopen';
    const s = bootServer({ authToken });
    disposables.push(() => s.dispose());
    seedCoordinatorThread(s);
    const machineId = insertMachine(s, { name: 'sync-question-reopen' });
    const token = machineToken(s, machineId);
    const sent: Array<Record<string, unknown>> = [];
    const release = s.machineHub.subscribeMachine(s.team.id, machineId, (event: unknown) => {
      sent.push(event as Record<string, unknown>);
    });
    disposables.push(release);

    const completedTask = await dispatchTask(s, machineId, 'Completed question task');
    expect((await setStatus(s, token, completedTask.workerSessionId, 'active', 1)).status).toBe(
      200,
    );
    expect((await setStatus(s, token, completedTask.workerSessionId, 'completed', 1)).status).toBe(
      200,
    );
    const completedCard = forwardOarQuestion(
      { db: s.db, hub: s.hub, convHub: s.convHub, user: s.user },
      {
        teamId: s.team.id,
        sessionId: completedTask.workerSessionId,
        parentChiefThreadId: THREAD_ID,
        record: {
          kind: 'ask_user',
          requestId: 'req-completed-q',
          questions: [{ header: 'Confirm', question: 'Proceed?', options: [{ label: 'Yes' }] }],
        },
      },
    );
    const ansCompleted = await s.app.request(
      `/api/teams/${s.team.id}/chief/threads/${completedCard.threadId}/questions/${completedCard.requestId}/answer`,
      {
        method: 'POST',
        headers: ownerHeaders(authToken),
        body: JSON.stringify({ answers: [{ header: 'Confirm', choices: ['Yes'] }] }),
      },
    );
    expect(ansCompleted.status).toBe(200);
    expect(
      s.db.select().from(todoTable).where(eq(todoTable.id, completedTask.id)).get()?.phase,
    ).toBe('building');

    const warmTask = await dispatchTask(s, machineId, 'Warm idle question task');
    expect((await setStatus(s, token, warmTask.workerSessionId, 'active', 1)).status).toBe(200);
    expect((await setStatus(s, token, warmTask.workerSessionId, 'completed', 1)).status).toBe(200);
    expect((await setStatus(s, token, warmTask.workerSessionId, 'warm_idle', 1)).status).toBe(200);
    const warmCard = forwardOarQuestion(
      { db: s.db, hub: s.hub, convHub: s.convHub, user: s.user },
      {
        teamId: s.team.id,
        sessionId: warmTask.workerSessionId,
        parentChiefThreadId: THREAD_ID,
        record: {
          kind: 'ask_user',
          requestId: 'req-warm-q',
          questions: [{ header: 'Confirm', question: 'Continue?', options: [{ label: 'Go' }] }],
        },
      },
    );
    const ansWarm = await s.app.request(
      `/api/teams/${s.team.id}/chief/threads/${warmCard.threadId}/questions/${warmCard.requestId}/answer`,
      {
        method: 'POST',
        headers: ownerHeaders(authToken),
        body: JSON.stringify({ answers: [{ header: 'Confirm', choices: ['Go'] }] }),
      },
    );
    expect(ansWarm.status).toBe(200);
    expect(
      sent.some(
        (ev) => ev.type === 'oar.worker.input' && ev.sessionId === warmTask.workerSessionId,
      ),
    ).toBe(true);
    expect(
      s.db.select().from(sessionTable).where(eq(sessionTable.id, warmTask.workerSessionId)).get()
        ?.status,
    ).toBe('active');
    expect(s.db.select().from(todoTable).where(eq(todoTable.id, warmTask.id)).get()?.phase).toBe(
      'building',
    );

    const waitingTask = await dispatchTask(s, machineId, 'Waiting question task');
    expect((await setStatus(s, token, waitingTask.workerSessionId, 'active', 1)).status).toBe(200);
    expect(
      (await setStatus(s, token, waitingTask.workerSessionId, 'waiting_question', 1)).status,
    ).toBe(200);
    s.db
      .update(todoTable)
      .set({ phase: 'needs_input' })
      .where(eq(todoTable.id, waitingTask.id))
      .run();
    const waitingCard = forwardOarQuestion(
      { db: s.db, hub: s.hub, convHub: s.convHub, user: s.user },
      {
        teamId: s.team.id,
        sessionId: waitingTask.workerSessionId,
        parentChiefThreadId: THREAD_ID,
        record: {
          kind: 'ask_user',
          requestId: 'req-waiting-q',
          questions: [{ header: 'Choice', question: 'Which one?', options: [{ label: 'A' }] }],
        },
      },
    );
    const ansWaiting = await s.app.request(
      `/api/teams/${s.team.id}/chief/threads/${waitingCard.threadId}/questions/${waitingCard.requestId}/answer`,
      {
        method: 'POST',
        headers: ownerHeaders(authToken),
        body: JSON.stringify({ answers: [{ header: 'Choice', choices: ['A'] }] }),
      },
    );
    expect(ansWaiting.status).toBe(200);
    expect(
      s.db.select().from(sessionTable).where(eq(sessionTable.id, waitingTask.workerSessionId)).get()
        ?.status,
    ).toBe('active');
    expect(s.db.select().from(todoTable).where(eq(todoTable.id, waitingTask.id)).get()?.phase).toBe(
      'building',
    );
  });

  test('answering an OAR question card after warm_idle disposed resumes epoch 2, and answering an approval card reopens needs_input', async () => {
    const authToken = 'owner-token-disposed-approval';
    const s = bootServer({ authToken });
    disposables.push(() => s.dispose());
    seedCoordinatorThread(s);
    const machineId = insertMachine(s, { name: 'sync-disposed-approval' });
    const token = machineToken(s, machineId);
    const sent: Array<Record<string, unknown>> = [];
    const release = s.machineHub.subscribeMachine(s.team.id, machineId, (event: unknown) => {
      sent.push(event as Record<string, unknown>);
    });
    disposables.push(release);

    const disposedTask = await dispatchTask(s, machineId, 'Disposed question task');
    expect((await setStatus(s, token, disposedTask.workerSessionId, 'active', 1)).status).toBe(200);
    expect((await setStatus(s, token, disposedTask.workerSessionId, 'completed', 1)).status).toBe(
      200,
    );
    expect((await setStatus(s, token, disposedTask.workerSessionId, 'warm_idle', 1)).status).toBe(
      200,
    );
    expect((await setStatus(s, token, disposedTask.workerSessionId, 'disposed', 1)).status).toBe(
      200,
    );
    const disposedCard = forwardOarQuestion(
      { db: s.db, hub: s.hub, convHub: s.convHub, user: s.user },
      {
        teamId: s.team.id,
        sessionId: disposedTask.workerSessionId,
        parentChiefThreadId: THREAD_ID,
        record: {
          kind: 'ask_user',
          requestId: 'req-disposed-q',
          questions: [{ header: 'Resume', question: 'Keep going?', options: [{ label: 'Yes' }] }],
        },
      },
    );
    const ansDisposed = await s.app.request(
      `/api/teams/${s.team.id}/chief/threads/${disposedCard.threadId}/questions/${disposedCard.requestId}/answer`,
      {
        method: 'POST',
        headers: ownerHeaders(authToken),
        body: JSON.stringify({ answers: [{ header: 'Resume', choices: ['Yes'] }] }),
      },
    );
    expect(ansDisposed.status).toBe(200);
    expect(
      sent.some(
        (ev) =>
          ev.type === 'oar.worker' &&
          ev.sessionId === disposedTask.workerSessionId &&
          ev.runEpoch === 2,
      ),
    ).toBe(true);
    expect(
      s.db.select().from(todoTable).where(eq(todoTable.id, disposedTask.id)).get()?.phase,
    ).toBe('building');

    const approvalTask = await dispatchTask(s, machineId, 'Approval task');
    expect((await setStatus(s, token, approvalTask.workerSessionId, 'active', 1)).status).toBe(200);
    expect(
      (await setStatus(s, token, approvalTask.workerSessionId, 'waiting_approval', 1)).status,
    ).toBe(200);
    s.db
      .update(todoTable)
      .set({ phase: 'needs_input' })
      .where(eq(todoTable.id, approvalTask.id))
      .run();
    const approvalCard = forwardOarApproval(
      { db: s.db, hub: s.hub, convHub: s.convHub, user: s.user },
      {
        teamId: s.team.id,
        sessionId: approvalTask.workerSessionId,
        parentChiefThreadId: THREAD_ID,
        record: { requestId: 'req-approve-1', text: 'Run deploy script?' },
      },
    );
    const ansApproval = await s.app.request(
      `/api/teams/${s.team.id}/chief/threads/${approvalCard.threadId}/questions/${approvalCard.cardId}/answer`,
      {
        method: 'POST',
        headers: ownerHeaders(authToken),
        body: JSON.stringify({
          answers: [{ header: 'Sensitive approval', choices: ['Approve'] }],
        }),
      },
    );
    expect(ansApproval.status).toBe(200);
    expect(
      s.db
        .select()
        .from(sessionTable)
        .where(eq(sessionTable.id, approvalTask.workerSessionId))
        .get()?.status,
    ).toBe('active');
    expect(
      s.db.select().from(todoTable).where(eq(todoTable.id, approvalTask.id)).get()?.phase,
    ).toBe('building');
  });

  test('preserves closed, archived, planning, queued-opening, offline, and stopping guards, and restores watch on cold /messages resume', async () => {
    const authToken = 'owner-token-guards';
    const s = bootServer({ authToken });
    disposables.push(() => s.dispose());
    seedCoordinatorThread(s);
    const machineId = insertMachine(s, { name: 'sync-guards' });
    const token = machineToken(s, machineId);
    let release: (() => void) | null = s.machineHub.subscribeMachine(
      s.team.id,
      machineId,
      () => {},
    );
    disposables.push(() => release?.());

    const dispatchDeps = oarWorkerDispatchOf(s.ctx);

    const planningTask = await dispatchTask(s, machineId, 'Planning guard');
    s.db
      .update(todoTable)
      .set({ phase: 'planning' })
      .where(eq(todoTable.id, planningTask.id))
      .run();
    expect(reopenTodoForFollowup(dispatchDeps, planningTask.workerSessionId)).toBeNull();
    expect(
      s.db.select().from(todoTable).where(eq(todoTable.id, planningTask.id)).get()?.phase,
    ).toBe('planning');

    const queuedTask = await dispatchTask(s, machineId, 'Queued opening guard');
    s.db.update(todoTable).set({ phase: 'queued' }).where(eq(todoTable.id, queuedTask.id)).run();
    expect(reopenTodoForFollowup(dispatchDeps, queuedTask.workerSessionId)).toBeNull();
    expect(s.db.select().from(todoTable).where(eq(todoTable.id, queuedTask.id)).get()?.phase).toBe(
      'queued',
    );

    const closedTask = await dispatchTask(s, machineId, 'Closed guard');
    s.db.update(todoTable).set({ phase: 'closed' }).where(eq(todoTable.id, closedTask.id)).run();
    expect(reopenTodoForFollowup(dispatchDeps, closedTask.workerSessionId)).toBeNull();
    expect(s.db.select().from(todoTable).where(eq(todoTable.id, closedTask.id)).get()?.phase).toBe(
      'closed',
    );

    const archivedTask = await dispatchTask(s, machineId, 'Archived guard');
    s.db
      .update(todoTable)
      .set({ phase: 'done', archivedAt: Date.now() })
      .where(eq(todoTable.id, archivedTask.id))
      .run();
    expect(reopenTodoForFollowup(dispatchDeps, archivedTask.workerSessionId)).toBeNull();
    expect(
      s.db.select().from(todoTable).where(eq(todoTable.id, archivedTask.id)).get()?.phase,
    ).toBe('done');

    const coldMsgTask = await dispatchTask(s, machineId, 'Cold message watch restore');
    expect((await setStatus(s, token, coldMsgTask.workerSessionId, 'active', 1)).status).toBe(200);
    expect((await setStatus(s, token, coldMsgTask.workerSessionId, 'completed', 1)).status).toBe(
      200,
    );
    const coldMsgRes = await s.app.request(`/api/todos/${coldMsgTask.id}/messages`, {
      method: 'POST',
      headers: ownerHeaders(authToken),
      body: JSON.stringify({ content: 'Cold resume check', clientMessageId: 'cm-cold-watch-1' }),
    });
    expect(coldMsgRes.status).toBe(201);
    const chiefRow = s.db.select().from(chief).where(eq(chief.teamId, s.team.id)).get();
    expect(chiefRow?.watches.some((watch) => watch.todoId === coldMsgTask.id)).toBe(true);

    const stoppingTask = await dispatchTask(s, machineId, 'Stopping guard');
    expect((await setStatus(s, token, stoppingTask.workerSessionId, 'active', 1)).status).toBe(200);
    expect((await setStatus(s, token, stoppingTask.workerSessionId, 'completed', 1)).status).toBe(
      200,
    );
    s.db
      .update(sessionTable)
      .set({ status: 'stopping' })
      .where(eq(sessionTable.id, stoppingTask.workerSessionId))
      .run();
    const stoppingRes = await s.app.request(
      `/api/oar/sessions/${stoppingTask.workerSessionId}/input`,
      {
        method: 'POST',
        headers: ownerHeaders(authToken),
        body: JSON.stringify({ text: 'While stopping', clientMessageId: 'cm-stopping-1' }),
      },
    );
    expect(stoppingRes.status).toBe(200);
    expect(
      s.db.select().from(todoTable).where(eq(todoTable.id, stoppingTask.id)).get()?.phase,
    ).toBe('done');

    const offlineTask = await dispatchTask(s, machineId, 'Offline guard');
    expect((await setStatus(s, token, offlineTask.workerSessionId, 'active', 1)).status).toBe(200);
    expect((await setStatus(s, token, offlineTask.workerSessionId, 'completed', 1)).status).toBe(
      200,
    );
    release();
    release = null;
    const offlineRes = await s.app.request(
      `/api/oar/sessions/${offlineTask.workerSessionId}/input`,
      {
        method: 'POST',
        headers: ownerHeaders(authToken),
        body: JSON.stringify({ text: 'While offline', clientMessageId: 'cm-offline-1' }),
      },
    );
    expect(offlineRes.status).toBe(200);
    expect(s.db.select().from(todoTable).where(eq(todoTable.id, offlineTask.id)).get()?.phase).toBe(
      'done',
    );
  });
});
