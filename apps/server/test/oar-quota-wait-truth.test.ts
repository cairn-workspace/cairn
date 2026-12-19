import { eq } from 'drizzle-orm';
import { afterEach, describe, expect, test } from 'vitest';
import {
  chiefMessage,
  machine as machineTable,
  notification,
  session as sessionTable,
  todo as todoTable,
} from '../src/db/schema.js';
import { sha256Hex } from '../src/lib/crypto.js';
import { oarWaitSignalOf } from '../src/services/oar/oar-stream-tail-cache.js';
import { quotaWaitForSession } from '../src/services/providers/quota-wait.js';
import { getTodo } from '../src/services/tasks/todo-read.js';
import { bootServer, insertMachine, postProject, req, type TestServer } from './helpers.js';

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

function machineHeaders(token: string) {
  return { authorization: `Bearer ${token}`, 'content-type': 'application/json' };
}

async function createWorkerSession(s: TestServer, token: string, machineId: string) {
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

async function linkedTodo(s: TestServer, sessionId: string, title: string) {
  const projectId = await postProject(s.app, `s30-${title}`, {
    localPath: '/tmp/cairn-s30-test',
  });
  const response = await req(s.app, 'POST', `/api/projects/${projectId}/todos`, {
    title,
    spec: 'verify quota wait truth',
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

describe('s30 quota wait truth', () => {
  test('OAR quota error with resetsAt stays rate_limited after follow-up status failed, keeps resetsAt as retryAt, and emits no failure notification or wake', async () => {
    const s = bootServer();
    disposables.push(() => s.dispose());
    const machineId = insertMachine(s, { name: 'quota-truth-runner' });
    const token = machineToken(s, machineId);
    const session = await createWorkerSession(s, token, machineId);
    const { todoId } = await linkedTodo(s, session.id, 'quota-resets-at');

    const resetsAt = Date.now() + 60 * 60 * 1000;
    const appendRes = await s.app.request(`/api/machine/oar/sessions/${session.id}/append`, {
      method: 'POST',
      headers: machineHeaders(token),
      body: JSON.stringify({
        sessionId: session.id,
        runEpoch: 1,
        records: [
          {
            oarSeq: 0,
            at: Date.now(),
            kind: 'error',
            payload: {
              event: 'turn_ended',
              outcome: 'failed',
              failure: 'quota',
              reason: 'usage limit reached',
              resetsAt,
            },
          },
        ],
      }),
    });
    expect(appendRes.status).toBe(200);

    const statusRes = await s.app.request(`/api/machine/oar/sessions/${session.id}/status`, {
      method: 'POST',
      headers: machineHeaders(token),
      body: JSON.stringify({
        sessionId: session.id,
        runEpoch: 1,
        status: 'failed',
      }),
    });
    expect(statusRes.status).toBe(200);

    const row = s.db.select().from(sessionTable).where(eq(sessionTable.id, session.id)).get();
    expect(row?.status).toBe('rate_limited');
    expect(row?.closedAt).toBeNull();

    const wait = quotaWaitForSession({ db: s.db }, session.id);
    expect(wait).not.toBeNull();
    expect(wait?.probeAt).toBe(resetsAt);

    const todoRecord = getTodo(s.svc, todoId);
    expect(todoRecord?.phase).toBe('building');
    expect(todoRecord?.waitingOn).toEqual({ on: 'quota', retryAt: resetsAt });

    const notifications = s.db
      .select()
      .from(notification)
      .where(eq(notification.entityId, todoId))
      .all();
    expect(notifications.map((n) => n.type)).toEqual(['quota_wait']);

    const wakes = s.db
      .select()
      .from(chiefMessage)
      .all()
      .filter(
        (m) =>
          typeof m.content === 'string' &&
          (m.content.includes('status=failed') || m.content.includes('failed')),
      );
    expect(wakes).toEqual([]);
  });

  test('worker failing with "failed to generate tests" is not classified as rate_limited', async () => {
    const s = bootServer();
    disposables.push(() => s.dispose());
    const machineId = insertMachine(s, { name: 'generate-word-runner' });
    const token = machineToken(s, machineId);
    const session = await createWorkerSession(s, token, machineId);
    const { todoId } = await linkedTodo(s, session.id, 'generate-tests');

    const record = {
      v: 1 as const,
      sessionId: session.id,
      runEpoch: 1,
      globalSeq: 0,
      oarSeq: 0,
      at: Date.now(),
      kind: 'error' as const,
      payload: {
        event: 'turn_ended',
        outcome: 'failed',
        failure: 'provider',
        reason: 'failed to generate tests',
      },
    };
    expect(oarWaitSignalOf([record])).toBeNull();

    const appendRes = await s.app.request(`/api/machine/oar/sessions/${session.id}/append`, {
      method: 'POST',
      headers: machineHeaders(token),
      body: JSON.stringify({
        sessionId: session.id,
        runEpoch: 1,
        records: [
          {
            oarSeq: 0,
            at: record.at,
            kind: 'error',
            payload: record.payload,
          },
        ],
      }),
    });
    expect(appendRes.status).toBe(200);

    const row = s.db.select().from(sessionTable).where(eq(sessionTable.id, session.id)).get();
    expect(row?.status).not.toBe('rate_limited');
    expect(quotaWaitForSession({ db: s.db }, session.id)).toBeNull();

    const todoRecord = getTodo(s.svc, todoId);
    expect(todoRecord?.waitingOn).toBeUndefined();
  });
});
