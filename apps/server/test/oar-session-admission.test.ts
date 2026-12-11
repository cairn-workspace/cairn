import { eq } from 'drizzle-orm';
import { describe, expect, test } from 'vitest';
import {
  attachment,
  chiefMessage,
  designVersion,
  machine,
  project,
  session as sessionTable,
  todo,
} from '../src/db/schema.js';
import { sha256Hex } from '../src/lib/crypto.js';
import { newRecordId, nowMs } from '../src/lib/ids.js';
import { oarStreamStoreOf } from '../src/routes-oar-streams.js';
import { bootServer, insertMachine, type TestServer } from './helpers.js';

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

function insertWorker(
  s: TestServer,
  input: {
    machineId: string;
    status?: (typeof sessionTable.$inferSelect)['status'];
    runEpoch?: number;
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
      status: input.status ?? 'active',
      runEpoch: input.runEpoch ?? 1,
      epochCursors: {},
      createdAt: at,
      updatedAt: at,
    })
    .run();
  return id;
}

function workerRow(s: TestServer, sessionId: string) {
  return s.db.select().from(sessionTable).where(eq(sessionTable.id, sessionId)).get();
}

function appendBody(sessionId: string, runEpoch: number, oarSeq = 0) {
  return {
    sessionId,
    runEpoch,
    records: [{ oarSeq, at: 1, kind: 'assistant', payload: { text: 'late' } }],
  };
}

async function post(s: TestServer, token: string, path: string, body: unknown) {
  return s.app.request(path, {
    method: 'POST',
    headers: headers(token),
    body: JSON.stringify(body),
  });
}

function seedLinkedTodo(s: TestServer, sessionId: string): string {
  const projectId = newRecordId();
  const todoId = newRecordId();
  const at = nowMs();
  s.db.insert(project).values({ id: projectId, name: 'admission', teamId: s.team.id }).run();
  s.db
    .insert(todo)
    .values({
      id: todoId,
      teamId: s.team.id,
      projectId,
      title: 'admission artifact',
      phase: 'building',
      phaseAt: at,
      seqNum: 1,
      latestBuildId: sessionId,
    })
    .run();
  return todoId;
}

