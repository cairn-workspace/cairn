import { oarSessionListQuerySchema, oarSessionListResponseSchema } from '@cairn/shared';
import { eq } from 'drizzle-orm';
import { afterEach, describe, expect, test } from 'vitest';
import {
  machine as machineTable,
  session as sessionTable,
  team as teamTable,
} from '../src/db/schema.js';
import { sha256Hex } from '../src/lib/crypto.js';
import { oarStreamStoreOf } from '../src/routes/oar-streams.js';
import { createPairedDevice } from '../src/services/machines/paired-devices.js';
import { bootServer, insertMachine, type TestServer } from './helpers.js';

const OWNER_TOKEN = 'owner-token-oar-session-list';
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

function ownerHeaders() {
  return { authorization: `Bearer ${OWNER_TOKEN}` };
}

function machineHeaders(token: string) {
  return { authorization: `Bearer ${token}`, 'content-type': 'application/json' };
}

async function createWorkerSession(s: TestServer, machineId: string, token: string) {
  const res = await s.app.request('/api/machine/oar/sessions', {
    method: 'POST',
    headers: machineHeaders(token),
    body: JSON.stringify({
      teamId: s.team.id,
      kind: 'worker',
      runtime: 'antigravity',
      runtimeSessionId: `agy-${machineId}`,
    }),
  });
  expect(res.status).toBe(200);
  const body = (await res.json()) as { session: { id: string } };
  return body.session.id;
}

async function listSessions(s: TestServer, query = '') {
  return s.app.request(`/api/oar/sessions${query}`, { headers: ownerHeaders() });
}

async function sessionIds(res: Response): Promise<string[]> {
  const body = oarSessionListResponseSchema.parse(await res.json());
  return body.sessions.map((session) => session.id);
}

describe('GET /api/oar/sessions (owner OAR session list)', () => {
  test('lists only the caller team sessions and validates the response schema', async () => {
    const s = bootServer({ authToken: OWNER_TOKEN });
    disposables.push(() => s.dispose());
    const machineId = insertMachine(s, { name: 'tw-dev' });
    const token = machineToken(s, machineId);
    const own = await createWorkerSession(s, machineId, token);

    s.db
      .insert(teamTable)
      .values({
        id: 'foreign-team',
        name: 'Foreign',
        createdAt: 1,
        plan: 'free',
        avatarStyle: 'notionist',
      })
      .run();
    const foreign = await oarStreamStoreOf(s.ctx).createSession({
      teamId: 'foreign-team',
      kind: 'worker',
      runtime: 'antigravity',
    });

    const res = await listSessions(s);
    expect(res.status).toBe(200);
    const body = oarSessionListResponseSchema.parse(await res.json());
    const ids = body.sessions.map((session) => session.id);
    expect(ids).toContain(own);
    expect(ids).not.toContain(foreign.id);
    expect(body.sessions.every((session) => session.teamId === s.team.id)).toBe(true);
  });

  test('kind and status filters each narrow the result', async () => {
    const s = bootServer({ authToken: OWNER_TOKEN });
    disposables.push(() => s.dispose());
    const machineId = insertMachine(s, { name: 'tw-dev' });
    const token = machineToken(s, machineId);
    const worker = await createWorkerSession(s, machineId, token);
    const coordinator = await oarStreamStoreOf(s.ctx).createSession({
      teamId: s.team.id,
      kind: 'coordinator',
      runtime: 'antigravity',
    });
    await oarStreamStoreOf(s.ctx).updateSessionStatus({ sessionId: worker, status: 'completed' });

    expect(await sessionIds(await listSessions(s, '?kind=coordinator'))).toEqual([coordinator.id]);
    expect(await sessionIds(await listSessions(s, '?status=completed'))).toEqual([worker]);
  });

  test('limit is capped and invalid limit is rejected', async () => {
    const s = bootServer({ authToken: OWNER_TOKEN });
    disposables.push(() => s.dispose());
    const machineId = insertMachine(s, { name: 'tw-dev' });
    const token = machineToken(s, machineId);
    await createWorkerSession(s, machineId, token);

    expect(oarSessionListQuerySchema.parse({ limit: '99999' }).limit).toBe(1000);
    expect((await listSessions(s, '?limit=99999')).status).toBe(200);
    expect((await listSessions(s, '?limit=0')).status).toBe(400);

    await createWorkerSession(s, machineId, token);
    await createWorkerSession(s, machineId, token);
    const limited = await listSessions(s, '?limit=2');
    expect(oarSessionListResponseSchema.parse(await limited.json()).sessions).toHaveLength(2);
  });

  test('sort is stable by updatedAt desc then id desc', async () => {
    const s = bootServer({ authToken: OWNER_TOKEN });
    disposables.push(() => s.dispose());
    const machineId = insertMachine(s, { name: 'tw-dev' });
    const token = machineToken(s, machineId);
    const ids = [
      await createWorkerSession(s, machineId, token),
      await createWorkerSession(s, machineId, token),
      await createWorkerSession(s, machineId, token),
    ];
    for (const id of ids) {
      s.db
        .update(sessionTable)
        .set({ status: 'completed', updatedAt: 42 })
        .where(eq(sessionTable.id, id))
        .run();
    }
    expect(await sessionIds(await listSessions(s))).toEqual([...ids].sort().reverse());
  });

  test('response carries no secret-like fields', async () => {
    const s = bootServer({ authToken: OWNER_TOKEN });
    disposables.push(() => s.dispose());
    const machineId = insertMachine(s, { name: 'tw-dev' });
    const token = machineToken(s, machineId);
    await createWorkerSession(s, machineId, token);
    const res = await listSessions(s);
    const body = oarSessionListResponseSchema.parse(await res.json());
    const serialized = JSON.stringify(body.sessions);
    for (const forbidden of ['"secret"', '"token"', '"password"', '"apiKey"', '"payload"']) {
      expect(serialized).not.toContain(forbidden);
    }
  });

  test('requires authentication and grants paired devices equal team access', async () => {
    const s = bootServer({ authToken: OWNER_TOKEN });
    disposables.push(() => s.dispose());
    const unauthenticated = await s.app.request('/api/oar/sessions');
    expect(unauthenticated.status).toBe(401);
    const { token: deviceToken } = createPairedDevice(s.db, {
      teamId: s.team.id,
      name: 'Phone',
    });
    const asDevice = await s.app.request('/api/oar/sessions', {
      headers: { authorization: `Bearer ${deviceToken}` },
    });
    expect(asDevice.status).toBe(200);
  });
});
