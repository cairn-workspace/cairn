import { eq } from 'drizzle-orm';
import { afterEach, describe, expect, test } from 'vitest';
import { machine as machineTable, session } from '../src/db/schema.js';
import { sha256Hex } from '../src/lib/crypto.js';
import { bootServer, insertMachine, type TestServer } from './helpers.js';

const OWNER_TOKEN = 'test-owner-token';
const disposables: Array<() => void> = [];
afterEach(() => {
  for (const dispose of disposables.splice(0)) dispose();
});

function machineToken(s: TestServer, machineId: string): string {
  const token = `machine-token-${machineId}`;
  s.db
    .update(machineTable)
    .set({ tokenHash: sha256Hex(token) })
    .where(eq(machineTable.id, machineId))
    .run();
  return token;
}

function boot() {
  const s = bootServer({ authToken: OWNER_TOKEN });
  disposables.push(() => s.dispose());
  const machineId = insertMachine(s, { name: 'runner' });
  return { s, machineId, token: machineToken(s, machineId) };
}

function post(s: TestServer, token: string, path: string, body: unknown) {
  return s.app.request(path, {
    method: 'POST',
    headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' },
    body: JSON.stringify(body),
  });
}

async function startWorker(s: TestServer, token: string) {
  const res = await post(s, token, '/api/machine/oar/sessions', {
    teamId: s.team.id,
    kind: 'worker',
    runtime: 'claude',
  });
  const id = ((await res.json()) as { session: { id: string } }).session.id;
  setRow(s, id, { status: 'active' });
  return id;
}

function setRow(s: TestServer, id: string, patch: Partial<typeof session.$inferInsert>) {
  s.db.update(session).set(patch).where(eq(session.id, id)).run();
}

const rowOf = (s: TestServer, id: string) =>
  s.db.select().from(session).where(eq(session.id, id)).get();

function register(s: TestServer, token: string, parent: string, extra: object = {}) {
  return post(s, token, `/api/machine/oar/sessions/${parent}/helpers`, {
    parentRunEpoch: 1,
    helperKey: 'helper-key',
    runtime: 'codex',
    runtimeSessionId: 'native-1',
    workspaceMode: 'shared',
    ...extra,
  });
}

async function startHelper(s: TestServer, token: string, parent: string, key = 'helper-key') {
  const res = await register(s, token, parent, { helperKey: key });
  expect(res.status).toBe(200);
  return ((await res.json()) as { session: { id: string } }).session.id;
}

const report = (s: TestServer, token: string, id: string, status: string, runEpoch = 1) =>
  post(s, token, `/api/machine/oar/sessions/${id}/status`, { sessionId: id, status, runEpoch });

const say = (s: TestServer, token: string, id: string, oarSeq: number, text: string) =>
  post(s, token, `/api/machine/oar/sessions/${id}/append`, {
    sessionId: id,
    runEpoch: 1,
    records: [{ oarSeq, at: 1, kind: 'assistant', payload: { text } }],
  });

async function listHelpers(s: TestServer) {
  const res = await s.app.request('/api/oar/sessions?kind=helper', {
    headers: { authorization: `Bearer ${OWNER_TOKEN}` },
  });
  return ((await res.json()) as { sessions: Array<Record<string, unknown>> }).sessions;
}

