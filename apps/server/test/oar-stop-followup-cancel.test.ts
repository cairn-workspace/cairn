import { eq } from 'drizzle-orm';
import { afterEach, describe, expect, test } from 'vitest';
import { readyMachine } from '../../../packages/shared/test/fixtures/machine.js';
import {
  machine as machineTable,
  oarSessionFollowup,
  project as projectTable,
  session as sessionTable,
} from '../src/db/schema.js';
import { sha256Hex } from '../src/lib/crypto.js';
import { drainQueuedOarFollowupsForMachine } from '../src/services/oar/oar-worker-dispatch.js';
import { oarWorkerDispatchOf } from '../src/services/oar/oar-worker-dispatch-context.js';
import { stopOarWorker } from '../src/services/tasks/build-stop.js';
import { bootServer, type TestServer } from './helpers.js';

const OWNER_TOKEN = 'owner-token-oar-stop-followup-cancel';
const unsubscribers: Array<() => void> = [];
afterEach(() => {
  for (const unsub of unsubscribers.splice(0)) unsub();
});

function ownerHeaders() {
  return { authorization: `Bearer ${OWNER_TOKEN}`, 'content-type': 'application/json' };
}

function machineHeaders(token: string) {
  return { authorization: `Bearer ${token}`, 'content-type': 'application/json' };
}

function registerMachine(s: TestServer, machineId: string): string {
  const token = `machine-token-${machineId}`;
  s.db
    .insert(machineTable)
    .values(
      readyMachine({
        id: machineId,
        teamId: s.team.id,
        name: machineId,
        online: true,
        tokenHash: sha256Hex(token),
        lastSeenAt: Date.now(),
        retiredAt: null,
      }),
    )
    .run();
  return token;
}

function connectMachine(s: TestServer, machineId: string) {
  const events: Array<Record<string, unknown>> = [];
  const unsub = s.machineHub.subscribeMachine(s.team.id, machineId, (ev) => {
    events.push(ev as unknown as Record<string, unknown>);
  });
  unsubscribers.push(unsub);
  return {
    events,
    disconnect: () => {
      unsub();
    },
  };
}

async function createWorkerSession(s: TestServer, machineId: string, token: string) {
  const res = await s.app.request('/api/machine/oar/sessions', {
    method: 'POST',
    headers: machineHeaders(token),
    body: JSON.stringify({
      teamId: s.team.id,
      kind: 'worker',
      runtime: 'pi',
      runtimeSessionId: `native-${machineId}`,
    }),
  });
  expect(res.status).toBe(200);
  const body = (await res.json()) as { session: { id: string } };
  return body.session.id;
}

async function setStatus(
  s: TestServer,
  sessionId: string,
  token: string,
  status: string,
  runEpoch = 1,
) {
  const res = await s.app.request(`/api/machine/oar/sessions/${sessionId}/status`, {
    method: 'POST',
    headers: machineHeaders(token),
    body: JSON.stringify({ sessionId, runEpoch, status }),
  });
  expect(res.status).toBe(200);
}

