import { machineEnrollResponseSchema, machineRecordSchema } from '@cairn/shared';
import { eq } from 'drizzle-orm';
import type { Hono } from 'hono';
import { afterEach, describe, expect, test } from 'vitest';
import { readyMachine } from '../../../packages/shared/test/fixtures/machine.js';
import { machine as machineTable } from '../src/db/schema.js';
import { listCoordinatorTaskMachines } from '../src/services/coordinator/coordinator-task-list.js';
import { describeDispatchOutcome } from '../src/services/coordinator/coordinator-tool-summary.js';
import {
  MACHINE_STALE_OFFLINE_MS,
  markConnected,
  sweepStaleMachines,
} from '../src/services/machines/machines.js';
import {
  captureCoordinatorWakeSnapshot,
  formatCoordinatorWakeSnapshot,
} from '../src/services/schedules/wake-state-snapshot.js';
import { bootServer, createTestApiKey, req, type TestServer } from './helpers.js';

const servers: TestServer[] = [];
const streams: { abort: () => void }[] = [];
afterEach(() => {
  for (const st of streams.splice(0)) st.abort();
  for (const s of servers.splice(0)) s.dispose();
});

function call(
  app: Hono,
  method: string,
  path: string,
  opts: { cred?: string; body?: unknown } = {},
): Promise<Response> {
  const headers: Record<string, string> = {};
  if (opts.cred) headers.authorization = `Bearer ${opts.cred}`;
  if (opts.body !== undefined) headers['content-type'] = 'application/json';
  return Promise.resolve(
    app.request(path, {
      method,
      headers,
      body: opts.body !== undefined ? JSON.stringify(opts.body) : undefined,
    }),
  );
}

async function enroll(s: TestServer, name: string) {
  const key = createTestApiKey(s, {
    teamId: s.team.id,
    name: `key-${name}`,
    gitAccess: false,
    mcpAccess: false,
    machineAccess: true,
    toolGrants: { read: [], write: [] },
  }).plaintext;
  const res = await call(s.app, 'POST', '/api/machine/enroll', {
    cred: key,
    body: readyMachine({ teamId: s.team.id, name, cliVersion: '0.1.0' }),
  });
  expect(res.status).toBe(200);
  return machineEnrollResponseSchema.parse(await res.json());
}

async function openStream(
  app: Hono,
  token: string,
): Promise<{ connectionId: string; abort: () => void }> {
  const ac = new AbortController();
  streams.push(ac);
  const res = await Promise.resolve(
    app.request('/api/machine/stream', {
      headers: { authorization: `Bearer ${token}` },
      signal: ac.signal,
    }),
  );
  expect(res.status).toBe(200);
  const reader = res.body?.getReader();
  if (!reader) throw new Error('missing stream body');
  const decoder = new TextDecoder();
  let buf = '';
  for (;;) {
    const chunk = await reader.read();
    if (chunk.done) throw new Error('stream closed before hello');
    buf += decoder.decode(chunk.value, { stream: true });
    const match = /data:\s*(\{[^\n]+\})/.exec(buf);
    if (match?.[1]) {
      const ev = JSON.parse(match[1]) as { type?: string; connectionId?: string };
      if (ev.type === 'hello' && typeof ev.connectionId === 'string') {
        return { connectionId: ev.connectionId, abort: () => ac.abort() };
      }
    }
  }
}

async function listMachinesApi(s: TestServer) {
  const res = await req(s.app, 'GET', `/api/teams/${s.team.id}/machines`);
  expect(res.status).toBe(200);
  const body = (await res.json()) as unknown[];
  return body.map((row) => machineRecordSchema.parse(row));
}

