import { eq } from 'drizzle-orm';
import { afterEach, describe, expect, test } from 'vitest';
import type { AppContext } from '../src/context.js';
import {
  chiefMessage,
  machine as machineTable,
  notification,
  schedule as scheduleTable,
  session as sessionTable,
  todo as todoTable,
} from '../src/db/schema.js';
import { sha256Hex } from '../src/lib/crypto.js';
import { oarWorkerDispatchOf } from '../src/routes/oar-streams.js';
import { askQuestionContentOf } from '../src/services/coordinator/coordinator-question-store.js';
import { sweepOfflineRunners } from '../src/services/machines/runner-offline.js';
import { oarApprovalCardId } from '../src/services/oar/oar-control-plane-hooks.js';
import { quotaWaitForSession, sweepQuotaWaitSteps } from '../src/services/providers/quota-wait.js';
import { createScheduler } from '../src/services/schedules/scheduler.js';
import { recordClientPresence } from '../src/services/tasks/thread-presence.js';
import { bootServer, insertMachine, postProject, req, type TestServer } from './helpers.js';

const OWNER_TOKEN = 'owner-token-oar-controls-routing';
const SECRET = ['sk', 'test', '8f9a2c1b8d7e6f5a4b3c2d1e'].join('-');
const disposables: Array<() => void> = [];
afterEach(() => {
  for (const dispose of disposables.splice(0)) dispose();
});

