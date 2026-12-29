import { newChiefThreadId } from '@cairn/shared';
import { asc, eq } from 'drizzle-orm';
import { describe, expect, test, vi } from 'vitest';
import {
  attachment,
  chief,
  chiefMessage,
  chiefThread,
  coordinatorInput,
  designVersion,
  machine,
  oarSessionFollowup,
  project,
  session as sessionTable,
  team,
  todo,
} from '../src/db/schema.js';
import { sha256Hex } from '../src/lib/crypto.js';
import { newRecordId, newUuidv7, nowMs } from '../src/lib/ids.js';
import { oarStreamStoreOf } from '../src/routes/oar-streams.js';
import { askQuestionContentOf } from '../src/services/coordinator/coordinator-question-store.js';
import { ensureChief } from '../src/services/coordinator/coordinator-store.js';
import { renderWakeState } from '../src/services/coordinator/wake-state.js';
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

  test('native approval stream record sets waiting_approval without creating a card when unlinked', async () => {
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
    ).toBe('waiting_approval');
    expect(s.db.select().from(chiefMessage).all()).toHaveLength(0);
  });

  test('ask_user surfaces worker attachments above the card, strips attachment tokens from question text, and never duplicates on completion', async () => {
    const s = bootServer({ authToken: OWNER_TOKEN });
    const machineId = insertMachine(s, { name: 'tw-dev-ask-attach' });
    const token = machineToken(s, machineId);
    const projectId = createProject(s, 'ask-attach-proj');
    const threadId = createChannelThread(s, projectId);
    const sessionId = insertWorker(s, { machineId, parentChiefThreadId: threadId });
    seedLinkedTodo(s, sessionId, projectId);

    const pngBase64 = Buffer.from(
      '89504e470d0a1a0a0000000d49484452000000010000000108060000001f15c4890000000a49444154789c63000100000500010d0a2db40000000049454e44ae426082',
      'hex',
    ).toString('base64');
    const published = vi.spyOn(s.convHub, 'publishMessage');
    const imgRes = await s.app.request('/api/machine/oar/attachments', {
      method: 'POST',
      headers: headers(token),
      body: JSON.stringify({
        sessionId,
        runEpoch: 1,
        requestId: 'att-img-1',
        fileName: 'compare.png',
        contentBase64: pngBase64,
      }),
    });
    expect(imgRes.status).toBe(200);
    const img = (await imgRes.json()) as { id: string; token: string };

    const htmlRes = await s.app.request('/api/machine/oar/attachments', {
      method: 'POST',
      headers: headers(token),
      body: JSON.stringify({
        sessionId,
        runEpoch: 1,
        requestId: 'att-html-1',
        fileName: 'prototype.html',
        contentBase64: Buffer.from(
          '<!doctype html><html><body>proto</body></html>',
          'utf8',
        ).toString('base64'),
      }),
    });
    expect(htmlRes.status).toBe(200);
    const proto = (await htmlRes.json()) as { id: string; token: string };

    const pending = s.app.request('/api/machine/oar/questions', {
      method: 'POST',
      headers: headers(token),
      body: JSON.stringify({
        sessionId,
        runEpoch: 1,
        requestId: 'req-with-attachments',
        questions: [
          {
            header: '展示方案',
            question: `先看对比图或交互原型，再选展示方式：\n\n${img.token}\n\n${proto.token}`,
            options: [{ label: '方案 A', recommended: true }, { label: '方案 B' }],
          },
        ],
      }),
    });

    for (let i = 0; i < 40; i++) {
      if (s.db.select().from(chiefMessage).where(eq(chiefMessage.id, 'req-with-attachments')).get())
        break;
      await new Promise((r) => setTimeout(r, 25));
    }

    const threadRows = s.db
      .select()
      .from(chiefMessage)
      .where(eq(chiefMessage.threadId, threadId))
      .orderBy(asc(chiefMessage.createdAt))
      .all();
    const imgRow = threadRows.find((r) => r.id === `worker-attach-${img.id}`);
    const protoRow = threadRows.find((r) => r.id === `worker-attach-${proto.id}`);
    const cardRow = threadRows.find((r) => r.id === 'req-with-attachments');
    expect(imgRow).toBeTruthy();
    expect(protoRow).toBeTruthy();
    expect(cardRow).toBeTruthy();
    expect(imgRow!.createdAt).toBeLessThan(cardRow!.createdAt);
    expect(protoRow!.createdAt).toBeLessThan(cardRow!.createdAt);

    const card = askQuestionContentOf(cardRow?.content);
    expect(card?.questions[0]?.question).toBe('先看对比图或交互原型，再选展示方式：');
    expect(card?.questions[0]?.question).not.toContain('](attachment:');

    await s.app.request(
      `/api/teams/${s.team.id}/chief/threads/${threadId}/questions/req-with-attachments/answer`,
      {
        method: 'POST',
        headers: { authorization: `Bearer ${OWNER_TOKEN}`, 'content-type': 'application/json' },
        body: JSON.stringify({ answers: [{ header: '展示方案', choices: ['方案 A'] }] }),
      },
    );
    expect((await pending).status).toBe(200);

    const completed = await s.app.request(`/api/machine/oar/sessions/${sessionId}/status`, {
      method: 'POST',
      headers: headers(token),
      body: JSON.stringify({ sessionId, runEpoch: 1, status: 'completed' }),
    });
    expect(completed.status).toBe(200);

    const delivered = published.mock.calls
      .filter(([target]) => target === threadId)
      .map(([, message]) => message.id)
      .filter((id) => id.startsWith('worker-attach-'));
    expect(delivered.sort()).toEqual([imgRow!.id, protoRow!.id].sort());

    const afterRows = s.db
      .select()
      .from(chiefMessage)
      .where(eq(chiefMessage.threadId, threadId))
      .all();
    expect(afterRows.filter((r) => r.id === `worker-attach-${img.id}`)).toHaveLength(1);
    expect(afterRows.filter((r) => r.id === `worker-attach-${proto.id}`)).toHaveLength(1);
  });

  test('ask_user parks after parkMs, survives worker completed status without marking done or skipped, and resumes on late answer', async () => {
    const s = bootServer({ authToken: OWNER_TOKEN });
    s.ctx.oarQuestionParkMs = 80;
    const machineId = insertMachine(s, { name: 'tw-dev-ask-park' });
    const token = machineToken(s, machineId);
    const projectId = createProject(s, 'ask-park-proj');
    const threadId = createChannelThread(s, projectId);
    const sessionId = insertWorker(s, { machineId, parentChiefThreadId: threadId });
    const todoId = seedLinkedTodo(s, sessionId, projectId);

    const parkedRes = await s.app.request('/api/machine/oar/questions', {
      method: 'POST',
      headers: headers(token),
      body: JSON.stringify(questionBody(sessionId, 1, 'req-park-1')),
    });
    expect(parkedRes.status).toBe(200);
    const parkedBody = (await parkedRes.json()) as {
      requestId: string;
      parked?: boolean;
      reason?: string;
    };
    expect(parkedBody.requestId).toBe('req-park-1');
    expect(parkedBody.parked).toBe(true);
    expect(parkedBody.reason).toBeTruthy();

    const parkedCard = askQuestionContentOf(
      s.db.select().from(chiefMessage).where(eq(chiefMessage.id, 'req-park-1')).get()?.content,
    );
    expect(parkedCard?.status).toBe('pending');
    expect(typeof parkedCard?.parkedAt).toBe('number');

    const statusRes = await s.app.request(`/api/machine/oar/sessions/${sessionId}/status`, {
      method: 'POST',
      headers: headers(token),
      body: JSON.stringify({ sessionId, runEpoch: 1, status: 'completed' }),
    });
    expect(statusRes.status).toBe(200);

    const cardAfterComplete = askQuestionContentOf(
      s.db.select().from(chiefMessage).where(eq(chiefMessage.id, 'req-park-1')).get()?.content,
    );
    expect(cardAfterComplete?.status).toBe('pending');
    expect(s.db.select().from(todo).where(eq(todo.id, todoId)).get()?.phase).toBe('needs_input');

    const events: Array<Record<string, unknown>> = [];
    s.machineHub.subscribeMachine(s.team.id, machineId, (ev: unknown) =>
      events.push(ev as Record<string, unknown>),
    );

    const answerRes = await s.app.request(
      `/api/teams/${s.team.id}/chief/threads/${threadId}/questions/req-park-1/answer`,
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

  test('skipping a parked question after worker completed cancels it and resumes worker at runEpoch+1', async () => {
    const s = bootServer({ authToken: OWNER_TOKEN });
    s.ctx.oarQuestionParkMs = 80;
    const machineId = insertMachine(s, { name: 'tw-dev-ask-park-skip' });
    const token = machineToken(s, machineId);
    const projectId = createProject(s, 'ask-park-skip-proj');
    const threadId = createChannelThread(s, projectId);
    const sessionId = insertWorker(s, { machineId, parentChiefThreadId: threadId });
    seedLinkedTodo(s, sessionId, projectId);

    const parkedRes = await s.app.request('/api/machine/oar/questions', {
      method: 'POST',
      headers: headers(token),
      body: JSON.stringify(questionBody(sessionId, 1, 'req-park-skip-1')),
    });
    expect(parkedRes.status).toBe(200);
    expect(((await parkedRes.json()) as { parked?: boolean }).parked).toBe(true);

    await s.app.request(`/api/machine/oar/sessions/${sessionId}/status`, {
      method: 'POST',
      headers: headers(token),
      body: JSON.stringify({ sessionId, runEpoch: 1, status: 'completed' }),
    });

    const events: Array<Record<string, unknown>> = [];
    s.machineHub.subscribeMachine(s.team.id, machineId, (ev: unknown) =>
      events.push(ev as Record<string, unknown>),
    );

    const cancelRes = await s.app.request(
      `/api/teams/${s.team.id}/chief/threads/${threadId}/questions/req-park-skip-1/cancel`,
      { method: 'POST', headers: { authorization: `Bearer ${OWNER_TOKEN}` } },
    );
    expect(cancelRes.status).toBe(200);
    const cancelledCard = askQuestionContentOf(
      s.db.select().from(chiefMessage).where(eq(chiefMessage.id, 'req-park-skip-1')).get()?.content,
    );
    expect(cancelledCard?.status).toBe('cancelled');
    const dispatched = events.filter((e) => e.type === 'oar.worker');
    expect(dispatched).toHaveLength(1);
    expect(dispatched[0]?.runEpoch).toBe(2);
    expect(String(dispatched[0]?.prompt ?? '')).toContain('cancelled');
  });

  test('answering a parked question during the post-park turn-drain window does not drop the answer or mark done prematurely', async () => {
    const s = bootServer({ authToken: OWNER_TOKEN });
    s.ctx.oarQuestionParkMs = 80;
    const machineId = insertMachine(s, { name: 'tw-dev-ask-park-drain' });
    const token = machineToken(s, machineId);
    const projectId = createProject(s, 'ask-park-drain-proj');
    const threadId = createChannelThread(s, projectId);
    const sessionId = insertWorker(s, { machineId, parentChiefThreadId: threadId });
    const todoId = seedLinkedTodo(s, sessionId, projectId);

    const events: Array<Record<string, unknown>> = [];
    s.machineHub.subscribeMachine(s.team.id, machineId, (ev: unknown) =>
      events.push(ev as Record<string, unknown>),
    );

    const parkedRes = await s.app.request('/api/machine/oar/questions', {
      method: 'POST',
      headers: headers(token),
      body: JSON.stringify(questionBody(sessionId, 1, 'req-park-drain-1')),
    });
    expect(parkedRes.status).toBe(200);
    expect(((await parkedRes.json()) as { parked?: boolean }).parked).toBe(true);

    const answerRes = await s.app.request(
      `/api/teams/${s.team.id}/chief/threads/${threadId}/questions/req-park-drain-1/answer`,
      {
        method: 'POST',
        headers: { authorization: `Bearer ${OWNER_TOKEN}`, 'content-type': 'application/json' },
        body: JSON.stringify({ answers: [{ header: 'Choice', choices: ['A'] }] }),
      },
    );
    expect(answerRes.status).toBe(200);

    const statusRes = await s.app.request(`/api/machine/oar/sessions/${sessionId}/status`, {
      method: 'POST',
      headers: headers(token),
      body: JSON.stringify({ sessionId, runEpoch: 1, status: 'completed' }),
    });
    expect(statusRes.status).toBe(200);

    expect(s.db.select().from(todo).where(eq(todo.id, todoId)).get()?.phase).not.toBe('done');
    const dispatched = events.filter((e) => e.type === 'oar.worker');
    expect(dispatched).toHaveLength(1);
    expect(dispatched[0]?.runEpoch).toBe(2);
    expect(String(dispatched[0]?.prompt ?? '')).toContain('A');
  });

  test('answering a parked question while the runner is offline durably queues follow-up instead of failing', async () => {
    const s = bootServer({ authToken: OWNER_TOKEN });
    s.ctx.oarQuestionParkMs = 80;
    const machineId = insertMachine(s, { name: 'tw-dev-ask-park-offline' });
    const token = machineToken(s, machineId);
    const projectId = createProject(s, 'ask-park-offline-proj');
    const threadId = createChannelThread(s, projectId);
    const sessionId = insertWorker(s, { machineId, parentChiefThreadId: threadId });
    seedLinkedTodo(s, sessionId, projectId);

    const parkedRes = await s.app.request('/api/machine/oar/questions', {
      method: 'POST',
      headers: headers(token),
      body: JSON.stringify(questionBody(sessionId, 1, 'req-park-offline-1')),
    });
    expect(parkedRes.status).toBe(200);

    await s.app.request(`/api/machine/oar/sessions/${sessionId}/status`, {
      method: 'POST',
      headers: headers(token),
      body: JSON.stringify({ sessionId, runEpoch: 1, status: 'completed' }),
    });

    const answerRes = await s.app.request(
      `/api/teams/${s.team.id}/chief/threads/${threadId}/questions/req-park-offline-1/answer`,
      {
        method: 'POST',
        headers: { authorization: `Bearer ${OWNER_TOKEN}`, 'content-type': 'application/json' },
        body: JSON.stringify({ answers: [{ header: 'Choice', choices: ['A'] }] }),
      },
    );
    expect(answerRes.status).toBe(200);
    const followups = s.db
      .select()
      .from(oarSessionFollowup)
      .where(eq(oarSessionFollowup.sessionId, sessionId))
      .all();
    expect(followups).toHaveLength(1);
    expect(followups[0]?.state).toBe('queued_offline');
    expect(followups[0]?.text).toContain('A');
  });

  test('direct owner input closes stale parked question cards so the next completion settles cleanly', async () => {
    const s = bootServer({ authToken: OWNER_TOKEN });
    s.ctx.oarQuestionParkMs = 80;
    const machineId = insertMachine(s, { name: 'tw-dev-ask-park-steer' });
    const token = machineToken(s, machineId);
    const projectId = createProject(s, 'ask-park-steer-proj');
    const threadId = createChannelThread(s, projectId);
    const sessionId = insertWorker(s, { machineId, parentChiefThreadId: threadId });
    seedLinkedTodo(s, sessionId, projectId);

    s.machineHub.subscribeMachine(s.team.id, machineId, () => {});

    const parkedRes = await s.app.request('/api/machine/oar/questions', {
      method: 'POST',
      headers: headers(token),
      body: JSON.stringify(questionBody(sessionId, 1, 'req-park-steer-1')),
    });
    expect(parkedRes.status).toBe(200);

    await s.app.request(`/api/machine/oar/sessions/${sessionId}/status`, {
      method: 'POST',
      headers: headers(token),
      body: JSON.stringify({ sessionId, runEpoch: 1, status: 'completed' }),
    });

    const steerRes = await s.app.request(`/api/oar/sessions/${sessionId}/input`, {
      method: 'POST',
      headers: { authorization: `Bearer ${OWNER_TOKEN}`, 'content-type': 'application/json' },
      body: JSON.stringify({ text: 'Just use option A and finish up.' }),
    });
    expect(steerRes.status).toBe(200);

    const card = askQuestionContentOf(
      s.db.select().from(chiefMessage).where(eq(chiefMessage.id, 'req-park-steer-1')).get()
        ?.content,
    );
    expect(card?.status).toBe('cancelled');
  });

  test('worker attach_file automatically grants attachment to both worker and owning Coordinator session metadata and completes surfacing without token in reply', async () => {
    const s = bootServer({ authToken: OWNER_TOKEN });
    const machineId = insertMachine(s, { name: 'tw-dev-attach-grant' });
    const token = machineToken(s, machineId);
    const projectId = createProject(s, 'attach-grant-proj');
    const threadId = createChannelThread(s, projectId);
    const sessionId = insertWorker(s, { machineId, parentChiefThreadId: threadId });
    seedLinkedTodo(s, sessionId, projectId);

    const store = oarStreamStoreOf(s.ctx);
    const coord = await store.createSessionIfAbsent({
      teamId: s.team.id,
      kind: 'coordinator',
      runtime: 'pi',
      parentChiefThreadId: threadId,
      dispatchClientMessageId: threadId,
    });

    const uploadRes = await s.app.request('/api/machine/oar/attachments', {
      method: 'POST',
      headers: headers(token),
      body: JSON.stringify({
        sessionId,
        runEpoch: 1,
        requestId: 'req-html-auto-grant',
        fileName: 'oar-ff8eb99f5018bf5d3db914f6bc35b920.html',
        contentBase64: Buffer.from(
          '<!doctype html><html><body>验收报告</body></html>',
          'utf8',
        ).toString('base64'),
      }),
    });
    expect(uploadRes.status).toBe(200);
    const uploaded = (await uploadRes.json()) as { id: string; key: string };

    expect(store.readSessionMetadata(sessionId)?.grantedAttachmentIds).toContain(uploaded.id);
    expect(store.readSessionMetadata(coord.session.id)?.grantedAttachmentIds).toContain(
      uploaded.id,
    );

    const readBack = await s.app.request('/api/machine/oar/attachments/read', {
      method: 'POST',
      headers: headers(token),
      body: JSON.stringify({ sessionId, runEpoch: 1, attachmentId: uploaded.id }),
    });
    expect(readBack.status).toBe(200);

    const completedRes = await s.app.request(`/api/machine/oar/sessions/${sessionId}/status`, {
      method: 'POST',
      headers: headers(token),
      body: JSON.stringify({ sessionId, runEpoch: 1, status: 'completed' }),
    });
    expect(completedRes.status).toBe(200);

    const surfaced = s.db
      .select()
      .from(chiefMessage)
      .where(eq(chiefMessage.id, `worker-attach-${uploaded.id}`))
      .get();
    expect(surfaced?.threadId).toBe(threadId);
    expect(surfaced?.content).toBe(
      `![oar-ff8eb99f5018bf5d3db914f6bc35b920.html](attachment:${uploaded.key})`,
    );
  });

  test('a file the worker attaches shows in the owner conversation at once, and the completion wake still names it as already shown', async () => {
    const s = bootServer({ authToken: OWNER_TOKEN });
    const machineId = insertMachine(s, { name: 'tw-dev-attach-now' });
    const token = machineToken(s, machineId);
    const projectId = createProject(s, 'attach-now-proj');
    const threadId = createChannelThread(s, projectId);
    const sessionId = insertWorker(s, { machineId, parentChiefThreadId: threadId });
    seedLinkedTodo(s, sessionId, projectId);
    const published = vi.spyOn(s.convHub, 'publishMessage');

    const uploadRes = await s.app.request('/api/machine/oar/attachments', {
      method: 'POST',
      headers: headers(token),
      body: JSON.stringify({
        sessionId,
        runEpoch: 1,
        requestId: 'req-report-now',
        fileName: 'acceptance-report.html',
        contentBase64: Buffer.from(
          '<!doctype html><html><body>报告</body></html>',
          'utf8',
        ).toString('base64'),
      }),
    });
    expect(uploadRes.status).toBe(200);
    const uploaded = (await uploadRes.json()) as { id: string; key: string };

    const shownWhileRunning = s.db
      .select()
      .from(chiefMessage)
      .where(eq(chiefMessage.id, `worker-attach-${uploaded.id}`))
      .get();
    expect(shownWhileRunning?.threadId).toBe(threadId);
    expect(shownWhileRunning?.content).toBe(
      `![acceptance-report.html](attachment:${uploaded.key})`,
    );
    expect(published).toHaveBeenCalledWith(
      threadId,
      expect.objectContaining({ id: `worker-attach-${uploaded.id}` }),
    );

    const completedRes = await s.app.request(`/api/machine/oar/sessions/${sessionId}/status`, {
      method: 'POST',
      headers: headers(token),
      body: JSON.stringify({ sessionId, runEpoch: 1, status: 'completed' }),
    });
    expect(completedRes.status).toBe(200);

    expect(
      s.db
        .select()
        .from(chiefMessage)
        .where(eq(chiefMessage.threadId, threadId))
        .all()
        .filter((row) => String(row.content).includes(uploaded.key)),
    ).toHaveLength(1);
    const wakes = s.db
      .select()
      .from(coordinatorInput)
      .where(eq(coordinatorInput.threadId, threadId))
      .all()
      .map((row) => renderWakeState(s.db, row.content));
    expect(wakes.at(-1)).toContain('the conversation already shows them');
    expect(wakes.at(-1)).toContain('acceptance-report.html');
  });
});

describe('a worker session keeps one open card when it asks again', () => {
  const ownerJson = { authorization: `Bearer ${OWNER_TOKEN}`, 'content-type': 'application/json' };

  function openCards(s: TestServer, threadId: string) {
    return s.db
      .select()
      .from(chiefMessage)
      .where(eq(chiefMessage.threadId, threadId))
      .all()
      .flatMap((row) => {
        const content = askQuestionContentOf(row.content);
        return content?.status === 'pending' ? [{ id: row.id, content }] : [];
      });
  }

  async function until(check: () => boolean): Promise<void> {
    for (let i = 0; i < 80 && !check(); i++) await new Promise((r) => setTimeout(r, 25));
    expect(check()).toBe(true);
  }

  function workerInProject(s: TestServer, name: string) {
    const machineId = insertMachine(s, { name });
    const token = machineToken(s, machineId);
    const threadId = createChannelThread(s, createProject(s, `${name}-proj`));
    const sessionId = insertWorker(s, { machineId, parentChiefThreadId: threadId });
    return { machineId, token, threadId, sessionId };
  }

  test('asking again after the first ask was cut off shows the one card with the latest wording, and its answer reaches the retry', async () => {
    const s = bootServer({ authToken: OWNER_TOKEN });
    s.ctx.oarQuestionParkMs = 30_000;
    const { token, threadId, sessionId } = workerInProject(s, 'tw-dev-ask-retry');

    const cutOff = s.app.request('/api/machine/oar/questions', {
      method: 'POST',
      headers: headers(token),
      body: JSON.stringify(questionBody(sessionId, 1, 'req-first-ask')),
    });
    await until(() => openCards(s, threadId).length === 1);

    const retried = s.app.request('/api/machine/oar/questions', {
      method: 'POST',
      headers: headers(token),
      body: JSON.stringify({
        ...questionBody(sessionId, 1, 'req-retried-ask'),
        questions: [{ header: 'Choice', question: 'Which one now?', options: [{ label: 'A' }] }],
      }),
    });
    await until(() =>
      openCards(s, threadId).some(
        (card) =>
          card.id === 'req-retried-ask' || card.content.questions[0]?.question === 'Which one now?',
      ),
    );

    const open = openCards(s, threadId);
    expect(open.map((card) => card.content.questions[0]?.question)).toEqual(['Which one now?']);
    const answerRes = await s.app.request(
      `/api/teams/${s.team.id}/chief/threads/${threadId}/questions/${open[0]!.id}/answer`,
      {
        method: 'POST',
        headers: ownerJson,
        body: JSON.stringify({ answers: [{ header: 'Choice', choices: ['A'] }] }),
      },
    );
    expect(answerRes.status).toBe(200);
    const retriedBody = (await (await retried).json()) as { answer?: string };
    expect(retriedBody.answer).toContain('A');
    await cutOff;
    expect(openCards(s, threadId)).toEqual([]);
  });

  test('asking again after the question parked keeps one card, and answering it resumes the task once', async () => {
    const s = bootServer({ authToken: OWNER_TOKEN });
    s.ctx.oarQuestionParkMs = 80;
    const { machineId, token, threadId, sessionId } = workerInProject(s, 'tw-dev-ask-reask');

    for (const requestId of ['req-parked-ask', 'req-asked-again']) {
      const res = await s.app.request('/api/machine/oar/questions', {
        method: 'POST',
        headers: headers(token),
        body: JSON.stringify(questionBody(sessionId, 1, requestId)),
      });
      expect(((await res.json()) as { parked?: boolean }).parked).toBe(true);
    }
    await s.app.request(`/api/machine/oar/sessions/${sessionId}/status`, {
      method: 'POST',
      headers: headers(token),
      body: JSON.stringify({ sessionId, runEpoch: 1, status: 'completed' }),
    });

    const open = openCards(s, threadId);
    expect(open).toHaveLength(1);
    const events: Array<Record<string, unknown>> = [];
    s.machineHub.subscribeMachine(s.team.id, machineId, (ev: unknown) =>
      events.push(ev as Record<string, unknown>),
    );
    const answerRes = await s.app.request(
      `/api/teams/${s.team.id}/chief/threads/${threadId}/questions/${open[0]!.id}/answer`,
      {
        method: 'POST',
        headers: ownerJson,
        body: JSON.stringify({ answers: [{ header: 'Choice', choices: ['A'] }] }),
      },
    );
    expect(answerRes.status).toBe(200);
    expect(openCards(s, threadId)).toEqual([]);
    expect(events.filter((e) => e.type === 'oar.worker')).toHaveLength(1);
  });

  test('requesting approval again after the first request was cut off shows one approval card', async () => {
    const s = bootServer({ authToken: OWNER_TOKEN });
    const { token, threadId, sessionId } = workerInProject(s, 'tw-dev-approval-retry');
    const approvalBody = (requestId: string, text: string) =>
      JSON.stringify({ sessionId, runEpoch: 1, requestId, text });

    const cutOff = s.app.request('/api/machine/oar/approvals', {
      method: 'POST',
      headers: headers(token),
      body: approvalBody('req-first-approval', 'Deploy?'),
    });
    await until(() => openCards(s, threadId).length === 1);
    const retried = s.app.request('/api/machine/oar/approvals', {
      method: 'POST',
      headers: headers(token),
      body: approvalBody('req-retried-approval', 'Deploy to production?'),
    });
    await until(() =>
      openCards(s, threadId).some((card) =>
        card.content.questions[0]?.question.includes('production'),
      ),
    );

    const open = openCards(s, threadId);
    expect(open).toHaveLength(1);
    const answerRes = await s.app.request(
      `/api/teams/${s.team.id}/chief/threads/${threadId}/questions/${open[0]!.id}/answer`,
      {
        method: 'POST',
        headers: ownerJson,
        body: JSON.stringify({ answers: [{ header: 'Sensitive approval', choices: ['Approve'] }] }),
      },
    );
    expect(answerRes.status).toBe(200);
    expect(await (await retried).json()).toMatchObject({ approved: true });
    await cutOff;
    expect(openCards(s, threadId)).toEqual([]);
  });

  test('ask_user binds resolved attachments atomically on the first SSE announce without a partial publish', async () => {
    const s = bootServer({ authToken: OWNER_TOKEN });
    const { token, threadId, sessionId } = workerInProject(s, 'tw-dev-atomic-att');
    const attId = 'att_atomic_1';
    const attKey = `${s.team.id}/${attId}.html`;
    s.db
      .insert(attachment)
      .values({
        id: attId,
        teamId: s.team.id,
        fileName: 'mockup.html',
        mimeType: 'text/html',
        sizeBytes: 128,
        storageKey: attKey,
        status: 'ready',
        createdBy: s.user.id,
        grantId: 'grant-atomic-1',
        scope: 'deliverable',
        createdAt: nowMs(),
      })
      .run();

    const published: Array<{ id: string; content: string }> = [];
    const unsubscribe = s.convHub.subscribe(threadId, {
      send: async (ev) => {
        const msg =
          'type' in ev && ev.type === 'message' && 'message' in ev
            ? (ev.message as { id?: string; content?: string })
            : null;
        if (msg?.id === 'req-atomic-att-1' && typeof msg.content === 'string') {
          published.push({ id: msg.id, content: msg.content });
        }
      },
    });

    const pending = s.app.request('/api/machine/oar/questions', {
      method: 'POST',
      headers: headers(token),
      body: JSON.stringify({
        sessionId,
        runEpoch: 1,
        requestId: 'req-atomic-att-1',
        attachmentIds: [attId],
        questions: [
          {
            header: 'Mockup',
            question: `Approve [mockup.html](attachment:${attKey})?`,
            options: [{ label: 'Ship it' }],
          },
        ],
      }),
    });

    await until(() => published.length >= 1);
    await new Promise((r) => setTimeout(r, 30));
    unsubscribe();

    expect(published).toHaveLength(1);
    const firstPayload = askQuestionContentOf(published[0]!.content);
    expect(firstPayload?.attachments?.map((a) => a.attachmentId)).toEqual([attId]);
    expect(firstPayload?.questions[0]?.question).toContain(`(attachment:${attId})`);

    const answerRes = await s.app.request(
      `/api/teams/${s.team.id}/chief/threads/${threadId}/questions/req-atomic-att-1/answer`,
      {
        method: 'POST',
        headers: ownerJson,
        body: JSON.stringify({ answers: [{ header: 'Mockup', choices: ['Ship it'] }] }),
      },
    );
    expect(answerRes.status).toBe(200);
    expect((await pending).status).toBe(200);
  });
});
