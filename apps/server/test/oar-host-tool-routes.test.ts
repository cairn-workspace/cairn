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

    const question = await s.app.request('/api/machine/oar/questions', {
      method: 'POST',
      headers: headers(token),
      body: JSON.stringify(questionBody(sessionId, 1, 'req-question-1')),
    });
    expect(question.status).toBe(200);
    expect(await question.json()).toMatchObject({ requestId: 'req-question-1' });

    const approval = await s.app.request('/api/machine/oar/approvals', {
      method: 'POST',
      headers: headers(token),
      body: JSON.stringify({
        sessionId,
        runEpoch: 1,
        requestId: 'req-approval-1',
        text: 'Deploy?',
      }),
    });
    expect(approval.status).toBe(200);
    expect(await approval.json()).toMatchObject({ cardId: expect.any(String) });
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

    const question = await s.app.request('/api/machine/oar/questions', {
      method: 'POST',
      headers: headers(token),
      body: JSON.stringify(questionBody(workerOne, 1, 'req-worker-one')),
    });
    expect(question.status).toBe(200);
    expect(await question.json()).toMatchObject({ threadId: threadOne });
    expect(
      s.db.select().from(chiefMessage).where(eq(chiefMessage.id, 'req-worker-one')).get()?.threadId,
    ).toBe(threadOne);

    const approval = await s.app.request('/api/machine/oar/approvals', {
      method: 'POST',
      headers: headers(token),
      body: JSON.stringify({
        sessionId: workerOne,
        runEpoch: 1,
        requestId: 'approval-worker-one',
        text: 'Deploy project one?',
      }),
    });
    expect(approval.status).toBe(200);
    expect(await approval.json()).toMatchObject({ threadId: threadOne });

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
});
