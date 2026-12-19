import { newChiefThreadId, oarSessionListResponseSchema } from '@cairn/shared';
import { eq } from 'drizzle-orm';
import { afterEach, describe, expect, test } from 'vitest';
import { chiefThread, machine as machineTable, team as teamTable } from '../src/db/schema.js';
import { sha256Hex } from '../src/lib/crypto.js';
import { newUuidv7 } from '../src/lib/ids.js';
import { oarStreamStoreOf } from '../src/routes/oar-streams.js';
import { createPairedDevice } from '../src/services/machines/paired-devices.js';
import { bootServer, insertMachine, type TestServer } from './helpers.js';

const OWNER_TOKEN = 'owner-token-oar-sessions-list-route';
const disposables: Array<() => void> = [];
afterEach(() => {
  for (const dispose of disposables.splice(0)) dispose();
});

function ownerHeaders() {
  return { authorization: `Bearer ${OWNER_TOKEN}` };
}

function machineHeaders(token: string) {
  return { authorization: `Bearer ${token}`, 'content-type': 'application/json' };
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
  const body = (await response.json()) as { session: { id: string } };
  return body.session.id;
}

async function listSessions(s: TestServer, query = '') {
  return s.app.request(`/api/oar/sessions${query}`, { headers: ownerHeaders() });
}

async function sessionIds(response: Response): Promise<string[]> {
  const body = oarSessionListResponseSchema.parse(await response.json());
  return body.sessions.map((session) => session.id);
}

describe('GET /api/oar/sessions route', () => {
  test('allows a paired device caller under s96 equal team access and rejects unauthenticated callers', async () => {
    const s = bootServer({ authToken: OWNER_TOKEN });
    disposables.push(() => s.dispose());
    const unauthenticated = await s.app.request('/api/oar/sessions');
    expect(unauthenticated.status).toBe(401);
    const { token } = createPairedDevice(s.db, { teamId: s.team.id, name: 'Phone' });

    const response = await s.app.request('/api/oar/sessions', {
      headers: { authorization: `Bearer ${token}` },
    });
    expect(response.status).toBe(200);
  });

  test('isolates sessions by the caller team', async () => {
    const s = bootServer({ authToken: OWNER_TOKEN });
    disposables.push(() => s.dispose());
    const machineId = insertMachine(s, { name: 'tw-dev' });
    const token = machineToken(s, machineId);
    const own = await createWorkerSession(s, token, machineId);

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

    const response = await listSessions(s);
    expect(response.status).toBe(200);
    const ids = await sessionIds(response);
    expect(ids).toContain(own);
    expect(ids).not.toContain(foreign.id);
  });

  test('does not project unbacked chief_thread rows as fake coordinator sessions', async () => {
    const s = bootServer({ authToken: OWNER_TOKEN });
    disposables.push(() => s.dispose());
    const threadId = newChiefThreadId(newUuidv7());
    const now = 1_700_000_000_000;
    s.db
      .insert(chiefThread)
      .values({
        id: threadId,
        chiefId: 'chief-oar-list',
        userId: s.user.id,
        teamId: s.team.id,
        projectId: null,
        title: 'Coordinator thread',
        createdAt: now,
        updatedAt: now + 10,
        sessionRuntime: 'pi',
        sessionId: '',
        sessionOpenedAt: now,
        toolDefHashes: {},
        toolResultHashes: {},
        activeRun: { phase: 'chief' },
      })
      .run();

    const all = oarSessionListResponseSchema.parse(await (await listSessions(s)).json());
    expect(all.sessions.find((session) => session.id === threadId)).toBeUndefined();

    expect(await sessionIds(await listSessions(s, '?kind=coordinator'))).toEqual([]);
    expect(await sessionIds(await listSessions(s, '?kind=worker'))).toEqual([]);
    expect(await sessionIds(await listSessions(s, '?status=active'))).toEqual([]);
  });

  test('filters by kind, status, and limit', async () => {
    const s = bootServer({ authToken: OWNER_TOKEN });
    disposables.push(() => s.dispose());
    const machineId = insertMachine(s, { name: 'tw-dev' });
    const token = machineToken(s, machineId);
    const first = await createWorkerSession(s, token, machineId);
    const second = await createWorkerSession(s, token, machineId);
    const coordinator = await oarStreamStoreOf(s.ctx).createSession({
      teamId: s.team.id,
      kind: 'coordinator',
      runtime: 'antigravity',
    });
    await oarStreamStoreOf(s.ctx).updateSessionStatus({
      sessionId: first,
      status: 'completed',
    });

    expect(await sessionIds(await listSessions(s, '?kind=coordinator'))).toEqual([coordinator.id]);
    expect(await sessionIds(await listSessions(s, '?kind=worker'))).toEqual(
      expect.arrayContaining([first, second]),
    );
    expect(await sessionIds(await listSessions(s, '?status=completed'))).toEqual([first]);
    expect(await sessionIds(await listSessions(s, '?kind=worker&status=completed'))).toEqual([
      first,
    ]);
    expect(await sessionIds(await listSessions(s, '?limit=1'))).toHaveLength(1);
  });
});