describe('machine offlineReason lifecycle and Coordinator propagation (#7555)', () => {
  test('persists closed, asleep, and connection_lost distinctly, clears on reconnect, and isolates siblings', async () => {
    const s = bootServer({ offlineGraceMs: 600 });
    servers.push(s);
    const mClosed = await enroll(s, 'Mac Studio');
    const mAsleep = await enroll(s, 'MacBook Air');
    const mLost = await enroll(s, 'Linux Box');

    const stClosed = await openStream(s.app, mClosed.token);
    const stAsleep = await openStream(s.app, mAsleep.token);
    await openStream(s.app, mLost.token);

    const rClosed = await call(s.app, 'POST', '/api/machine/offline', {
      cred: mClosed.token,
      body: { connectionId: stClosed.connectionId },
    });
    expect(rClosed.status).toBe(200);

    const rAsleep = await call(s.app, 'POST', '/api/machine/offline', {
      cred: mAsleep.token,
      body: { connectionId: stAsleep.connectionId, reason: 'asleep' },
    });
    expect(rAsleep.status).toBe(200);

    const staleAt = Date.now() - MACHINE_STALE_OFFLINE_MS - 5_000;
    s.db
      .update(machineTable)
      .set({ lastSeenAt: staleAt })
      .where(eq(machineTable.id, mLost.machineId))
      .run();
    sweepStaleMachines({ db: s.db, hub: s.svc.hub, machineHub: s.svc.machineHub }, Date.now());

    const listed = await listMachinesApi(s);
    const byId = new Map(listed.map((m) => [m.id, m]));
    expect(byId.get(mClosed.machineId)?.online).toBe(false);
    expect(byId.get(mClosed.machineId)?.offlineReason).toBe('closed');
    expect(byId.get(mAsleep.machineId)?.online).toBe(false);
    expect(byId.get(mAsleep.machineId)?.offlineReason).toBe('asleep');
    expect(byId.get(mLost.machineId)?.online).toBe(false);
    expect(byId.get(mLost.machineId)?.offlineReason).toBe('connection_lost');

    const taskMachines = listCoordinatorTaskMachines(s.db, s.team.id);
    expect(taskMachines.find((m) => m.name === 'Mac Studio')?.offlineReason).toBe('closed');
    expect(taskMachines.find((m) => m.name === 'MacBook Air')?.offlineReason).toBe('asleep');
    expect(taskMachines.find((m) => m.name === 'Linux Box')?.offlineReason).toBe('connection_lost');

    const snapText = formatCoordinatorWakeSnapshot(
      captureCoordinatorWakeSnapshot(s.db, { teamId: s.team.id, projectId: null }),
    );
    expect(snapText).toContain('offline:closed');
    expect(snapText).toContain('offline:asleep');
    expect(snapText).toContain('offline:connection_lost');

    markConnected({ db: s.db, hub: s.svc.hub }, mClosed.machineId);
    const afterReconnect = await listMachinesApi(s);
    const reconnected = afterReconnect.find((m) => m.id === mClosed.machineId);
    expect(reconnected?.online).toBe(true);
    expect(reconnected?.offlineReason).toBeNull();
    expect(afterReconnect.find((m) => m.id === mAsleep.machineId)?.offlineReason).toBe('asleep');
    expect(afterReconnect.find((m) => m.id === mLost.machineId)?.offlineReason).toBe(
      'connection_lost',
    );
  });

  test('describeDispatchOutcome reports exact offline reason without guessing power vs network', () => {
    const closed = describeDispatchOutcome({
      status: 'parked_offline',
      machineName: 'Mac Studio',
      offlineReason: 'closed',
    });
    expect(closed.summary).toContain('closed');

    const asleep = describeDispatchOutcome({
      status: 'parked_offline',
      machineName: 'MacBook Air',
      offlineReason: 'asleep',
    });
    expect(asleep.summary).toContain('asleep');

    const lost = describeDispatchOutcome({
      status: 'parked_offline',
      machineName: 'Linux Box',
      offlineReason: 'connection_lost',
    });
    expect(lost.summary).toContain('lost its connection');
    expect(lost.summary).toContain('asleep');
    expect(lost.summary).toContain('no network');
    expect(lost.summary).toContain('no power');
  });
});