describe('OAR worker stop cancels pending follow-ups and archived projects reject worker input (#5494)', () => {
  test('POST /api/oar/sessions/:id/stop cancels in-flight relayed follow-up so terminal status does not resurrect the worker', async () => {
    const s = bootServer({ authToken: OWNER_TOKEN });
    const machineId = 'mach-stop-relayed';
    const token = registerMachine(s, machineId);
    const conn = connectMachine(s, machineId);
    const sessionId = await createWorkerSession(s, machineId, token);
    await setStatus(s, sessionId, token, 'active', 1);

    const inputRes = await s.app.request(`/api/oar/sessions/${sessionId}/input`, {
      method: 'POST',
      headers: ownerHeaders(),
      body: JSON.stringify({ text: 'Pre-stop steer', clientMessageId: 'cm-pre-stop-1' }),
    });
    expect(inputRes.status).toBe(200);

    const stopRes = await s.app.request(`/api/oar/sessions/${sessionId}/stop`, {
      method: 'POST',
      headers: ownerHeaders(),
    });
    expect(stopRes.status).toBe(200);

    await drainQueuedOarFollowupsForMachine(oarWorkerDispatchOf(s.ctx), machineId);

    const starts = conn.events.filter((ev) => ev.type === 'oar.worker');
    expect(starts).toHaveLength(0);

    const row = s.db.select().from(sessionTable).where(eq(sessionTable.id, sessionId)).get();
    expect(row?.status).toBe('failed');
    expect(row?.runEpoch).toBe(1);

    const pending = s.db
      .select()
      .from(oarSessionFollowup)
      .where(eq(oarSessionFollowup.sessionId, sessionId))
      .all();
    expect(pending).toHaveLength(0);
  });

  test('POST /api/oar/sessions/:id/stop cancels queued_offline follow-up so runner reconnect does not resurrect the worker', async () => {
    const s = bootServer({ authToken: OWNER_TOKEN });
    const machineId = 'mach-stop-offline';
    const token = registerMachine(s, machineId);
    const sessionId = await createWorkerSession(s, machineId, token);
    await setStatus(s, sessionId, token, 'active', 1);

    const inputRes = await s.app.request(`/api/oar/sessions/${sessionId}/input`, {
      method: 'POST',
      headers: ownerHeaders(),
      body: JSON.stringify({ text: 'Queued while offline', clientMessageId: 'cm-offline-1' }),
    });
    expect(inputRes.status).toBe(200);
    expect(await inputRes.json()).toMatchObject({ ok: true, queued: true });

    const stopRes = await s.app.request(`/api/oar/sessions/${sessionId}/stop`, {
      method: 'POST',
      headers: ownerHeaders(),
    });
    expect(stopRes.status).toBe(200);

    const conn = connectMachine(s, machineId);
    await drainQueuedOarFollowupsForMachine(oarWorkerDispatchOf(s.ctx), machineId);

    const starts = conn.events.filter((ev) => ev.type === 'oar.worker');
    expect(starts).toHaveLength(0);

    const row = s.db.select().from(sessionTable).where(eq(sessionTable.id, sessionId)).get();
    expect(row?.status).toBe('failed');
    expect(row?.runEpoch).toBe(1);
  });

  test('POST /api/conversations/:id/stop cascades to child helpers, clears queuedAt, and cancels pending follow-ups', async () => {
    const s = bootServer({ authToken: OWNER_TOKEN });
    const machineId = 'mach-conv-stop';
    const token = registerMachine(s, machineId);
    const sessionId = await createWorkerSession(s, machineId, token);
    await setStatus(s, sessionId, token, 'active', 1);

    const now = Date.now();
    const helperId = 'oar-helper-cascade-1';
    s.db
      .insert(sessionTable)
      .values({
        id: helperId,
        teamId: s.team.id,
        kind: 'helper',
        runtime: 'pi',
        machineId,
        parentSessionId: sessionId,
        status: 'active',
        runEpoch: 1,
        nextGlobalSeq: 1,
        epochCursors: {},
        queuedAt: now,
        createdAt: now,
        updatedAt: now,
      })
      .run();

    const inputRes = await s.app.request(`/api/oar/sessions/${sessionId}/input`, {
      method: 'POST',
      headers: ownerHeaders(),
      body: JSON.stringify({ text: 'Queued before conv stop', clientMessageId: 'cm-conv-1' }),
    });
    expect(inputRes.status).toBe(200);

    s.db.update(sessionTable).set({ queuedAt: now }).where(eq(sessionTable.id, sessionId)).run();

    const stopRes = await s.app.request(`/api/conversations/${sessionId}/stop`, {
      method: 'POST',
      headers: ownerHeaders(),
    });
    expect(stopRes.status).toBe(200);

    const parent = s.db.select().from(sessionTable).where(eq(sessionTable.id, sessionId)).get();
    const helper = s.db.select().from(sessionTable).where(eq(sessionTable.id, helperId)).get();
    expect(parent?.status).toBe('failed');
    expect(parent?.queuedAt).toBeNull();
    expect(helper?.status).toBe('interrupted');
    expect(helper?.queuedAt).toBeNull();

    const pending = s.db
      .select()
      .from(oarSessionFollowup)
      .where(eq(oarSessionFollowup.sessionId, sessionId))
      .all();
    expect(pending).toHaveLength(0);
  });

  test('stopOarWorker cancels pre-stop follow-ups while post-stop follow-ups still queue and drain', async () => {
    const s = bootServer({ authToken: OWNER_TOKEN });
    const machineId = 'mach-stop-oar-worker';
    const token = registerMachine(s, machineId);
    const conn = connectMachine(s, machineId);
    const sessionId = await createWorkerSession(s, machineId, token);
    await setStatus(s, sessionId, token, 'active', 1);

    const preStopRes = await s.app.request(`/api/oar/sessions/${sessionId}/input`, {
      method: 'POST',
      headers: ownerHeaders(),
      body: JSON.stringify({ text: 'Pre-stop input', clientMessageId: 'cm-pre-stop-worker' }),
    });
    expect(preStopRes.status).toBe(200);

    const row = s.db.select().from(sessionTable).where(eq(sessionTable.id, sessionId)).get();
    expect(row).toBeDefined();
    if (!row) throw new Error('expected session row');
    stopOarWorker(
      { db: s.db, convHub: s.ctx.convHub, machineHub: s.machineHub },
      row,
      'owner_stop',
    );

    const pendingAfterStop = s.db
      .select()
      .from(oarSessionFollowup)
      .where(eq(oarSessionFollowup.sessionId, sessionId))
      .all();
    expect(pendingAfterStop).toHaveLength(0);

    const postStopRes = await s.app.request(`/api/oar/sessions/${sessionId}/input`, {
      method: 'POST',
      headers: ownerHeaders(),
      body: JSON.stringify({ text: 'Post-stop fresh instruction', clientMessageId: 'cm-post-1' }),
    });
    expect(postStopRes.status).toBe(200);
    expect(await postStopRes.json()).toMatchObject({ ok: true, queued: true });

    await setStatus(s, sessionId, token, 'failed', 1);

    const starts = conn.events.filter((ev) => ev.type === 'oar.worker');
    expect(starts).toHaveLength(1);
    expect(starts[0]).toMatchObject({ runEpoch: 2 });
  });

  test('POST /api/oar/sessions/:id/input rejects sessions belonging to an archived project with 409', async () => {
    const s = bootServer({ authToken: OWNER_TOKEN });
    const machineId = 'mach-archived-input';
    const token = registerMachine(s, machineId);
    connectMachine(s, machineId);
    const sessionId = await createWorkerSession(s, machineId, token);

    const now = Date.now();
    const projectId = 'proj-archived-input-1';
    s.db
      .insert(projectTable)
      .values({
        id: projectId,
        teamId: s.team.id,
        name: 'Archived Proj',
        archivedAt: now,
      })
      .run();

    s.db.update(sessionTable).set({ projectId }).where(eq(sessionTable.id, sessionId)).run();
    await setStatus(s, sessionId, token, 'active', 1);

    const res = await s.app.request(`/api/oar/sessions/${sessionId}/input`, {
      method: 'POST',
      headers: ownerHeaders(),
      body: JSON.stringify({ text: 'Should be rejected', clientMessageId: 'cm-archived-1' }),
    });
    expect(res.status).toBe(409);

    const pending = s.db
      .select()
      .from(oarSessionFollowup)
      .where(eq(oarSessionFollowup.sessionId, sessionId))
      .all();
    expect(pending).toHaveLength(0);
  });
});
