import { newChiefThreadId } from '@cairn/shared';
import { eq } from 'drizzle-orm';
import { describe, expect, test } from 'vitest';
import {
  attachment,
  chief,
  chiefMessage,
  chiefThread,
  designVersion,
  machine,
  project,
  session as sessionTable,
  team,
  todo,
} from '../src/db/schema.js';
import { sha256Hex } from '../src/lib/crypto.js';
import { newRecordId, newUuidv7, nowMs } from '../src/lib/ids.js';
import { ensureChief } from '../src/services/chief-store.js';
import { bootServer, insertMachine, type TestServer } from './helpers.js';

const OWNER_TOKEN = 'owner-token-oar-host-tools';

function machineToken(s: TestServer, machineId: string): string {
  const token = `machine-token-${machineId}`;
  s.db
    .update(machine)
    .set({ tokenHash: sha256Hex(token) })
    .where(eq(machine.id, machineId))
    .run();
  return token;
}

function headers(token: string) {
  return { authorization: `Bearer ${token}`, 'content-type': 'application/json' };
}

function createProject(s: TestServer, name: string): string {
  const id = newUuidv7();
  s.db.insert(project).values({ id, name, teamId: s.team.id }).run();
  return id;
}

function createChannelThread(s: TestServer, projectId: string): string {
  const chiefRow = ensureChief({ db: s.db, hub: s.ctx.hub, user: s.user }, s.team.id);
  const threadId = newChiefThreadId(newUuidv7());
  const now = nowMs();
  s.db
    .insert(chiefThread)
    .values({
      id: threadId,
      chiefId: chiefRow.id,
      userId: s.user.id,
      teamId: s.team.id,
      projectId,
      title: `Channel ${projectId}`,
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

function insertWorker(
  s: TestServer,
  input: {
    machineId: string;
    parentChiefThreadId?: string | null;
    status?: (typeof sessionTable.$inferSelect)['status'];
    runEpoch?: number;
    updatedAt?: number;
  },
): string {
  const id = newRecordId();
  const at = nowMs();
  s.db
    .insert(sessionTable)
    .values({
      id,
      teamId: s.team.id,
      kind: 'worker',
      runtime: 'antigravity',
      machineId: input.machineId,
      ...(input.parentChiefThreadId !== undefined
        ? { parentChiefThreadId: input.parentChiefThreadId }
        : {}),
      status: input.status ?? 'active',
      runEpoch: input.runEpoch ?? 1,
      epochCursors: {},
      createdAt: at,
      updatedAt: input.updatedAt ?? at,
    })
    .run();
  return id;
}

function seedLinkedTodo(s: TestServer, sessionId: string, projectId: string): string {
  const id = newRecordId();
  const at = nowMs();
  s.db
    .insert(todo)
    .values({
      id,
      teamId: s.team.id,
      projectId,
      title: 'host tool artifact',
      phase: 'building',
      phaseAt: at,
      seqNum: 1,
      latestBuildId: sessionId,
    })
    .run();
  return id;
}

function questionBody(sessionId: string, runEpoch: number, requestId: string) {
  return {
    sessionId,
    runEpoch,
    requestId,
    questions: [{ header: 'Choice', question: 'Which?', options: [{ label: 'A' }] }],
  };
}

describe('OAR worker host-tool routes', () => {
  test('ask_user and request_approval forward owner-visible cards for the calling session', async () => {
    const s = bootServer({ authToken: OWNER_TOKEN });
    const machineId = insertMachine(s, { name: 'tw-dev-host-tools' });
    const token = machineToken(s, machineId);
    const sessionId = insertWorker(s, { machineId });

    const pendingQuestion = s.app.request('/api/machine/oar/questions', {
      method: 'POST',
      headers: headers(token),
      body: JSON.stringify(questionBody(sessionId, 1, 'req-question-1')),
    });
    for (let i = 0; i < 40; i++) {
      if (s.db.select().from(chiefMessage).where(eq(chiefMessage.id, 'req-question-1')).get())
        break;
      await new Promise((r) => setTimeout(r, 25));
    }
    const qCard = s.db
      .select()
      .from(chiefMessage)
      .where(eq(chiefMessage.id, 'req-question-1'))
      .get();
    expect(qCard).toBeTruthy();
    await s.app.request(
      `/api/teams/${s.team.id}/chief/threads/${qCard!.threadId}/questions/req-question-1/answer`,
      {
        method: 'POST',
        headers: { authorization: `Bearer ${OWNER_TOKEN}`, 'content-type': 'application/json' },
        body: JSON.stringify({ answers: [{ header: 'Choice', choices: ['A'] }] }),
      },
    );
    const question = await pendingQuestion;
    expect(question.status).toBe(200);
    expect(await question.json()).toMatchObject({ requestId: 'req-question-1' });

    const pendingApproval = s.app.request('/api/machine/oar/approvals', {
      method: 'POST',
      headers: headers(token),
      body: JSON.stringify({
        sessionId,
        runEpoch: 1,
        requestId: 'req-approval-1',
        text: 'Deploy?',
      }),
    });
    for (let i = 0; i < 40; i++) {
      const card = s.db
        .select()
        .from(chiefMessage)
        .all()
        .find((row) => String(row.content).includes('req-approval-1'));
      if (card) break;
      await new Promise((r) => setTimeout(r, 25));
    }
    const aCard = s.db
      .select()
      .from(chiefMessage)
      .all()
      .find((row) => String(row.content).includes('req-approval-1'));
    expect(aCard).toBeTruthy();
    await s.app.request(
      `/api/teams/${s.team.id}/chief/threads/${aCard!.threadId}/questions/${aCard!.id}/answer`,
      {
        method: 'POST',
        headers: { authorization: `Bearer ${OWNER_TOKEN}`, 'content-type': 'application/json' },
        body: JSON.stringify({ answers: [{ header: 'Sensitive approval', choices: ['Approve'] }] }),
      },
    );
    const approval = await pendingApproval;
    expect(approval.status).toBe(200);
    expect(await approval.json()).toMatchObject({ approved: true });
  });

  test('two live workers stay bound to their own threads and todos', async () => {
    const s = bootServer({ authToken: OWNER_TOKEN });
    const machineId = insertMachine(s, { name: 'tw-dev-host-binding' });
    const token = machineToken(s, machineId);
    const projectOne = createProject(s, 'project-one');
    const projectTwo = createProject(s, 'project-two');
    const threadOne = createChannelThread(s, projectOne);
    const threadTwo = createChannelThread(s, projectTwo);
    const workerOne = insertWorker(s, {
      machineId,
      parentChiefThreadId: threadOne,
      updatedAt: 100,
    });
    insertWorker(s, {
      machineId,
      parentChiefThreadId: threadTwo,
      updatedAt: 200,
    });
    const todoOne = seedLinkedTodo(s, workerOne, projectOne);

    const pendingQuestion = s.app.request('/api/machine/oar/questions', {
      method: 'POST',
      headers: headers(token),
      body: JSON.stringify(questionBody(workerOne, 1, 'req-worker-one')),
    });
    for (let i = 0; i < 40; i++) {
      if (s.db.select().from(chiefMessage).where(eq(chiefMessage.id, 'req-worker-one')).get())
        break;
      await new Promise((r) => setTimeout(r, 25));
    }
    expect(
      s.db.select().from(chiefMessage).where(eq(chiefMessage.id, 'req-worker-one')).get()?.threadId,
    ).toBe(threadOne);
    await s.app.request(
      `/api/teams/${s.team.id}/chief/threads/${threadOne}/questions/req-worker-one/answer`,
      {
        method: 'POST',
        headers: { authorization: `Bearer ${OWNER_TOKEN}`, 'content-type': 'application/json' },
        body: JSON.stringify({ answers: [{ header: 'Choice', choices: ['A'] }] }),
      },
    );
    const question = await pendingQuestion;
    expect(question.status).toBe(200);
    expect(await question.json()).toMatchObject({ requestId: 'req-worker-one' });

    const pendingApproval = s.app.request('/api/machine/oar/approvals', {
      method: 'POST',
      headers: headers(token),
      body: JSON.stringify({
        sessionId: workerOne,
        runEpoch: 1,
        requestId: 'approval-worker-one',
        text: 'Deploy project one?',
      }),
    });
    for (let i = 0; i < 40; i++) {
      const card = s.db
        .select()
        .from(chiefMessage)
        .all()
        .find((row) => String(row.content).includes('approval-worker-one'));
      if (card) break;
      await new Promise((r) => setTimeout(r, 25));
    }
    const approvalCard = s.db
      .select()
      .from(chiefMessage)
      .all()
      .find((row) => String(row.content).includes('approval-worker-one'));
    expect(approvalCard?.threadId).toBe(threadOne);
    await s.app.request(
      `/api/teams/${s.team.id}/chief/threads/${threadOne}/questions/${approvalCard!.id}/answer`,
      {
        method: 'POST',
        headers: { authorization: `Bearer ${OWNER_TOKEN}`, 'content-type': 'application/json' },
        body: JSON.stringify({ answers: [{ header: 'Sensitive approval', choices: ['Approve'] }] }),
      },
    );
    const approval = await pendingApproval;
    expect(approval.status).toBe(200);
    expect(await approval.json()).toMatchObject({ approved: true });

    const attachedResponse = await s.app.request('/api/machine/oar/attachments', {
      method: 'POST',
      headers: headers(token),
      body: JSON.stringify({
        sessionId: workerOne,
        runEpoch: 1,
        requestId: 'attach-project-one',
        fileName: 'report.html',
        caption: 'project one report',
        contentBase64: Buffer.from('<html><body>v1</body></html>', 'utf8').toString('base64'),
      }),
    });
    expect(attachedResponse.status).toBe(200);
    const rows = s.db.select().from(attachment).all();
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({
      todoId: todoOne,
      createdBy: `oar-session:${workerOne}`,
    });
    expect(s.db.select().from(designVersion).all()[0]).toMatchObject({
      scopeKey: todoOne,
      todoId: todoOne,
    });
  });

  test('host tools reject unbound, foreign, terminal, and superseded worker callers', async () => {
    const s = bootServer({ authToken: OWNER_TOKEN });
    const machineId = insertMachine(s, { name: 'tw-dev-host-negative' });
    const otherMachineId = insertMachine(s, { name: 'tw-dev-host-other' });
    const token = machineToken(s, machineId);
    const foreign = insertWorker(s, { machineId: otherMachineId });
    const completed = insertWorker(s, { machineId, status: 'completed' });
    const current = insertWorker(s, { machineId, runEpoch: 3 });
    const post = (path: string, body: unknown) =>
      s.app.request(path, {
        method: 'POST',
        headers: headers(token),
        body: JSON.stringify(body),
      });

    for (const [path, body] of [
      [
        '/api/machine/oar/questions',
        {
          runEpoch: 1,
          requestId: 'missing-question',
          questions: [{ header: 'Choice', question: 'Which?', options: [{ label: 'A' }] }],
        },
      ],
      ['/api/machine/oar/approvals', { runEpoch: 1, requestId: 'missing-approval' }],
      ['/api/machine/oar/secrets', { runEpoch: 1, name: 'DEPLOY_TOKEN' }],
      [
        '/api/machine/oar/attachments',
        {
          runEpoch: 1,
          fileName: 'notes.md',
          contentBase64: Buffer.from('notes', 'utf8').toString('base64'),
        },
      ],
    ] as const) {
      expect((await post(path, body)).status).toBe(400);
    }

    expect(
      (await post('/api/machine/oar/questions', questionBody(foreign, 1, 'foreign'))).status,
    ).toBe(404);
    expect(
      (await post('/api/machine/oar/questions', questionBody(completed, 1, 'completed'))).status,
    ).toBe(409);
    const stale = await post('/api/machine/oar/questions', questionBody(current, 2, 'stale'));
    expect(stale.status).toBe(409);
    expect(await stale.json()).toMatchObject({ code: 'stale_run_epoch' });
  });

  test('attach_file refuses a thread owned by another team', async () => {
    const s = bootServer({ authToken: OWNER_TOKEN });
    const machineId = insertMachine(s, { name: 'tw-dev-host-foreign-thread' });
    const token = machineToken(s, machineId);
    const sessionId = insertWorker(s, { machineId });
    const now = nowMs();
    s.db.insert(team).values({ id: 'foreign-team', name: 'Foreign', createdAt: now }).run();
    s.db
      .insert(chief)
      .values({
        id: 'foreign-chief',
        userId: 'foreign-user',
        teamId: 'foreign-team',
        watches: [],
        wakes: [],
        createdAt: now,
      })
      .run();
    const foreignThreadId = newChiefThreadId(newUuidv7());
    s.db
      .insert(chiefThread)
      .values({
        id: foreignThreadId,
        chiefId: 'foreign-chief',
        userId: 'foreign-user',
        teamId: 'foreign-team',
        projectId: null,
        title: 'Foreign thread',
        createdAt: now,
        updatedAt: now,
        sessionRuntime: 'pi',
        sessionId: '',
        sessionOpenedAt: now,
        toolDefHashes: {},
        toolResultHashes: {},
      })
      .run();

    const response = await s.app.request('/api/machine/oar/attachments', {
      method: 'POST',
      headers: headers(token),
      body: JSON.stringify({
        sessionId,
        runEpoch: 1,
        requestId: 'attach-foreign-thread',
        threadId: foreignThreadId,
        fileName: 'report.html',
        contentBase64: Buffer.from('<html><body>foreign</body></html>', 'utf8').toString('base64'),
      }),
    });

    expect(response.status).toBe(404);
    expect(await response.json()).toMatchObject({ error: 'thread not found' });
    expect(s.db.select().from(attachment).all()).toHaveLength(0);
  });

  test('attach_file records versions against the bound session todo', async () => {
    const s = bootServer({ authToken: OWNER_TOKEN });
    const machineId = insertMachine(s, { name: 'tw-dev-host-attach' });
    const token = machineToken(s, machineId);
    const projectId = createProject(s, 'host-tools');
    const sessionId = insertWorker(s, { machineId });
    const todoId = seedLinkedTodo(s, sessionId, projectId);

    const response = await s.app.request('/api/machine/oar/attachments', {
      method: 'POST',
      headers: headers(token),
      body: JSON.stringify({
        sessionId,
        runEpoch: 1,
        requestId: 'attach-version-v1',
        fileName: 'report.html',
        caption: 'report',
        contentBase64: Buffer.from('<html><body>v1</body></html>', 'utf8').toString('base64'),
      }),
    });
    expect(response.status).toBe(200);
    const attached = (await response.json()) as { token: string; sha256: string };
    expect(attached.token).toContain('![report]');
    expect(attached.token).toContain('.html');

    const versions = await s.db.select().from(designVersion).all();
    expect(versions).toHaveLength(1);
    expect(versions[0]).toMatchObject({ scopeKey: todoId, seq: 1, todoId });

    const repeat = await s.app.request('/api/machine/oar/attachments', {
      method: 'POST',
      headers: headers(token),
      body: JSON.stringify({
        sessionId,
        runEpoch: 1,
        requestId: 'attach-version-v2',
        fileName: 'report.html',
        contentBase64: Buffer.from('<html><body>v2</body></html>', 'utf8').toString('base64'),
      }),
    });
    expect(repeat.status).toBe(200);
    expect((await s.db.select().from(designVersion).all()).map((row) => row.seq)).toEqual([1, 2]);
  });

  test('ask_user blocks until answered, sets waiting_question, and resolves with answer text', async () => {
    const s = bootServer({ authToken: OWNER_TOKEN });
    const machineId = insertMachine(s, { name: 'tw-dev-ask-blocking' });
    const token = machineToken(s, machineId);
    const sessionId = insertWorker(s, { machineId });

    const pending = s.app.request('/api/machine/oar/questions', {
      method: 'POST',
      headers: headers(token),
      body: JSON.stringify(questionBody(sessionId, 1, 'req-block-1')),
    });

    for (let i = 0; i < 40; i++) {
      const row = s.db.select().from(sessionTable).where(eq(sessionTable.id, sessionId)).get();
      if (row?.status === 'waiting_question') break;
      await new Promise((r) => setTimeout(r, 25));
    }
    expect(
      s.db.select().from(sessionTable).where(eq(sessionTable.id, sessionId)).get()?.status,
    ).toBe('waiting_question');
    const card = s.db.select().from(chiefMessage).where(eq(chiefMessage.id, 'req-block-1')).get();
    expect(card).toBeTruthy();

    const answerRes = await s.app.request(
      `/api/teams/${s.team.id}/chief/threads/${card!.threadId}/questions/req-block-1/answer`,
      {
        method: 'POST',
        headers: { authorization: `Bearer ${OWNER_TOKEN}`, 'content-type': 'application/json' },
        body: JSON.stringify({ answers: [{ header: 'Choice', choices: ['A'] }] }),
      },
    );
    expect(answerRes.status).toBe(200);

    const result = await pending;
    expect(result.status).toBe(200);
    const body = (await result.json()) as { answer?: string; requestId?: string };
    expect(body.requestId).toBe('req-block-1');
    expect(body.answer).toContain('A');
    expect(
      s.db.select().from(sessionTable).where(eq(sessionTable.id, sessionId)).get()?.status,
    ).toBe('active');
  });

  test('ask_user cancel resolves blocked call with cancelled:true and leaves waiting_question', async () => {
    const s = bootServer({ authToken: OWNER_TOKEN });
    const machineId = insertMachine(s, { name: 'tw-dev-ask-cancel' });
    const token = machineToken(s, machineId);
    const sessionId = insertWorker(s, { machineId });

    const pending = s.app.request('/api/machine/oar/questions', {
      method: 'POST',
      headers: headers(token),
      body: JSON.stringify(questionBody(sessionId, 1, 'req-cancel-1')),
    });
    for (let i = 0; i < 40; i++) {
      const row = s.db.select().from(sessionTable).where(eq(sessionTable.id, sessionId)).get();
      if (row?.status === 'waiting_question') break;
      await new Promise((r) => setTimeout(r, 25));
    }
    const card = s.db.select().from(chiefMessage).where(eq(chiefMessage.id, 'req-cancel-1')).get();
    const cancelRes = await s.app.request(
      `/api/teams/${s.team.id}/chief/threads/${card!.threadId}/questions/req-cancel-1/cancel`,
      { method: 'POST', headers: { authorization: `Bearer ${OWNER_TOKEN}` } },
    );
    expect(cancelRes.status).toBe(200);

    const result = await pending;
    expect(result.status).toBe(200);
    expect(await result.json()).toMatchObject({ requestId: 'req-cancel-1', cancelled: true });
    expect(
      s.db.select().from(sessionTable).where(eq(sessionTable.id, sessionId)).get()?.status,
    ).toBe('waiting_question');
  });

  test('late answer after completed returns 200 and dispatches oar.worker at runEpoch+1', async () => {
    const s = bootServer({ authToken: OWNER_TOKEN });
    const machineId = insertMachine(s, { name: 'tw-dev-ask-late' });
    const token = machineToken(s, machineId);
    const sessionId = insertWorker(s, { machineId });

    const pending = s.app.request('/api/machine/oar/questions', {
      method: 'POST',
      headers: headers(token),
      body: JSON.stringify(questionBody(sessionId, 1, 'req-late-1')),
    });
    for (let i = 0; i < 40; i++) {
      const row = s.db.select().from(sessionTable).where(eq(sessionTable.id, sessionId)).get();
      if (row?.status === 'waiting_question') break;
      await new Promise((r) => setTimeout(r, 25));
    }
    const card = s.db.select().from(chiefMessage).where(eq(chiefMessage.id, 'req-late-1')).get();
    s.db
      .update(sessionTable)
      .set({ status: 'completed', updatedAt: Date.now() })
      .where(eq(sessionTable.id, sessionId))
      .run();
    expect((await pending).status).toBe(409);

    const events: Array<Record<string, unknown>> = [];
    s.machineHub.subscribeMachine(s.team.id, machineId, (ev: unknown) =>
      events.push(ev as Record<string, unknown>),
    );

    const answerRes = await s.app.request(
      `/api/teams/${s.team.id}/chief/threads/${card!.threadId}/questions/req-late-1/answer`,
      {
        method: 'POST',
        headers: { authorization: `Bearer ${OWNER_TOKEN}`, 'content-type': 'application/json' },
        body: JSON.stringify({ answers: [{ header: 'Choice', choices: ['A'] }] }),
      },
    );
    expect(answerRes.status).toBe(200);
    const dispatched = events.filter((e) => e.type === 'oar.worker');
    expect(dispatched).toHaveLength(1);
    expect(dispatched[0]?.runEpoch).toBe(2);
    expect(String(dispatched[0]?.prompt ?? '')).toContain('A');
  });

  test('native approval stream record does not set waiting_approval or create a card', async () => {
    const s = bootServer({ authToken: OWNER_TOKEN });
    const machineId = insertMachine(s, { name: 'tw-dev-approval-stream' });
    const token = machineToken(s, machineId);
    const sessionId = insertWorker(s, { machineId });

    const append = await s.app.request(`/api/machine/oar/sessions/${sessionId}/append`, {
      method: 'POST',
      headers: headers(token),
      body: JSON.stringify({
        sessionId,
        runEpoch: 1,
        records: [
          {
            oarSeq: 0,
            at: 1,
            kind: 'approval',
            payload: { requestId: 'native-approval-1', text: 'Deploy?' },
          },
        ],
      }),
    });
    expect(append.status).toBe(200);
    expect(
      s.db.select().from(sessionTable).where(eq(sessionTable.id, sessionId)).get()?.status,
    ).toBe('active');
    expect(s.db.select().from(chiefMessage).all()).toHaveLength(0);
  });
});