function ownerHeaders() {
  return { authorization: `Bearer ${OWNER_TOKEN}`, 'content-type': 'application/json' };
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

async function createSession(s: TestServer, token: string, machineId: string) {
  const response = await s.app.request('/api/machine/oar/sessions', {
    method: 'POST',
    headers: machineHeaders(token),
    body: JSON.stringify({
      teamId: s.team.id,
      kind: 'worker',
      runtime: 'antigravity',
      runtimeSessionId: `agy-${machineId}`,
    }),
  });
  expect(response.status).toBe(200);
  return ((await response.json()) as { session: { id: string; status: string } }).session;
}

async function appendRecords(
  s: TestServer,
  token: string,
  sessionId: string,
  records: Array<Record<string, unknown>>,
) {
  return s.app.request(`/api/machine/oar/sessions/${sessionId}/append`, {
    method: 'POST',
    headers: machineHeaders(token),
    body: JSON.stringify({ sessionId, runEpoch: 1, records }),
  });
}

async function linkedTodo(s: TestServer, sessionId: string, title = 'OAR controlled task') {
  const projectId = await postProject(s.app, `oar-controls-${title}`, {
    localPath: '/tmp/cairn-schedule-test',
  });
  const response = await req(s.app, 'POST', `/api/projects/${projectId}/todos`, {
    title,
    spec: 'exercise the OAR control plane',
  });
  expect(response.status).toBe(201);
  const created = (await response.json()) as { id: string };
  s.db
    .update(todoTable)
    .set({ latestBuildId: sessionId, phase: 'building' })
    .where(eq(todoTable.id, created.id))
    .run();
  return { projectId, todoId: created.id };
}

function sessionRow(s: TestServer, sessionId: string) {
  return s.db.select().from(sessionTable).where(eq(sessionTable.id, sessionId)).get();
}

function machineEvents(s: TestServer, machineId: string): unknown[] {
  const events: unknown[] = [];
  s.machineHub.subscribeMachine(s.team.id, machineId, (event) => events.push(event));
  return events;
}

function schedulerDeps(s: TestServer) {
  return { ...s.svc, oarWorkers: () => oarWorkerDispatchOf(s.ctx as AppContext) };
}

describe('OAR controls and routing', () => {
  test('a sensitive approval is redacted, blocks in waiting_approval, and the owner answer resumes the worker', async () => {
    const s = bootServer();
    disposables.push(() => s.dispose());
    const machineId = insertMachine(s, { name: 'approval-runner' });
    const token = machineToken(s, machineId);
    const events = machineEvents(s, machineId);
    const session = await createSession(s, token, machineId);
    const { todoId } = await linkedTodo(s, session.id, 'approval task');

    const pendingApproval = s.app.request('/api/machine/oar/approvals', {
      method: 'POST',
      headers: machineHeaders(token),
      body: JSON.stringify({
        sessionId: session.id,
        runEpoch: 1,
        requestId: 'approval-1',
        type: 'exec_command',
        text: `Run the deploy command with token ${SECRET}?`,
      }),
    });
    const cardId = oarApprovalCardId(session.id, 'approval-1');
    let cardRow: typeof chiefMessage.$inferSelect | undefined;
    for (let i = 0; i < 40; i += 1) {
      cardRow = s.db.select().from(chiefMessage).where(eq(chiefMessage.id, cardId)).get();
      if (cardRow !== undefined && sessionRow(s, session.id)?.status === 'waiting_approval') break;
      await new Promise((resolve) => setTimeout(resolve, 25));
    }
    expect(sessionRow(s, session.id)?.status).toBe('waiting_approval');
    expect(cardRow).toBeDefined();
    expect(cardRow?.content).not.toContain(SECRET);
    expect(cardRow?.content).toContain('[REDACTED]');
    const card = askQuestionContentOf(cardRow?.content);
    expect(card?.status).toBe('pending');
    expect(card?.questions[0]?.options.map((option) => option.decision)).toEqual([
      'allow-once',
      'refuse',
    ]);
    expect(
      s.db.select().from(notification).where(eq(notification.entityId, todoId)).all(),
    ).toMatchObject([{ type: 'plan_ready' }]);

    const answer = await s.app.request(
      `/api/teams/${s.team.id}/chief/threads/${cardRow?.threadId}/questions/${cardId}/answer`,
      {
        method: 'POST',
        headers: ownerHeaders(),
        body: JSON.stringify({
          answers: [{ header: 'Sensitive approval', choices: ['Approve'] }],
        }),
      },
    );
    expect(answer.status).toBe(200);
    const approvalResponse = await pendingApproval;
    expect(approvalResponse.status).toBe(200);
    expect(await approvalResponse.json()).toMatchObject({
      requestId: 'approval-1',
      approved: true,
    });
    const answered = askQuestionContentOf(
      s.db.select().from(chiefMessage).where(eq(chiefMessage.id, cardId)).get()?.content,
    );
    expect(answered?.status).toBe('answered');
    expect(sessionRow(s, session.id)?.status).toBe('active');
    expect(events).toBeDefined();
  });

  test('an owner answer to a forwarded OAR question resolves the blocking host-tool request', async () => {
    const s = bootServer();
    disposables.push(() => s.dispose());
    const machineId = insertMachine(s, { name: 'question-runner' });
    const token = machineToken(s, machineId);
    const events = machineEvents(s, machineId);
    const session = await createSession(s, token, machineId);
    await linkedTodo(s, session.id, 'question task');

    const pendingQuestion = s.app.request('/api/machine/oar/questions', {
      method: 'POST',
      headers: machineHeaders(token),
      body: JSON.stringify({
        sessionId: session.id,
        runEpoch: 1,
        requestId: 'question-1',
        questions: [
          {
            header: 'Scope',
            question: 'Which branch should I use?',
            options: [{ label: 'main' }, { label: 'release' }],
          },
        ],
      }),
    });
    let cardRow: typeof chiefMessage.$inferSelect | undefined;
    for (let i = 0; i < 40; i += 1) {
      cardRow = s.db.select().from(chiefMessage).where(eq(chiefMessage.id, 'question-1')).get();
      if (cardRow !== undefined && sessionRow(s, session.id)?.status === 'waiting_question') break;
      await new Promise((resolve) => setTimeout(resolve, 25));
    }
    expect(sessionRow(s, session.id)?.status).toBe('waiting_question');
    expect(cardRow).toBeDefined();

    const answer = await s.app.request(
      `/api/teams/${s.team.id}/chief/threads/${cardRow?.threadId}/questions/question-1/answer`,
      {
        method: 'POST',
        headers: ownerHeaders(),
        body: JSON.stringify({ answers: [{ header: 'Scope', choices: ['main'] }] }),
      },
    );
    expect(answer.status).toBe(200);
    const questionResponse = await pendingQuestion;
    expect(questionResponse.status).toBe(200);
    expect(await questionResponse.json()).toMatchObject({
      requestId: 'question-1',
      answer: expect.stringContaining('main'),
    });
    expect(sessionRow(s, session.id)?.status).toBe('active');
    expect(events).toBeDefined();
  });

  test('a rate-limit error parks the session until the owner arms wait-for-reset, then sweeps it back active', async () => {
    const s = bootServer();
    disposables.push(() => s.dispose());
    const machineId = insertMachine(s, { name: 'quota-runner' });
    const token = machineToken(s, machineId);
    const events = machineEvents(s, machineId);
    const session = await createSession(s, token, machineId);
    const { todoId } = await linkedTodo(s, session.id, 'quota task');

    const response = await appendRecords(s, token, session.id, [
      {
        oarSeq: 0,
        at: 1,
        kind: 'error',
        payload: {
          event: 'turn_ended',
          outcome: 'failed',
          failure: 'quota',
          reason: 'usage limit reached; retry after 1 second',
          retryAfterMs: 1_000,
        },
      },
    ]);
    expect(response.status).toBe(200);
    expect(sessionRow(s, session.id)?.status).toBe('rate_limited');
    const wait = quotaWaitForSession({ db: s.db }, session.id);
    expect(wait).toMatchObject({ kind: 'quota', providerId: 'antigravity', retryAfterMs: 1_000 });
    expect(wait?.userResumeAt).toBe(wait?.probeAt);
    expect(wait?.userResumeAt).toBeGreaterThan(0);
    expect(
      s.db.select().from(notification).where(eq(notification.entityId, todoId)).all(),
    ).toMatchObject([{ type: 'quota_wait' }]);

    const disarm = await s.app.request(`/api/todos/${todoId}/resume`, {
      method: 'POST',
      headers: ownerHeaders(),
      body: JSON.stringify({ resume: false }),
    });
    expect(disarm.status).toBe(200);
    expect(((await disarm.json()) as { userResumeAt: number | null }).userResumeAt).toBeNull();

    expect(await sweepQuotaWaitSteps(schedulerDeps(s), Date.now() + 2_000)).toBe(0);
    expect(events.some((event) => (event as { type?: unknown }).type === 'oar.worker.input')).toBe(
      false,
    );

    const arm = await s.app.request(`/api/todos/${todoId}/resume`, {
      method: 'POST',
      headers: ownerHeaders(),
      body: JSON.stringify({ resume: true }),
    });
    expect(arm.status).toBe(200);
    expect(((await arm.json()) as { userResumeAt: number }).userResumeAt).toBeGreaterThan(0);

    expect(await sweepQuotaWaitSteps(schedulerDeps(s), Date.now() + 2_000)).toBe(1);
    expect(sessionRow(s, session.id)?.status).toBe('opening');
    const redispatch = events.find(
      (event) => (event as { type?: unknown }).type === 'oar.worker',
    ) as { prompt?: string; runEpoch?: number } | undefined;
    expect(redispatch?.runEpoch).toBe(2);
    expect(redispatch?.prompt).toContain('wait is over');
    expect(quotaWaitForSession({ db: s.db }, session.id)).toBeNull();
  });

  test('waiting_approval presence routing targets the linked todo and reaches an active desktop', async () => {
    const s = bootServer();
    disposables.push(() => s.dispose());
    recordClientPresence(s.db, {
      userId: s.user.id,
      teamId: s.team.id,
      clientId: 'desk-oar',
      kind: 'desktop',
      focused: false,
      activeThreadId: null,
      screenLocked: false,
      systemIdleSec: 0,
      canNotify: true,
      seq: 1,
      automation: false,
    });
    const machineId = insertMachine(s, { name: 'presence-runner' });
    const token = machineToken(s, machineId);
    machineEvents(s, machineId);
    const session = await createSession(s, token, machineId);
    const { todoId } = await linkedTodo(s, session.id, 'presence task');

    const pendingApproval = s.app.request('/api/machine/oar/approvals', {
      method: 'POST',
      headers: machineHeaders(token),
      body: JSON.stringify({
        sessionId: session.id,
        runEpoch: 1,
        requestId: 'approval-presence',
        text: 'Approve the sensitive command?',
      }),
    });
    const cardId = oarApprovalCardId(session.id, 'approval-presence');
    let cardRow: typeof chiefMessage.$inferSelect | undefined;
    for (let i = 0; i < 40; i += 1) {
      cardRow = s.db.select().from(chiefMessage).where(eq(chiefMessage.id, cardId)).get();
      if (cardRow !== undefined) break;
      await new Promise((resolve) => setTimeout(resolve, 25));
    }
    expect(
      s.db.select().from(notification).where(eq(notification.entityId, todoId)).all(),
    ).toMatchObject([
      { type: 'plan_ready', deliveryStatus: 'desktop', deliveryTarget: 'client:desk-oar' },
    ]);
    await s.app.request(
      `/api/teams/${s.team.id}/chief/threads/${cardRow?.threadId}/questions/${cardId}/answer`,
      {
        method: 'POST',
        headers: ownerHeaders(),
        body: JSON.stringify({
          answers: [{ header: 'Sensitive approval', choices: ['Approve'] }],
        }),
      },
    );
    expect((await pendingApproval).status).toBe(200);
  });

  test('runner offline parks a live OAR worker and leaves reconnect to presence reconciliation', async () => {
    const s = bootServer();
    disposables.push(() => s.dispose());
    const machineId = insertMachine(s, { name: 'offline-runner' });
    const token = machineToken(s, machineId);
    const session = await createSession(s, token, machineId);
    await linkedTodo(s, session.id, 'offline task');
    s.db
      .update(sessionTable)
      .set({ status: 'active' })
      .where(eq(sessionTable.id, session.id))
      .run();
    s.db
      .update(machineTable)
      .set({ online: false, lastSeenAt: 1_000 })
      .where(eq(machineTable.id, machineId))
      .run();

    sweepOfflineRunners(schedulerDeps(s), 1_000 + 2 * 60_000 + 1);
    expect(sessionRow(s, session.id)?.status).toBe('parked_offline');
    const notice = s.db
      .select()
      .from(chiefMessage)
      .where(eq(chiefMessage.id, `runner-offline-${machineId}`))
      .get();
    expect(notice?.content).toContain('parked_offline');

    const events = machineEvents(s, machineId);
    s.db.update(machineTable).set({ online: true }).where(eq(machineTable.id, machineId)).run();
    sweepOfflineRunners(schedulerDeps(s), 1_000 + 2 * 60_000 + 2);
    expect(sessionRow(s, session.id)?.status).toBe('parked_offline');
    const inputs = events.filter(
      (event) => (event as { type?: unknown }).type === 'oar.worker.input',
    );
    expect(inputs).toHaveLength(0);
  });

  test('a due schedule inputs a live OAR worker and dispatches a fresh worker after the prior session terminalized', async () => {
    const s = bootServer();
    disposables.push(() => s.dispose());
    const machineId = insertMachine(s, { name: 'schedule-runner' });
    const token = machineToken(s, machineId);
    const events = machineEvents(s, machineId);
    const session = await createSession(s, token, machineId);
    const { projectId, todoId } = await linkedTodo(s, session.id, 'schedule task');
    s.db
      .update(sessionTable)
      .set({ status: 'active' })
      .where(eq(sessionTable.id, session.id))
      .run();

    const created = await req(s.app, 'POST', '/api/schedules', {
      todoId,
      kind: 'once',
      at: Date.now() + 60_000,
      prompt: 'check the deployment',
    });
    expect(created.status).toBe(201);
    const schedule = (await created.json()) as { id: string; nextRunAt: number };
    const dueAt = Date.now() - 1;
    s.db
      .update(scheduleTable)
      .set({ nextRunAt: dueAt })
      .where(eq(scheduleTable.id, schedule.id))
      .run();

    const scheduler = createScheduler(schedulerDeps(s), { tickMs: 60_000 });
    await scheduler.tick(dueAt + 1);
    const liveInput = events.find(
      (event) => (event as { type?: unknown }).type === 'oar.worker.input',
    ) as { text?: string; sessionId?: string } | undefined;
    expect(liveInput?.sessionId).toBe(session.id);
    expect(liveInput?.text).toContain('check the deployment');
    expect(
      s.db.select().from(scheduleTable).where(eq(scheduleTable.id, schedule.id)).get(),
    ).toMatchObject({ lastRunStatus: 'started', lastRunStepId: session.id, nextRunAt: null });

    s.db
      .update(sessionTable)
      .set({ status: 'completed', closedAt: Date.now() })
      .where(eq(sessionTable.id, session.id))
      .run();
    s.db
      .update(scheduleTable)
      .set({ nextRunAt: dueAt + 10, lastRunStepId: null, lastRunStatus: null })
      .where(eq(scheduleTable.id, schedule.id))
      .run();
    await scheduler.tick(dueAt + 11);

    const dispatch = events.find((event) => (event as { type?: unknown }).type === 'oar.worker') as
      | { sessionId?: string; prompt?: string }
      | undefined;
    expect(dispatch?.sessionId).toBeDefined();
    expect(dispatch?.sessionId).not.toBe(session.id);
    expect(dispatch?.prompt).toContain('check the deployment');
    const nextSessionId = dispatch?.sessionId as string;
    expect(s.db.select().from(todoTable).where(eq(todoTable.id, todoId)).get()?.latestBuildId).toBe(
      nextSessionId,
    );
    expect(
      s.db.select().from(scheduleTable).where(eq(scheduleTable.id, schedule.id)).get(),
    ).toMatchObject({ lastRunStatus: 'started', lastRunStepId: nextSessionId, nextRunAt: null });
    expect(projectId).toBeTruthy();
  });
});