describe('helper sessions a Runner reports', () => {
  test('a helper is listed under its worker and its records read back once', async () => {
    const { s, token } = boot();
    const parent = await startWorker(s, token);
    const published: unknown[] = [];
    const publish = s.hub.publish.bind(s.hub);
    s.hub.publish = ((team: string, make: () => unknown) => {
      published.push(make());
      return publish(team, make as never);
    }) as typeof s.hub.publish;

    const helper = await startHelper(s, token, parent);
    expect(await startHelper(s, token, parent)).toBe(helper);
    expect(published).toEqual([{ type: 'session.updated' }]);

    s.machineHub.isConnected = () => true;
    expect((await say(s, token, helper, 0, 'one')).status).toBe(200);
    expect((await say(s, token, helper, 0, 'one')).status).toBe(200);
    expect(await listHelpers(s)).toMatchObject([
      {
        id: helper,
        kind: 'helper',
        parentSessionId: parent,
        runtime: 'codex',
        workspaceMode: 'shared',
        status: 'active',
      },
    ]);
    const read = await s.app.request(`/api/oar/sessions/${helper}/records?viewKind=worker`, {
      headers: { authorization: `Bearer ${OWNER_TOKEN}` },
    });
    const { records } = (await read.json()) as { records: Array<{ payload: { text: string } }> };
    expect(records.map((record) => record.payload.text)).toEqual(['one']);
  });

  test('a worker of another Runner, an old run, a stopped worker and a helper cannot start one', async () => {
    const { s, token } = boot();
    const parent = await startWorker(s, token);
    const other = machineToken(s, insertMachine(s, { name: 'other' }));
    expect((await register(s, other, parent)).status).toBe(404);
    expect((await register(s, token, parent, { parentRunEpoch: 2 })).status).toBe(409);
    const helper = await startHelper(s, token, parent);
    expect((await register(s, token, helper)).status).toBe(409);
    setRow(s, parent, { status: 'failed' });
    expect((await register(s, token, parent, { helperKey: 'late' })).status).toBe(409);
    const plain = await post(s, token, '/api/machine/oar/sessions', {
      teamId: s.team.id,
      kind: 'helper',
      runtime: 'codex',
    });
    expect(plain.status).toBe(400);
  });

  test('reported states are kept, and an ended helper takes nothing more', async () => {
    const { s, token } = boot();
    const parent = await startWorker(s, token);
    for (const end of ['completed', 'failed', 'interrupted']) {
      const helper = await startHelper(s, token, parent, end);
      await say(s, token, helper, 0, 'working');
      for (const status of ['warm_idle', 'active', end]) {
        expect((await report(s, token, helper, status)).status).toBe(200);
        expect(rowOf(s, helper)?.status).toBe(status);
      }
      expect(rowOf(s, helper)?.closedAt).not.toBeNull();
      expect((await report(s, token, helper, 'active')).status).toBe(409);
      expect((await say(s, token, helper, 1, 'late')).status).toBe(409);
    }
  });

  test('a worker that fails or is stopped takes its helpers with it', async () => {
    const { s, token } = boot();
    for (const [how, stop] of [
      ['failed', (id: string) => report(s, token, id, 'failed')],
      [
        'stopped',
        (id: string) =>
          s.app.request(`/api/oar/sessions/${id}/stop`, {
            method: 'POST',
            headers: { authorization: `Bearer ${OWNER_TOKEN}` },
          }),
      ],
    ] as const) {
      const parent = await startWorker(s, token);
      const busy = await startHelper(s, token, parent, `${how}-busy`);
      const done = await startHelper(s, token, parent, `${how}-done`);
      await say(s, token, busy, 0, 'working');
      await report(s, token, done, 'warm_idle');
      expect((await stop(parent)).status).toBe(200);
      expect([rowOf(s, busy)?.status, rowOf(s, done)?.status]).toEqual([
        'interrupted',
        'completed',
      ]);
    }
  });

  test('a Runner that goes away parks a busy helper, and its next record brings it back', async () => {
    const { s, token } = boot();
    let online = true;
    s.machineHub.isConnected = () => online;
    const parent = await startWorker(s, token);
    const helper = await startHelper(s, token, parent);
    await say(s, token, helper, 0, 'working');
    expect(await listHelpers(s)).toMatchObject([{ status: 'active' }]);
    online = false;
    expect(await listHelpers(s)).toMatchObject([{ status: 'parked_offline' }]);
    online = true;
    await say(s, token, helper, 1, 'back');
    expect(await listHelpers(s)).toMatchObject([{ status: 'active' }]);
  });

  test('a worker that starts over leaves the helpers of its old run ended', async () => {
    const { s, token } = boot();
    s.machineHub.isConnected = () => true;
    const parent = await startWorker(s, token);
    const helper = await startHelper(s, token, parent);
    await say(s, token, helper, 0, 'working');
    setRow(s, parent, { runEpoch: 2 });
    expect(await listHelpers(s)).toMatchObject([{ id: helper, status: 'interrupted' }]);
  });

  test('stopping a helper or a parent worker with helpers publishes session.updated', async () => {
    const { s, token } = boot();
    const published: unknown[] = [];
    const publish = s.hub.publish.bind(s.hub);
    s.hub.publish = ((team: string, make: () => unknown) => {
      published.push(make());
      return publish(team, make as never);
    }) as typeof s.hub.publish;

    const workerA = await startWorker(s, token);
    const helperA = await startHelper(s, token, workerA, 'stop-via-oar');
    await say(s, token, helperA, 0, 'working');
    published.length = 0;
    const resA = await s.app.request(`/api/oar/sessions/${workerA}/stop`, {
      method: 'POST',
      headers: { authorization: `Bearer ${OWNER_TOKEN}` },
    });
    expect(resA.status).toBe(200);
    expect(rowOf(s, helperA)?.status).toBe('interrupted');
    expect(published).toContainEqual({ type: 'session.updated' });

    const workerB = await startWorker(s, token);
    const helperB = await startHelper(s, token, workerB, 'stop-via-conversations');
    await say(s, token, helperB, 0, 'working');
    published.length = 0;
    const resB = await s.app.request(`/api/conversations/${workerB}/stop`, {
      method: 'POST',
      headers: { authorization: `Bearer ${OWNER_TOKEN}` },
    });
    expect(resB.status).toBe(200);
    expect(rowOf(s, helperB)?.status).toBe('interrupted');
    expect(published).toContainEqual({ type: 'session.updated' });

    const workerC = await startWorker(s, token);
    const helperC = await startHelper(s, token, workerC, 'stop-direct');
    await say(s, token, helperC, 0, 'working');
    published.length = 0;
    const resC = await s.app.request(`/api/oar/sessions/${helperC}/stop`, {
      method: 'POST',
      headers: { authorization: `Bearer ${OWNER_TOKEN}` },
    });
    expect(resC.status).toBe(200);
    expect(rowOf(s, helperC)?.status).toBe('interrupted');
    expect(published).toContainEqual({ type: 'session.updated' });
  });
});
