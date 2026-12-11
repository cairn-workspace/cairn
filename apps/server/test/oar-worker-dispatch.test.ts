import { join } from 'node:path';
import { machineOarSessionStatusBodySchema, machineStreamEventSchema } from '@cairn/shared';
import { eq } from 'drizzle-orm';
import { afterEach, describe, expect, test } from 'vitest';
import {
  machine as machineTable,
  session as sessionTable,
  team as teamTable,
} from '../src/db/schema.js';
import { sha256Hex } from '../src/lib/crypto.js';
import { OarStreamStore } from '../src/services/oar-stream-store.js';
import { createPairedDevice } from '../src/services/paired-devices.js';
import { bootServer, insertMachine, type TestServer } from './helpers.js';

const OWNER_TOKEN = 'owner-token-oar-worker-dispatch';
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

function ownerDispatch(s: TestServer, machineId: string, overrides: Record<string, unknown> = {}) {
  return s.app.request('/api/oar/worker-sessions', {
    method: 'POST',
    headers: {
      authorization: `Bearer ${OWNER_TOKEN}`,
      'content-type': 'application/json',
    },
    body: JSON.stringify({
      machineId,
      prompt: 'Inspect the repository',
      cwd: '/tmp/project',
      clientMessageId: 'client-1',
      ...overrides,
    }),
  });
}

async function dispatchToConnectedMachine(s: TestServer, machineId: string) {
  const response = await ownerDispatch(s, machineId);
  expect(response.status).toBe(200);
  return (await response.json()) as {
    session: { id: string; machineId: string | null; status: string; runEpoch: number };
  };
}