describe('OAR runner report admission', () => {
  test('an append after the session closed is refused with session_closed and writes nothing', async () => {
    const s = bootServer();
    const machineId = insertMachine(s, { name: 'admission-closed' });
    const token = machineToken(s, machineId);
    const sessionId = insertWorker(s, { machineId, status: 'completed' });

    const response = await post(
      s,
      token,
      `/api/machine/oar/sessions/${sessionId}/append`,
      appendBody(sessionId, 1),
    );

    expect(response.status).toBe(409);
    expect(await response.json()).toMatchObject({ code: 'session_closed' });
    expect(oarStreamStoreOf(s.ctx).readAll(sessionId)).toEqual([]);
    expect(workerRow(s, sessionId)).toMatchObject({
      status: 'completed',
      runEpoch: 1,
      nextGlobalSeq: 1,
    });
  });

  test('a completed worker enters warm_idle and accepts same-epoch records and reactivation', async () => {
    const s = bootServer();
    const machineId = insertMachine(s, { name: 'admission-warm-idle' });
    const token = machineToken(s, machineId);
    const sessionId = insertWorker(s, { machineId, runEpoch: 2 });

    const completed = await post(s, token, `/api/machine/oar/sessions/${sessionId}/status`, {
      sessionId,
      runEpoch: 2,
      status: 'completed',
    });
    expect(completed.status).toBe(200);
    expect(workerRow(s, sessionId)).toMatchObject({
      status: 'completed',
      closedAt: expect.any(Number),
    });

    const closedAppend = await post(
      s,
      token,
      `/api/machine/oar/sessions/${sessionId}/append`,
      appendBody(sessionId, 2),
    );
    expect(closedAppend.status).toBe(409);
    expect(await closedAppend.json()).toMatchObject({ code: 'session_closed' });

    const warm = await post(s, token, `/api/machine/oar/sessions/${sessionId}/status`, {
      sessionId,
      runEpoch: 2,
      status: 'warm_idle',
    });
    expect(warm.status).toBe(200);
    expect(workerRow(s, sessionId)).toMatchObject({
      status: 'warm_idle',
      closedAt: expect.any(Number),
    });

    const append = await post(
      s,
      token,
      `/api/machine/oar/sessions/${sessionId}/append`,
      appendBody(sessionId, 2),
    );
    expect(append.status).toBe(200);

    const active = await post(s, token, `/api/machine/oar/sessions/${sessionId}/status`, {
      sessionId,
      runEpoch: 2,
      status: 'active',
    });
    expect(active.status).toBe(200);
    expect(workerRow(s, sessionId)).toMatchObject({
      status: 'active',
      runEpoch: 2,
      closedAt: null,
    });
  });

  test('a status for an older or newer epoch is refused and leaves the row unchanged', async () => {
    const s = bootServer();
    const machineId = insertMachine(s, { name: 'admission-status-epoch' });
    const token = machineToken(s, machineId);
    const sessionId = insertWorker(s, { machineId, runEpoch: 3 });

    const stale = await post(s, token, `/api/machine/oar/sessions/${sessionId}/status`, {
      sessionId,
      runEpoch: 2,
      status: 'completed',
    });
    expect(stale.status).toBe(409);
    expect(await stale.json()).toMatchObject({ code: 'stale_run_epoch' });
    expect(workerRow(s, sessionId)).toMatchObject({
      status: 'active',
      runEpoch: 3,
      closedAt: null,
    });

    const future = await post(s, token, `/api/machine/oar/sessions/${sessionId}/status`, {
      sessionId,
      runEpoch: 4,
      status: 'active',
    });
    expect(future.status).toBe(409);
    expect(await future.json()).toMatchObject({ code: 'future_run_epoch' });
    expect(workerRow(s, sessionId)).toMatchObject({
      status: 'active',
      runEpoch: 3,
      closedAt: null,
    });
  });

  test('an append for an unallocated epoch is refused and does not lift the session epoch', async () => {
    const s = bootServer();
    const machineId = insertMachine(s, { name: 'admission-append-epoch' });
    const token = machineToken(s, machineId);
    const sessionId = insertWorker(s, { machineId, runEpoch: 1 });

    const response = await post(
      s,
      token,
      `/api/machine/oar/sessions/${sessionId}/append`,
      appendBody(sessionId, 2),
    );

    expect(response.status).toBe(409);
    expect(await response.json()).toMatchObject({ code: 'future_run_epoch' });
    expect(workerRow(s, sessionId)).toMatchObject({ runEpoch: 1, nextGlobalSeq: 1 });
    expect(oarStreamStoreOf(s.ctx).readAll(sessionId)).toEqual([]);
  });

  test('a host-tool request for a disposed session or a newer epoch is refused with a typed code', async () => {
    const s = bootServer();
    const machineId = insertMachine(s, { name: 'admission-host-tools' });
    const token = machineToken(s, machineId);
    const disposed = insertWorker(s, { machineId, status: 'disposed' });
    const live = insertWorker(s, { machineId, runEpoch: 2 });
    const body = (sessionId: string, runEpoch: number, requestId: string) => ({
      sessionId,
      runEpoch,
      requestId,
      questions: [{ header: 'Choice', question: 'Which?', options: [{ label: 'A' }] }],
    });

    const closed = await post(s, token, '/api/machine/oar/questions', body(disposed, 1, 'closed'));
    expect(closed.status).toBe(409);
    expect(await closed.json()).toMatchObject({ code: 'session_closed' });

    const future = await post(s, token, '/api/machine/oar/questions', body(live, 3, 'future'));
    expect(future.status).toBe(409);
    expect(await future.json()).toMatchObject({ code: 'future_run_epoch' });
  });

  test('a report from the wrong machine is a typed 404', async () => {
    const s = bootServer();
    const ownerMachine = insertMachine(s, { name: 'admission-owner-machine' });
    const callerMachine = insertMachine(s, { name: 'admission-caller-machine' });
    const callerToken = machineToken(s, callerMachine);
    const sessionId = insertWorker(s, { machineId: ownerMachine });

    const response = await post(
      s,
      callerToken,
      `/api/machine/oar/sessions/${sessionId}/append`,
      appendBody(sessionId, 1),
    );

    expect(response.status).toBe(404);
    expect(await response.json()).toMatchObject({ code: 'session_not_found' });
    expect(oarStreamStoreOf(s.ctx).readAll(sessionId)).toEqual([]);
  });

  test('a retried append that contains a question record runs its side effect once', async () => {
    const s = bootServer();
    const machineId = insertMachine(s, { name: 'admission-question-retry' });
    const token = machineToken(s, machineId);
    const sessionId = insertWorker(s, { machineId });
    const body = {
      sessionId,
      runEpoch: 1,
      records: [
        {
          oarSeq: 0,
          at: 1,
          kind: 'question',
          payload: {
            requestId: 'question-retry-1',
            questions: [{ header: 'Choice', question: 'Which?', options: [{ label: 'A' }] }],
          },
        },
      ],
    };

    const first = await post(s, token, `/api/machine/oar/sessions/${sessionId}/append`, body);
    expect(first.status).toBe(200);
    expect(workerRow(s, sessionId)).toMatchObject({ status: 'waiting_question' });
    expect(s.db.select().from(chiefMessage).all()).toHaveLength(1);
    s.db.update(sessionTable).set({ status: 'active' }).where(eq(sessionTable.id, sessionId)).run();

    const retry = await post(s, token, `/api/machine/oar/sessions/${sessionId}/append`, body);

    expect(retry.status).toBe(200);
    expect(await retry.json()).toMatchObject({ accepted: 0, duplicates: 1 });
    expect(s.db.select().from(chiefMessage).all()).toHaveLength(1);
    expect(workerRow(s, sessionId)).toMatchObject({ status: 'active' });
  });

  test('a retried attachment request with the same requestId returns the first result once', async () => {
    const s = bootServer();
    const machineId = insertMachine(s, { name: 'admission-attachment-retry' });
    const token = machineToken(s, machineId);
    const sessionId = insertWorker(s, { machineId });
    seedLinkedTodo(s, sessionId);
    const body = {
      sessionId,
      runEpoch: 1,
      requestId: 'attachment-retry-1',
      fileName: 'report.html',
      caption: 'report',
      contentBase64: Buffer.from('<html><body>v1</body></html>', 'utf8').toString('base64'),
    };

    const first = await post(s, token, '/api/machine/oar/attachments', body);
    expect(first.status).toBe(200);
    const firstJson = (await first.json()) as { id: string; token: string };
    const retry = await post(s, token, '/api/machine/oar/attachments', body);

    expect(retry.status).toBe(200);
    expect(await retry.json()).toMatchObject({ id: firstJson.id, token: firstJson.token });
    expect(s.db.select().from(attachment).all()).toHaveLength(1);
    expect(s.db.select().from(designVersion).all()).toHaveLength(1);
  });

  test('a stopping session accepts current-epoch appends and its terminal status', async () => {
    const s = bootServer();
    const machineId = insertMachine(s, { name: 'admission-stopping' });
    const token = machineToken(s, machineId);
    const sessionId = insertWorker(s, { machineId, status: 'stopping', runEpoch: 2 });

    const append = await post(
      s,
      token,
      `/api/machine/oar/sessions/${sessionId}/append`,
      appendBody(sessionId, 2),
    );
    expect(append.status).toBe(200);
    const terminal = await post(s, token, `/api/machine/oar/sessions/${sessionId}/status`, {
      sessionId,
      runEpoch: 2,
      status: 'failed',
    });

    expect(terminal.status).toBe(200);
    expect(workerRow(s, sessionId)).toMatchObject({ status: 'disposed' });
  });
});