describe('OAR worker dispatch', () => {
  test('machine wire schemas accept an antigravity worker dispatch event and status update', () => {
    expect(
      machineStreamEventSchema.safeParse({
        type: 'oar.worker',
        sessionId: 'session-1',
        runtime: 'antigravity',
        prompt: 'Inspect the repository',
        cwd: '/tmp/project',
        runEpoch: 1,
        clientMessageId: 'client-1',
      }).success,
    ).toBe(true);
    expect(
      machineOarSessionStatusBodySchema.safeParse({
        sessionId: 'session-1',
        status: 'active',
        runtimeSessionId: 'agy-native-1',
      }).success,
    ).toBe(true);

    expect(
      machineStreamEventSchema.safeParse({
        type: 'oar.worker.input',
        sessionId: 'session-1',
        runEpoch: 1,
        text: 'Please also check the tests',
        clientMessageId: 'client-2',
      }).success,
    ).toBe(true);
  });

  test('owner dispatch creates a server-owned worker session and pushes it to the connected machine', async () => {
    const s = bootServer({ authToken: OWNER_TOKEN });
    disposables.push(() => s.dispose());
    const machineId = insertMachine(s, { name: 'runner-one' });
    machineToken(s, machineId);
    const events: unknown[] = [];
    const release = s.machineHub.subscribeMachine(s.team.id, machineId, (event) => {
      events.push(event);
    });
    try {
      const body = await dispatchToConnectedMachine(s, machineId);
      expect(body.session).toMatchObject({
        machineId,
        status: 'opening',
        runEpoch: 1,
      });
      const readback = await s.app.request(`/api/oar/sessions/${body.session.id}`, {
        headers: { authorization: `Bearer ${OWNER_TOKEN}` },
      });
      expect(readback.status).toBe(200);
      expect(
        ((await readback.json()) as { session: { id: string; status: string } }).session,
      ).toMatchObject({ id: body.session.id, status: 'opening' });
      expect(events).toEqual([
        {
          type: 'oar.worker',
          sessionId: body.session.id,
          runtime: 'antigravity',
          prompt: 'Inspect the repository',
          cwd: '/tmp/project',
          runEpoch: 1,
          clientMessageId: 'client-1',
          secretNames: [],
        },
      ]);
      const row = s.db
        .select()
        .from(sessionTable)
        .where(eq(sessionTable.id, body.session.id))
        .all()[0];
      expect(row).toMatchObject({
        teamId: s.team.id,
        kind: 'worker',
        runtime: 'antigravity',
        machineId,
        status: 'opening',
      });
    } finally {
      release();
    }
  });

  test('retrying an in-progress dispatch with the same clientMessageId returns the original session without resending it', async () => {
    const s = bootServer({ authToken: OWNER_TOKEN });
    disposables.push(() => s.dispose());
    const machineId = insertMachine(s, { name: 'runner-one' });
    machineToken(s, machineId);
    const events: unknown[] = [];
    const release = s.machineHub.subscribeMachine(s.team.id, machineId, (event) => {
      events.push(event);
    });
    try {
      const first = await ownerDispatch(s, machineId);
      expect(first.status).toBe(200);
      const firstBody = (await first.json()) as {
        workerSessionId: string;
        status: string;
        session: { id: string; status: string };
      };
      const retry = await ownerDispatch(s, machineId);
      expect(retry.status).toBe(200);
      const retryBody = (await retry.json()) as {
        workerSessionId: string;
        status: string;
        session: { id: string; status: string };
      };
      expect(retryBody.workerSessionId).toBe(firstBody.workerSessionId);
      expect(retryBody.session).toMatchObject({
        id: firstBody.session.id,
        status: 'opening',
      });
      expect(retryBody.status).toBe('opening');
      expect(events).toHaveLength(1);
      expect(
        s.db.select().from(sessionTable).where(eq(sessionTable.machineId, machineId)).all(),
      ).toHaveLength(1);
    } finally {
      release();
    }
  });

  test('concurrent retries with the same clientMessageId share one session and one machine event', async () => {
    const s = bootServer({ authToken: OWNER_TOKEN });
    disposables.push(() => s.dispose());
    const machineId = insertMachine(s, { name: 'runner-one' });
    machineToken(s, machineId);
    const events: unknown[] = [];
    const release = s.machineHub.subscribeMachine(s.team.id, machineId, (event) => {
      events.push(event);
    });
    try {
      const [first, retry] = await Promise.all([
        ownerDispatch(s, machineId),
        ownerDispatch(s, machineId),
      ]);
      expect(first.status).toBe(200);
      expect(retry.status).toBe(200);
      const firstBody = (await first.json()) as { workerSessionId: string };
      const retryBody = (await retry.json()) as { workerSessionId: string };
      expect(retryBody.workerSessionId).toBe(firstBody.workerSessionId);
      expect(events).toHaveLength(1);
      expect(
        s.db.select().from(sessionTable).where(eq(sessionTable.machineId, machineId)).all(),
      ).toHaveLength(1);
    } finally {
      release();
    }
  });

  test('a missing clientMessageId keeps create-new behavior on every dispatch', async () => {
    const s = bootServer({ authToken: OWNER_TOKEN });
    disposables.push(() => s.dispose());
    const machineId = insertMachine(s, { name: 'runner-one' });
    machineToken(s, machineId);
    const events: unknown[] = [];
    const release = s.machineHub.subscribeMachine(s.team.id, machineId, (event) => {
      events.push(event);
    });
    try {
      const first = await ownerDispatch(s, machineId, { clientMessageId: undefined });
      const second = await ownerDispatch(s, machineId, { clientMessageId: undefined });
      expect(first.status).toBe(200);
      expect(second.status).toBe(200);
      const firstBody = (await first.json()) as { requestId: string; workerSessionId: string };
      const secondBody = (await second.json()) as { requestId: string; workerSessionId: string };
      expect(firstBody.workerSessionId).not.toBe(secondBody.workerSessionId);
      expect(firstBody.requestId).toBe(firstBody.workerSessionId);
      expect(secondBody.requestId).toBe(secondBody.workerSessionId);
      expect(events).toHaveLength(2);
      expect(
        s.db.select().from(sessionTable).where(eq(sessionTable.machineId, machineId)).all(),
      ).toHaveLength(2);
    } finally {
      release();
    }
  });

  test('a different clientMessageId creates a new worker session and dispatch event', async () => {
    const s = bootServer({ authToken: OWNER_TOKEN });
    disposables.push(() => s.dispose());
    const machineId = insertMachine(s, { name: 'runner-one' });
    machineToken(s, machineId);
    const events: unknown[] = [];
    const release = s.machineHub.subscribeMachine(s.team.id, machineId, (event) => {
      events.push(event);
    });
    try {
      const first = await ownerDispatch(s, machineId);
      const second = await ownerDispatch(s, machineId, { clientMessageId: 'client-2' });
      expect(first.status).toBe(200);
      expect(second.status).toBe(200);
      const firstBody = (await first.json()) as { workerSessionId: string };
      const secondBody = (await second.json()) as { workerSessionId: string };
      expect(secondBody.workerSessionId).not.toBe(firstBody.workerSessionId);
      expect(events).toHaveLength(2);
      expect(
        s.db.select().from(sessionTable).where(eq(sessionTable.machineId, machineId)).all(),
      ).toHaveLength(2);
    } finally {
      release();
    }
  });

  test.each(['completed', 'failed'] as const)(
    'retrying a terminal %s dispatch returns the original record with its terminal status and sends nothing again',
    async (terminalStatus) => {
      const s = bootServer({ authToken: OWNER_TOKEN });
      disposables.push(() => s.dispose());
      const machineId = insertMachine(s, { name: 'runner-one' });
      const token = machineToken(s, machineId);
      const events: unknown[] = [];
      const release = s.machineHub.subscribeMachine(s.team.id, machineId, (event) => {
        events.push(event);
      });
      try {
        const first = await ownerDispatch(s, machineId);
        expect(first.status).toBe(200);
        const firstBody = (await first.json()) as { workerSessionId: string };
        const terminal = await s.app.request(
          `/api/machine/oar/sessions/${firstBody.workerSessionId}/status`,
          {
            method: 'POST',
            headers: machineHeaders(token),
            body: JSON.stringify({
              sessionId: firstBody.workerSessionId,
              status: terminalStatus,
            }),
          },
        );
        expect(terminal.status).toBe(200);

        const retry = await ownerDispatch(s, machineId);
        expect(retry.status).toBe(200);
        const retryBody = (await retry.json()) as {
          workerSessionId: string;
          status: string;
          session: { id: string; status: string; closedAt: number | null };
        };
        expect(retryBody.workerSessionId).toBe(firstBody.workerSessionId);
        expect(retryBody.status).toBe(terminalStatus);
        expect(retryBody.session).toMatchObject({
          id: firstBody.workerSessionId,
          status: terminalStatus,
          closedAt: expect.any(Number),
        });
        expect(events).toHaveLength(1);
        expect(
          s.db.select().from(sessionTable).where(eq(sessionTable.machineId, machineId)).all(),
        ).toHaveLength(1);
      } finally {
        release();
      }
    },
  );

  test('owner input relays to the owning connected runner without creating a new session', async () => {
    const s = bootServer({ authToken: OWNER_TOKEN });
    disposables.push(() => s.dispose());
    const machineId = insertMachine(s, { name: 'runner-one' });
    machineToken(s, machineId);
    const events: unknown[] = [];
    const release = s.machineHub.subscribeMachine(s.team.id, machineId, (event) => {
      events.push(event);
    });
    try {
      const dispatched = await dispatchToConnectedMachine(s, machineId);
      const response = await s.app.request(`/api/oar/sessions/${dispatched.session.id}/input`, {
        method: 'POST',
        headers: {
          authorization: `Bearer ${OWNER_TOKEN}`,
          'content-type': 'application/json',
        },
        body: JSON.stringify({ text: 'Continue with the tests', clientMessageId: 'client-2' }),
      });
      expect(response.status).toBe(200);
      expect(await response.json()).toEqual({ ok: true });
      expect(events[1]).toEqual({
        type: 'oar.worker.input',
        sessionId: dispatched.session.id,
        runEpoch: 1,
        text: 'Continue with the tests',
        clientMessageId: 'client-2',
      });
      expect(
        s.db.select().from(sessionTable).where(eq(sessionTable.machineId, machineId)).all(),
      ).toHaveLength(1);
    } finally {
      release();
    }
  });

  test('owning machine reports its runtime session id and terminal session status', async () => {
    const s = bootServer({ authToken: OWNER_TOKEN });
    disposables.push(() => s.dispose());
    const machineId = insertMachine(s, { name: 'runner-one' });
    const token = machineToken(s, machineId);
    const release = s.machineHub.subscribeMachine(s.team.id, machineId, () => {});
    try {
      const dispatched = await dispatchToConnectedMachine(s, machineId);
      const active = await s.app.request(
        `/api/machine/oar/sessions/${dispatched.session.id}/status`,
        {
          method: 'POST',
          headers: machineHeaders(token),
          body: JSON.stringify({
            sessionId: dispatched.session.id,
            status: 'active',
            runtimeSessionId: 'agy-native-1',
          }),
        },
      );
      expect(active.status).toBe(200);
      const activeBody = (await active.json()) as {
        session: { status: string; runtimeSessionId: string | null };
      };
      expect(activeBody.session).toMatchObject({
        status: 'active',
        runtimeSessionId: 'agy-native-1',
      });

      const completed = await s.app.request(
        `/api/machine/oar/sessions/${dispatched.session.id}/status`,
        {
          method: 'POST',
          headers: machineHeaders(token),
          body: JSON.stringify({ sessionId: dispatched.session.id, status: 'completed' }),
        },
      );
      expect(completed.status).toBe(200);
      const row = s.db
        .select()
        .from(sessionTable)
        .where(eq(sessionTable.id, dispatched.session.id))
        .all()[0];
      expect(row).toMatchObject({
        status: 'completed',
        runtimeSessionId: 'agy-native-1',
      });
      expect(row?.closedAt).toEqual(expect.any(Number));
    } finally {
      release();
    }
  });

  test('another machine cannot update the dispatched session status', async () => {
    const s = bootServer({ authToken: OWNER_TOKEN });
    disposables.push(() => s.dispose());
    const machineId = insertMachine(s, { name: 'runner-one' });
    const foreignId = insertMachine(s, { name: 'runner-two' });
    machineToken(s, machineId);
    const foreignToken = machineToken(s, foreignId);
    const release = s.machineHub.subscribeMachine(s.team.id, machineId, () => {});
    try {
      const dispatched = await dispatchToConnectedMachine(s, machineId);
      const response = await s.app.request(
        `/api/machine/oar/sessions/${dispatched.session.id}/status`,
        {
          method: 'POST',
          headers: machineHeaders(foreignToken),
          body: JSON.stringify({ sessionId: dispatched.session.id, status: 'failed' }),
        },
      );
      expect(response.status).toBe(404);
    } finally {
      release();
    }
  });

  test('owner dispatch refuses an offline machine without creating a session', async () => {
    const s = bootServer({ authToken: OWNER_TOKEN });
    disposables.push(() => s.dispose());
    const machineId = insertMachine(s, { name: 'runner-one' });
    machineToken(s, machineId);
    const response = await ownerDispatch(s, machineId);
    expect(response.status).toBe(409);
    expect(
      s.db.select().from(sessionTable).where(eq(sessionTable.machineId, machineId)).all(),
    ).toEqual([]);
  });

  test('owner dispatch without machineId chooses the online team runner and returns stable ids and status', async () => {
    const s = bootServer({ authToken: OWNER_TOKEN });
    disposables.push(() => s.dispose());
    const offlineId = insertMachine(s, { name: 'runner-offline' });
    const onlineId = insertMachine(s, { name: 'runner-online' });
    machineToken(s, offlineId);
    machineToken(s, onlineId);
    const events: unknown[] = [];
    const release = s.machineHub.subscribeMachine(s.team.id, onlineId, (event) => {
      events.push(event);
    });
    try {
      const response = await s.app.request('/api/oar/worker-sessions', {
        method: 'POST',
        headers: {
          authorization: `Bearer ${OWNER_TOKEN}`,
          'content-type': 'application/json',
        },
        body: JSON.stringify({
          prompt: 'Inspect the repository',
          cwd: '/tmp/project',
          clientMessageId: 'request-auto-1',
        }),
      });
      expect(response.status).toBe(200);
      const body = (await response.json()) as {
        requestId: string;
        workerSessionId: string;
        machineId: string;
        status: string;
        session: { id: string; machineId: string | null; status: string };
      };
      expect(body).toMatchObject({
        requestId: 'request-auto-1',
        machineId: onlineId,
        status: 'opening',
      });
      expect(body.workerSessionId).toEqual(expect.any(String));
      expect(body.session).toMatchObject({
        id: body.workerSessionId,
        machineId: onlineId,
        status: 'opening',
      });
      const rows = s.db.select().from(sessionTable).where(eq(sessionTable.teamId, s.team.id)).all();
      expect(rows).toHaveLength(1);
      expect(rows[0]).toMatchObject({ id: body.workerSessionId, machineId: onlineId });
      expect(events).toEqual([
        {
          type: 'oar.worker',
          sessionId: body.workerSessionId,
          runtime: 'antigravity',
          prompt: 'Inspect the repository',
          cwd: '/tmp/project',
          runEpoch: 1,
          clientMessageId: 'request-auto-1',
          secretNames: [],
        },
      ]);
    } finally {
      release();
    }
  });

  test('owner dispatch without an online team runner creates no partial session', async () => {
    const s = bootServer({ authToken: OWNER_TOKEN });
    disposables.push(() => s.dispose());
    const offlineId = insertMachine(s, { name: 'runner-offline' });
    machineToken(s, offlineId);
    const response = await s.app.request('/api/oar/worker-sessions', {
      method: 'POST',
      headers: {
        authorization: `Bearer ${OWNER_TOKEN}`,
        'content-type': 'application/json',
      },
      body: JSON.stringify({ prompt: 'Inspect the repository', cwd: '/tmp/project' }),
    });
    expect(response.status).toBe(409);
    expect(
      s.db.select().from(sessionTable).where(eq(sessionTable.teamId, s.team.id)).all(),
    ).toEqual([]);
  });

  test('automatic runner choice cannot select a foreign team machine', async () => {
    const s = bootServer({ authToken: OWNER_TOKEN });
    disposables.push(() => s.dispose());
    s.db.insert(teamTable).values({ id: 'foreign-team-oar', name: 'Foreign', createdAt: 1 }).run();
    const foreignId = insertMachine(s, { name: 'runner-foreign' });
    s.db
      .update(machineTable)
      .set({ teamId: 'foreign-team-oar' })
      .where(eq(machineTable.id, foreignId))
      .run();
    const events: unknown[] = [];
    const release = s.machineHub.subscribeMachine('foreign-team-oar', foreignId, (event) => {
      events.push(event);
    });
    try {
      const automatic = await s.app.request('/api/oar/worker-sessions', {
        method: 'POST',
        headers: {
          authorization: `Bearer ${OWNER_TOKEN}`,
          'content-type': 'application/json',
        },
        body: JSON.stringify({ prompt: 'Inspect the repository', cwd: '/tmp/project' }),
      });
      expect(automatic.status).toBe(409);

      const explicit = await ownerDispatch(s, foreignId);
      expect(explicit.status).toBe(404);
      expect(
        s.db.select().from(sessionTable).where(eq(sessionTable.teamId, s.team.id)).all(),
      ).toEqual([]);
      expect(events).toEqual([]);
    } finally {
      release();
    }
  });

  test('a dispatched worker session is failed when its runner disconnects before ack', async () => {
    const s = bootServer({ authToken: OWNER_TOKEN });
    disposables.push(() => s.dispose());
    const machineId = insertMachine(s, { name: 'runner-one' });
    machineToken(s, machineId);
    const release = s.machineHub.subscribeMachine(s.team.id, machineId, () => {});
    const dispatched = await dispatchToConnectedMachine(s, machineId);
    expect(dispatched.session.status).toBe('opening');

    release();

    const row = s.db
      .select()
      .from(sessionTable)
      .where(eq(sessionTable.id, dispatched.session.id))
      .all()[0];
    expect(row).toMatchObject({
      id: dispatched.session.id,
      machineId,
      status: 'failed',
    });
    expect(row?.closedAt).toEqual(expect.any(Number));
  });

  test('an opening worker session past the opening timeout fails on the next owner read', async () => {
    const s = bootServer({ authToken: OWNER_TOKEN });
    disposables.push(() => s.dispose());
    const machineId = insertMachine(s, { name: 'runner-one' });
    machineToken(s, machineId);
    const release = s.machineHub.subscribeMachine(s.team.id, machineId, () => {});
    try {
      const dispatched = await dispatchToConnectedMachine(s, machineId);
      expect(dispatched.session.status).toBe('opening');
      s.db
        .update(sessionTable)
        .set({ updatedAt: Date.now() - 10 * 60_000 })
        .where(eq(sessionTable.id, dispatched.session.id))
        .run();

      const read = await s.app.request(`/api/oar/sessions/${dispatched.session.id}`, {
        headers: { authorization: `Bearer ${OWNER_TOKEN}` },
      });
      expect(read.status).toBe(200);
      const body = (await read.json()) as {
        session: { id: string; status: string; closedAt: number | null };
      };
      expect(body.session).toMatchObject({
        id: dispatched.session.id,
        status: 'failed',
        closedAt: expect.any(Number),
      });

      const list = await s.app.request('/api/oar/sessions?status=failed', {
        headers: { authorization: `Bearer ${OWNER_TOKEN}` },
      });
      expect(list.status).toBe(200);
      const listed = (await list.json()) as { sessions: Array<{ id: string; status: string }> };
      expect(listed.sessions).toContainEqual(
        expect.objectContaining({ id: dispatched.session.id, status: 'failed' }),
      );
    } finally {
      release();
    }
  });

  test('retrying a timed-out dispatch returns the failed session honestly without resending', async () => {
    const s = bootServer({ authToken: OWNER_TOKEN });
    disposables.push(() => s.dispose());
    const machineId = insertMachine(s, { name: 'runner-one' });
    machineToken(s, machineId);
    const events: unknown[] = [];
    const release = s.machineHub.subscribeMachine(s.team.id, machineId, (event) => {
      events.push(event);
    });
    try {
      const first = await ownerDispatch(s, machineId);
      expect(first.status).toBe(200);
      const firstBody = (await first.json()) as { workerSessionId: string };
      s.db
        .update(sessionTable)
        .set({ updatedAt: Date.now() - 10 * 60_000 })
        .where(eq(sessionTable.id, firstBody.workerSessionId))
        .run();

      const retry = await ownerDispatch(s, machineId);
      expect(retry.status).toBe(200);
      const retryBody = (await retry.json()) as {
        workerSessionId: string;
        status: string;
        session: { id: string; status: string; closedAt: number | null };
      };
      expect(retryBody.workerSessionId).toBe(firstBody.workerSessionId);
      expect(retryBody.status).toBe('failed');
      expect(retryBody.session).toMatchObject({
        id: firstBody.workerSessionId,
        status: 'failed',
        closedAt: expect.any(Number),
      });
      expect(events).toHaveLength(1);
      expect(
        s.db.select().from(sessionTable).where(eq(sessionTable.machineId, machineId)).all(),
      ).toHaveLength(1);
    } finally {
      release();
    }
  });

  test('disconnect does not fail a worker session that already became active', async () => {
    const s = bootServer({ authToken: OWNER_TOKEN });
    disposables.push(() => s.dispose());
    const machineId = insertMachine(s, { name: 'runner-one' });
    const token = machineToken(s, machineId);
    const release = s.machineHub.subscribeMachine(s.team.id, machineId, () => {});
    const dispatched = await dispatchToConnectedMachine(s, machineId);
    const active = await s.app.request(
      `/api/machine/oar/sessions/${dispatched.session.id}/status`,
      {
        method: 'POST',
        headers: machineHeaders(token),
        body: JSON.stringify({ sessionId: dispatched.session.id, status: 'active' }),
      },
    );
    expect(active.status).toBe(200);

    release();

    const row = s.db
      .select()
      .from(sessionTable)
      .where(eq(sessionTable.id, dispatched.session.id))
      .all()[0];
    expect(row).toMatchObject({ status: 'active' });
    expect(row?.closedAt).toBeNull();
  });

  test('disconnect reconciles an opening worker session before any owner route lazily initializes the store', async () => {
    const s = bootServer({ authToken: OWNER_TOKEN });
    disposables.push(() => s.dispose());
    const machineId = insertMachine(s, { name: 'runner-one' });
    const release = s.machineHub.subscribeMachine(s.team.id, machineId, () => {});
    const store = new OarStreamStore({
      db: s.db,
      streamsDir: join(s.homeDir, 'streams'),
    });
    const created = await store.createSession({
      teamId: s.team.id,
      kind: 'worker',
      runtime: 'antigravity',
      machineId,
    });
    expect(s.ctx.oarStreamStore).toBeUndefined();

    release();

    const row = s.db.select().from(sessionTable).where(eq(sessionTable.id, created.id)).all()[0];
    expect(row).toMatchObject({ id: created.id, machineId, status: 'failed' });
    expect(row?.closedAt).toEqual(expect.any(Number));
  });

  test('requires an owner caller on dispatch, input, session read, and records routes', async () => {
    const s = bootServer({ authToken: OWNER_TOKEN });
    disposables.push(() => s.dispose());
    const machineId = insertMachine(s, { name: 'runner-one' });
    machineToken(s, machineId);
    const release = s.machineHub.subscribeMachine(s.team.id, machineId, () => {});
    try {
      const dispatched = await dispatchToConnectedMachine(s, machineId);
      const { token: deviceToken } = createPairedDevice(s.db, {
        teamId: s.team.id,
        name: 'Phone',
      });
      const deviceHeaders = {
        authorization: `Bearer ${deviceToken}`,
        'content-type': 'application/json',
      };
      const deviceStatuses = {
        dispatch: (
          await s.app.request('/api/oar/worker-sessions', {
            method: 'POST',
            headers: deviceHeaders,
            body: JSON.stringify({
              machineId,
              prompt: 'Inspect the repository',
              cwd: '/tmp/project',
              clientMessageId: 'device-1',
            }),
          })
        ).status,
        input: (
          await s.app.request(`/api/oar/sessions/${dispatched.session.id}/input`, {
            method: 'POST',
            headers: deviceHeaders,
            body: JSON.stringify({ text: 'Continue', clientMessageId: 'device-2' }),
          })
        ).status,
        read: (
          await s.app.request(`/api/oar/sessions/${dispatched.session.id}`, {
            headers: deviceHeaders,
          })
        ).status,
        records: (
          await s.app.request(
            `/api/oar/sessions/${dispatched.session.id}/records?viewKind=worker&afterSeq=0&limit=10`,
            { headers: deviceHeaders },
          )
        ).status,
      };
      expect(deviceStatuses).toEqual({ dispatch: 403, input: 403, read: 403, records: 403 });
      expect(
        s.db.select().from(sessionTable).where(eq(sessionTable.machineId, machineId)).all(),
      ).toHaveLength(1);

      const ownerHeaders = {
        authorization: `Bearer ${OWNER_TOKEN}`,
        'content-type': 'application/json',
      };
      expect(
        (
          await s.app.request(`/api/oar/sessions/${dispatched.session.id}`, {
            headers: ownerHeaders,
          })
        ).status,
      ).toBe(200);
      expect(
        (
          await s.app.request(
            `/api/oar/sessions/${dispatched.session.id}/records?viewKind=worker&afterSeq=0&limit=10`,
            { headers: ownerHeaders },
          )
        ).status,
      ).toBe(200);
      expect(
        (
          await s.app.request(`/api/oar/sessions/${dispatched.session.id}/input`, {
            method: 'POST',
            headers: ownerHeaders,
            body: JSON.stringify({ text: 'Continue', clientMessageId: 'owner-1' }),
          })
        ).status,
      ).toBe(200);
    } finally {
      release();
    }
  });

  test('resolves runner by case-insensitive machine name, reports online names on miss, and rejects ambiguous online names', async () => {
    const s = bootServer({ authToken: OWNER_TOKEN });
    disposables.push(() => s.dispose());
    const machineId = insertMachine(s, { name: 'runner-one' });
    machineToken(s, machineId);
    const events: unknown[] = [];
    const release = s.machineHub.subscribeMachine(s.team.id, machineId, (event) => {
      events.push(event);
    });
    try {
      const byExactName = await dispatchToConnectedMachine(s, 'runner-one');
      expect(byExactName.session.machineId).toBe(machineId);

      const byUpperCase = await ownerDispatch(s, 'RUNNER-ONE', { clientMessageId: 'client-upper' });
      expect(byUpperCase.status).toBe(200);
      expect(
        ((await byUpperCase.json()) as { session: { machineId: string } }).session.machineId,
      ).toBe(machineId);

      const missing = await ownerDispatch(s, 'missing-box', { clientMessageId: 'client-missing' });
      expect(missing.status).toBe(404);
      const missingText = await missing.text();
      expect(missingText).toContain('missing-box');
      expect(missingText).toContain('runner-one');

      const duplicateId = insertMachine(s, { name: 'runner-two' });
      s.db
        .update(machineTable)
        .set({ name: 'runner-one' })
        .where(eq(machineTable.id, duplicateId))
        .run();
      machineToken(s, duplicateId);
      const releaseDup = s.machineHub.subscribeMachine(s.team.id, duplicateId, () => {});
      try {
        const ambiguous = await ownerDispatch(s, 'runner-one', { clientMessageId: 'client-dup' });
        expect(ambiguous.status).toBe(409);
        const ambiguousText = await ambiguous.text();
        expect(ambiguousText).toContain('machineId');
      } finally {
        releaseDup();
      }
    } finally {
      release();
    }
  });
});
