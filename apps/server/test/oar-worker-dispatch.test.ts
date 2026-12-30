import { createConnection } from 'node:net';
import { join } from 'node:path';
import type {
  AvailableInstallation,
  ControlOutcome,
  RawEvent,
  Runtime,
  SessionOptions,
} from '@cairn/oar-runtime';
import {
  machineOarSessionStatusBodySchema,
  machineStreamEventSchema,
  REPLY_UI_VS_HTML_PROMPT,
  STEP_DESCRIPTION_PROMPT,
} from '@cairn/shared';
import { eq } from 'drizzle-orm';
import { afterEach, describe, expect, test } from 'vitest';
import {
  chief as chiefTable,
  chiefThread as chiefThreadTable,
  machine as machineTable,
  project as projectTable,
  session as sessionTable,
  team as teamTable,
} from '../src/db/schema.js';
import { nowMs } from '../src/lib/ids.js';
import {
  buildWorkerHelperInstructions,
  WORKER_HAND_BACK_INSTRUCTIONS,
} from '../src/prompts/worker.js';
import { oarStreamStoreOf, oarWorkerDispatchOf } from '../src/routes/oar-streams.js';
import { buildCoordinatorMcpTools } from '../src/services/coordinator/oar-coordinator-mcp.js';
import { createCoordinatorRuntimeRegistry } from '../src/services/coordinator/oar-coordinator-runtime.js';
import { OarCoordinatorSupervisor } from '../src/services/coordinator/oar-coordinator-supervisor.js';
import { createPairedDevice } from '../src/services/machines/paired-devices.js';
import { handoffOarSession } from '../src/services/oar/oar-session-handoff.js';
import { OarStreamStore } from '../src/services/oar/oar-stream-store.js';
import { buildOarWorkerEvent, dispatchOarWorker } from '../src/services/oar/oar-worker-dispatch.js';
import {
  bootServer,
  insertMachine,
  machineHeaders,
  machineToken,
  type TestServer,
} from './helpers.js';

const OWNER_TOKEN = 'owner-token-oar-worker-dispatch';
const disposables: Array<() => void> = [];
afterEach(() => {
  for (const dispose of disposables.splice(0)) dispose();
});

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
  test('direct dispatch rejects an unknown projectId before creating a worker session', async () => {
    const s = bootServer({ authToken: OWNER_TOKEN });
    disposables.push(() => s.dispose());
    const machineId = insertMachine(s, { name: 'runner-unknown-project' });
    disposables.push(s.machineHub.subscribeMachine(s.team.id, machineId, () => {}));
    const response = await ownerDispatch(s, machineId, {
      projectId: 'proj_missing_unknown',
      clientMessageId: 'unknown-project-dispatch',
    });
    expect(response.status).toBe(404);
    expect(s.db.select().from(sessionTable).all()).toHaveLength(0);
  });

  test('machine wire schemas accept an antigravity worker dispatch event without retaining a caller directory', () => {
    const parsedWorker = machineStreamEventSchema.parse({
      type: 'oar.worker',
      sessionId: 'session-1',
      runtime: 'antigravity',
      prompt: 'Inspect the repository',
      cwd: '/tmp/project',
      runEpoch: 1,
      clientMessageId: 'client-1',
    });
    expect('cwd' in parsedWorker).toBe(false);
    expect(
      machineOarSessionStatusBodySchema.safeParse({
        sessionId: 'session-1',
        status: 'active',
        runEpoch: 1,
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
          appendSystemPrompt: `${buildWorkerHelperInstructions('inherit')}\n\n${WORKER_HAND_BACK_INSTRUCTIONS}\n\n${REPLY_UI_VS_HTML_PROMPT}\n\n${STEP_DESCRIPTION_PROMPT}`,
          helperPolicy: 'inherit',
          runEpoch: 1,
          clientMessageId: 'client-1',
          secretNames: [],
          commitIdentity: { name: 'Cairn', email: 'cairn@localhost' },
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

  test('prototype and option-comparison dispatches tell the worker to keep waiting via ask_user or NEEDS_OWNER after attach_file', async () => {
    const s = bootServer({ authToken: OWNER_TOKEN });
    disposables.push(() => s.dispose());
    const machineId = insertMachine(s, { name: 'runner-prototype-note' });
    machineToken(s, machineId);
    const events: Array<Record<string, unknown>> = [];
    const release = s.machineHub.subscribeMachine(s.team.id, machineId, (event) => {
      events.push(event as Record<string, unknown>);
    });
    try {
      const response = await ownerDispatch(s, machineId, {
        prompt: '请做出两套页面布局原型方案对比，等我拍板后再写代码',
        clientMessageId: 'proto-note-1',
      });
      expect(response.status).toBe(200);
      const appendPrompt = String(events[0]?.appendSystemPrompt ?? '');
      expect(appendPrompt).toContain('attach_file');
      expect(appendPrompt).toContain('ask_user');
      expect(appendPrompt).toContain('NEEDS_OWNER:');
      expect(appendPrompt).toContain('~1000px');
      expect(appendPrompt).toContain('awaits owner sign-off');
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
              runEpoch: 1,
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
            runEpoch: 1,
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
          body: JSON.stringify({
            sessionId: dispatched.session.id,
            runEpoch: 1,
            status: 'completed',
          }),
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
          body: JSON.stringify({ sessionId: dispatched.session.id, runEpoch: 1, status: 'failed' }),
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
          appendSystemPrompt: `${buildWorkerHelperInstructions('inherit')}\n\n${WORKER_HAND_BACK_INSTRUCTIONS}\n\n${REPLY_UI_VS_HTML_PROMPT}\n\n${STEP_DESCRIPTION_PROMPT}`,
          helperPolicy: 'inherit',
          runEpoch: 1,
          clientMessageId: 'request-auto-1',
          secretNames: [],
          commitIdentity: { name: 'Cairn', email: 'cairn@localhost' },
        },
      ]);
    } finally {
      release();
    }
  });

  test('owner dispatch without an online team runner parks the session offline', async () => {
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
    expect(response.status).toBe(200);
    const rows = s.db.select().from(sessionTable).where(eq(sessionTable.teamId, s.team.id)).all();
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({ status: 'parked_offline', machineId: null });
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
      expect(automatic.status).toBe(200);
      const parkedRows = s.db
        .select()
        .from(sessionTable)
        .where(eq(sessionTable.teamId, s.team.id))
        .all();
      expect(parkedRows).toHaveLength(1);
      expect(parkedRows[0]).toMatchObject({ status: 'parked_offline', machineId: null });

      const explicit = await ownerDispatch(s, foreignId);
      expect(explicit.status).toBe(404);
      expect(events).toEqual([]);
    } finally {
      release();
    }
  });

  test('a dispatched worker session stays opening for reconnect reconciliation when its runner disconnects before ack', async () => {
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
      status: 'opening',
      closedAt: null,
    });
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
        body: JSON.stringify({ sessionId: dispatched.session.id, runEpoch: 1, status: 'active' }),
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

  test('disconnect keeps an opening worker session opening until timeout or presence reconciliation even before any owner route lazily initializes the store', async () => {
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
    expect(row).toMatchObject({ id: created.id, machineId, status: 'opening', closedAt: null });
  });

  test('allows a paired device caller on dispatch, input, session read, and records routes', async () => {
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
      expect(deviceStatuses).toEqual({ dispatch: 200, input: 200, read: 200, records: 200 });
      expect(
        s.db.select().from(sessionTable).where(eq(sessionTable.machineId, machineId)).all(),
      ).toHaveLength(2);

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

  test('dispatchOarWorker sends workspace without cwd for local and github projects, neither for plain no-repo projects, refuses unusable repo projects, and ignores a caller directory', async () => {
    const s = bootServer({ authToken: OWNER_TOKEN });
    disposables.push(() => s.dispose());
    const machineId = insertMachine(s, { name: 'runner-ws-1' });
    const events: Array<Record<string, unknown>> = [];
    const release = s.machineHub.subscribeMachine(s.team.id, machineId, (event) => {
      events.push(event as Record<string, unknown>);
    });
    const localProjectId = 'proj-local-ws-1';
    const githubProjectId = 'proj-gh-ws-1';
    const plainProjectId = 'proj-plain-ws-1';
    const brokenLocalProjectId = 'proj-broken-local-ws-1';
    const brokenGithubProjectId = 'proj-broken-gh-ws-1';
    s.db
      .insert(projectTable)
      .values([
        {
          id: localProjectId,
          teamId: s.team.id,
          name: 'Local Repo',
          repoKind: 'local',
          localPath: '/repos/local-app',
          baseBranch: 'main',
        },
        {
          id: githubProjectId,
          teamId: s.team.id,
          name: 'GitHub Repo',
          repoKind: 'github',
          githubRepo: 'acme/app',
          localPath: null,
          baseBranch: 'release',
        },
        {
          id: plainProjectId,
          teamId: s.team.id,
          name: 'Plain Research Project',
          repoKind: null,
          githubRepo: null,
          localPath: null,
        },
        {
          id: brokenLocalProjectId,
          teamId: s.team.id,
          name: 'Broken Local Repo',
          repoKind: 'local',
          localPath: null,
        },
        {
          id: brokenGithubProjectId,
          teamId: s.team.id,
          name: 'Broken GitHub Repo',
          repoKind: 'github',
          githubRepo: null,
          localPath: null,
        },
      ])
      .run();

    try {
      const deps = oarWorkerDispatchOf(s.ctx);
      // 1. Local project + no cwd -> local workspace, no cwd
      const localRes = await dispatchOarWorker(deps, {
        machineId,
        projectId: localProjectId,
        prompt: 'Implement feature in worktree',
        clientMessageId: 'ws-local-1',
      });
      const localEvent = events.at(-1);
      expect(localEvent).toMatchObject({
        type: 'oar.worker',
        sessionId: localRes.workerSessionId,
        workspace: {
          repoKind: 'local',
          projectId: localProjectId,
          localPath: '/repos/local-app',
          baseBranch: 'main',
        },
      });
      expect('cwd' in (localEvent ?? {})).toBe(false);
      const localMeta = oarStreamStoreOf(s.ctx).readSessionMetadata(localRes.workerSessionId);
      expect('cwd' in (localMeta ?? {})).toBe(false);
      expect(localMeta?.workspace).toEqual({
        repoKind: 'local',
        projectId: localProjectId,
        localPath: '/repos/local-app',
        baseBranch: 'main',
        branch: `cairn/task-${localRes.workerSessionId}`,
      });

      // 2. GitHub project without localPath -> github workspace derived via projectRepoRef, no cwd
      const ghRes = await dispatchOarWorker(deps, {
        machineId,
        projectId: githubProjectId,
        prompt: 'Implement feature on github branch',
        clientMessageId: 'ws-gh-1',
      });
      const ghEvent = events.at(-1);
      expect(ghEvent).toMatchObject({
        type: 'oar.worker',
        sessionId: ghRes.workerSessionId,
        workspace: {
          repoKind: 'github',
          projectId: githubProjectId,
          cloneUrl: 'https://github.com/acme/app.git',
          baseBranch: 'release',
        },
      });
      expect('cwd' in (ghEvent ?? {})).toBe(false);
      const ghMeta = oarStreamStoreOf(s.ctx).readSessionMetadata(ghRes.workerSessionId);
      expect(ghMeta?.workspace).toEqual({
        repoKind: 'github',
        projectId: githubProjectId,
        cloneUrl: 'https://github.com/acme/app.git',
        baseBranch: 'release',
        branch: `cairn/task-${ghRes.workerSessionId}`,
      });

      // 3. Plain no-repo project -> neither cwd nor workspace
      await dispatchOarWorker(deps, {
        machineId,
        projectId: plainProjectId,
        prompt: 'Research task without repo',
        clientMessageId: 'ws-plain-1',
      });
      const plainEvent = events.at(-1);
      expect(plainEvent?.type).toBe('oar.worker');
      expect('cwd' in (plainEvent ?? {})).toBe(false);
      expect('workspace' in (plainEvent ?? {})).toBe(false);

      // 4. Repo-configured projects with missing/unusable repo config refuse instead of scratch-roaming
      const sessionsBeforeRefusal = s.db.select().from(sessionTable).all().length;
      await expect(
        dispatchOarWorker(deps, {
          machineId,
          projectId: brokenLocalProjectId,
          prompt: 'Should not drop into scratch',
          clientMessageId: 'ws-broken-local-1',
        }),
      ).rejects.toMatchObject({ status: 409 });
      await expect(
        dispatchOarWorker(deps, {
          machineId,
          projectId: brokenGithubProjectId,
          prompt: 'Should not drop into scratch',
          clientMessageId: 'ws-broken-gh-1',
        }),
      ).rejects.toMatchObject({ status: 409 });
      expect(s.db.select().from(sessionTable).all()).toHaveLength(sessionsBeforeRefusal);

      // 5. A caller-supplied directory is ignored; the local project still decides placement.
      await dispatchOarWorker(deps, {
        machineId,
        projectId: localProjectId,
        prompt: 'Ignored path override',
        cwd: '/explicit/dir',
        clientMessageId: 'ws-explicit-1',
      });
      const explicitEvent = events.at(-1);
      expect('cwd' in (explicitEvent ?? {})).toBe(false);
      expect(explicitEvent?.workspace).toEqual({
        repoKind: 'local',
        projectId: localProjectId,
        localPath: '/repos/local-app',
        baseBranch: 'main',
        branch: `cairn/task-${explicitEvent?.sessionId}`,
      });
    } finally {
      release();
    }
  });

  test('a no-project session stays in scratch when later caller input carries a local projectId', async () => {
    const s = bootServer({ authToken: OWNER_TOKEN });
    disposables.push(() => s.dispose());
    const machineId = insertMachine(s, { name: 'runner-scratch-stable' });
    const release = s.machineHub.subscribeMachine(s.team.id, machineId, () => {});
    disposables.push(release);
    const localProjectId = 'proj-linked-local-stable';
    s.db
      .insert(projectTable)
      .values({
        id: localProjectId,
        teamId: s.team.id,
        name: 'Linked Local Repo',
        repoKind: 'local',
        localPath: '/repos/linked-app',
        baseBranch: 'main',
      })
      .run();

    const dispatched = await dispatchOarWorker(oarWorkerDispatchOf(s.ctx), {
      machineId,
      prompt: 'Start with no project',
      clientMessageId: 'scratch-stable-1',
    });

    const second = buildOarWorkerEvent(oarWorkerDispatchOf(s.ctx), {
      sessionId: dispatched.workerSessionId,
      runtime: 'antigravity',
      prompt: 'Follow up with a stale project link',
      runEpoch: 2,
      clientMessageId: 'scratch-stable-2',
      projectId: localProjectId,
      runner: { id: machineId, name: 'runner-scratch-stable' },
    });
    const third = buildOarWorkerEvent(oarWorkerDispatchOf(s.ctx), {
      sessionId: dispatched.workerSessionId,
      runtime: 'antigravity',
      prompt: 'Follow up again',
      runEpoch: 3,
      clientMessageId: 'scratch-stable-3',
      projectId: localProjectId,
      runner: { id: machineId, name: 'runner-scratch-stable' },
    });

    expect('workspace' in second).toBe(false);
    expect('workspace' in third).toBe(false);
    expect(oarStreamStoreOf(s.ctx).readSessionMetadata(dispatched.workerSessionId)?.projectId).toBe(
      localProjectId,
    );
  });

  test('Coordinator dispatch_task and steer_task schemas do not expose a caller directory', async () => {
    const s = bootServer({ authToken: OWNER_TOKEN });
    disposables.push(() => s.dispose());
    const store = oarStreamStoreOf(s.ctx);
    const coordSession = await store.createSession({
      teamId: s.team.id,
      kind: 'coordinator',
      runtime: 'pi',
    });
    const tools = buildCoordinatorMcpTools({
      db: s.db,
      store,
      machineHub: s.machineHub,
      secretBox: s.secretBox,
      teamId: s.team.id,
      sessionId: coordSession.id,
      attachmentsDir: s.attachmentsDir,
    });
    const schemaProperties = (name: string) =>
      (
        (tools.find((tool) => tool.name === name)?.inputSchema ?? {}) as {
          properties?: Record<string, unknown>;
        }
      ).properties ?? {};
    expect(schemaProperties('dispatch_task')).not.toHaveProperty('cwd');
    expect(schemaProperties('steer_task')).not.toHaveProperty('cwd');
  });

  test('Coordinator dispatch_task and steer_task follow-up send workspace (never scratch cwd), and handoff succeeds with recorded workspace', async () => {
    const s = bootServer({ authToken: OWNER_TOKEN });
    disposables.push(() => s.dispose());
    const machineId = insertMachine(s, { name: 'runner-coord-ws-1' });
    const events: Array<Record<string, unknown>> = [];
    const release = s.machineHub.subscribeMachine(s.team.id, machineId, (event) => {
      events.push(event as Record<string, unknown>);
    });
    const localProjectId = 'proj-coord-local-1';
    s.db
      .insert(projectTable)
      .values({
        id: localProjectId,
        teamId: s.team.id,
        name: 'Coord Local Repo',
        repoKind: 'local',
        localMachineId: machineId,
        localPath: '/repos/coord-app',
        baseBranch: 'develop',
      })
      .run();

    try {
      const store = oarStreamStoreOf(s.ctx);
      const coordSession = await store.createSession({
        teamId: s.team.id,
        kind: 'coordinator',
        runtime: 'pi',
      });
      const tools = buildCoordinatorMcpTools({
        db: s.db,
        store,
        machineHub: s.machineHub,
        secretBox: s.secretBox,
        teamId: s.team.id,
        sessionId: coordSession.id,
        attachmentsDir: s.attachmentsDir,
      });
      const dispatchTool = tools.find((t) => t.name === 'dispatch_task');
      const steerTool = tools.find((t) => t.name === 'steer_task');
      expect(dispatchTool).toBeDefined();
      expect(steerTool).toBeDefined();

      // 1. Coordinator dispatch_task with projectId and no cwd -> sends workspace, never cwd
      const dispatched = (await dispatchTool?.invoke({
        prompt: 'Build the module',
        projectId: localProjectId,
        clientMessageId: 'coord-ws-1',
      })) as { workerSessionId: string };
      const dispatchEvent = events.at(-1);
      expect(dispatchEvent).toMatchObject({
        type: 'oar.worker',
        sessionId: dispatched.workerSessionId,
        workspace: {
          repoKind: 'local',
          projectId: localProjectId,
          localPath: '/repos/coord-app',
          baseBranch: 'develop',
        },
      });
      expect('cwd' in (dispatchEvent ?? {})).toBe(false);

      // 2. steer_task follow-up on finished worker -> reuses the workspace recorded at dispatch,
      // even when the project row is later edited to point somewhere else.
      s.db
        .update(projectTable)
        .set({ localPath: '/repos/coord-app-moved' })
        .where(eq(projectTable.id, localProjectId))
        .run();
      await store.updateSessionStatus({
        sessionId: dispatched.workerSessionId,
        status: 'completed',
      });
      const steered = (await steerTool?.invoke({
        sessionId: dispatched.workerSessionId,
        text: 'Add unit tests too',
      })) as { mode: string; runEpoch: number };
      expect(steered.mode).toBe('followup_resume');
      expect(steered.runEpoch).toBe(2);
      const steerEvent = events.at(-1);
      expect(steerEvent).toMatchObject({
        type: 'oar.worker',
        sessionId: dispatched.workerSessionId,
        runEpoch: 2,
        workspace: {
          repoKind: 'local',
          projectId: localProjectId,
          localPath: '/repos/coord-app',
          baseBranch: 'develop',
        },
      });
      expect('cwd' in (steerEvent ?? {})).toBe(false);

      // 3. Handoff of a rate_limited worker with recorded workspace (no cwd) succeeds and sends workspace
      await store.updateSessionStatus({
        sessionId: dispatched.workerSessionId,
        status: 'rate_limited',
      });
      const handoff = await handoffOarSession(
        {
          db: s.db,
          store,
          machineHub: s.machineHub,
          secretBox: s.secretBox,
          teamId: s.team.id,
          hub: s.hub,
          user: s.user,
        },
        { sessionId: dispatched.workerSessionId },
      );
      expect(handoff.sessionId).toBe(dispatched.workerSessionId);
      expect(handoff.runEpoch).toBe(3);
      expect(handoff.brief).toContain('(diff unavailable: the worktree lives on the runner)');
      const handoffEvent = events.at(-1);
      expect(handoffEvent).toMatchObject({
        type: 'oar.worker',
        sessionId: dispatched.workerSessionId,
        runEpoch: 3,
        workspace: {
          repoKind: 'local',
          projectId: localProjectId,
          localPath: '/repos/coord-app',
          baseBranch: 'develop',
        },
      });
      expect('cwd' in (handoffEvent ?? {})).toBe(false);

      // 4. GitHub project without localPath gets the exact same Coordinator dispatch -> steer resume -> handoff path
      const ghCoordProjectId = 'proj-coord-gh-1';
      s.db
        .insert(projectTable)
        .values({
          id: ghCoordProjectId,
          teamId: s.team.id,
          name: 'Coord GitHub Repo',
          repoKind: 'github',
          githubRepo: 'xiechimon/cairn',
          localPath: null,
        })
        .run();
      const ghDispatched = (await dispatchTool?.invoke({
        prompt: 'Implement github branch task',
        projectId: ghCoordProjectId,
        clientMessageId: 'coord-ws-gh-1',
      })) as { workerSessionId: string };
      const ghDispatchEvent = events.at(-1);
      expect(ghDispatchEvent).toMatchObject({
        type: 'oar.worker',
        sessionId: ghDispatched.workerSessionId,
        workspace: {
          repoKind: 'github',
          projectId: ghCoordProjectId,
          cloneUrl: 'https://github.com/xiechimon/cairn.git',
          baseBranch: null,
        },
      });
      expect('cwd' in (ghDispatchEvent ?? {})).toBe(false);

      s.db
        .update(projectTable)
        .set({ githubRepo: 'xiechimon/cairn-moved' })
        .where(eq(projectTable.id, ghCoordProjectId))
        .run();
      await store.updateSessionStatus({
        sessionId: ghDispatched.workerSessionId,
        status: 'completed',
      });
      const ghSteered = (await steerTool?.invoke({
        sessionId: ghDispatched.workerSessionId,
        text: 'List changed files',
      })) as { mode: string; runEpoch: number };
      expect(ghSteered.mode).toBe('followup_resume');
      expect(ghSteered.runEpoch).toBe(2);
      expect(events.at(-1)).toMatchObject({
        type: 'oar.worker',
        sessionId: ghDispatched.workerSessionId,
        runEpoch: 2,
        workspace: {
          repoKind: 'github',
          projectId: ghCoordProjectId,
          cloneUrl: 'https://github.com/xiechimon/cairn.git',
          baseBranch: null,
        },
      });
    } finally {
      release();
    }
  });

  test('OarCoordinatorSupervisor always resolves isolated workspace cwd even when repo defaultCwd/input.cwd is passed', async () => {
    const s = bootServer({ authToken: OWNER_TOKEN });
    disposables.push(() => s.dispose());
    const machineId = insertMachine(s, { name: 'runner-sup-ws-1' });
    const events: Array<Record<string, unknown>> = [];
    const release = s.machineHub.subscribeMachine(s.team.id, machineId, (event) => {
      events.push(event as Record<string, unknown>);
    });
    const localProjectId = 'proj-sup-local-1';
    const scratchDir = join(s.dataDir, 'coordinator-scratch');
    const now = nowMs();
    s.db
      .insert(projectTable)
      .values({
        id: localProjectId,
        teamId: s.team.id,
        name: 'Supervisor Local Repo',
        repoKind: 'local',
        localMachineId: machineId,
        localPath: '/repos/supervisor-app',
        baseBranch: 'main',
      })
      .run();
    s.db
      .insert(chiefTable)
      .values({
        id: 'chief-sup-ws',
        userId: s.user.id,
        teamId: s.team.id,
        watches: [],
        wakes: [],
        createdAt: now,
      })
      .onConflictDoNothing()
      .run();
    s.db
      .insert(chiefThreadTable)
      .values({
        id: 'chief-thread-sup-ws',
        chiefId: 'chief-sup-ws',
        userId: s.user.id,
        teamId: s.team.id,
        projectId: null,
        title: 'Supervisor WS Test',
        createdAt: now,
        updatedAt: now,
        sessionRuntime: 'pi',
        sessionId: 'sess-sup-ws',
        sessionOpenedAt: now,
      })
      .run();

    const openedOptions: SessionOptions[] = [];
    const fakeRuntime = {
      async installation() {
        return { kind: 'available', version: '1.0.0-fake' } as unknown as AvailableInstallation;
      },
      async session(_inst: AvailableInstallation, options: SessionOptions) {
        openedOptions.push(options);
        const observers = new Set<(record: RawEvent) => void>();
        return {
          id: 'fake-sup-native-1',
          rawEvents(observer: (record: RawEvent) => void) {
            observers.add(observer);
            return () => observers.delete(observer);
          },
          async prompt(): Promise<ControlOutcome> {
            for (const obs of observers) {
              obs({
                kind: 'frame',
                seq: 0,
                receivedAt: Date.now(),
                sessionId: 'fake-sup-native-1',
                agentPath: [],
                body: {
                  type: 'assistant',
                  events: [
                    { kind: 'text_delta', text: 'ok' },
                    { kind: 'turn_ended', outcome: { kind: 'completed' } },
                  ],
                },
              } as unknown as RawEvent);
            }
            return { kind: 'accepted' } as unknown as ControlOutcome;
          },
          async dispose() {},
        };
      },
    } as unknown as Runtime;

    const streamsDir = join(s.dataDir, 'streams');
    const store = new OarStreamStore({ db: s.db, streamsDir });
    const supervisor = new OarCoordinatorSupervisor({
      box: s.secretBox,
      db: s.db,
      store,
      streamsDir,
      attachmentsDir: s.attachmentsDir,
      machineHub: s.machineHub,
      registry: createCoordinatorRuntimeRegistry({ overrides: { pi: fakeRuntime } }),
      defaultCwd: scratchDir,
    });
    try {
      await supervisor.checkReadiness({
        teamId: s.team.id,
        runtime: 'pi' as never,
        provider: 'pi',
        model: 'test-model',
      });
      expect(openedOptions[0]?.cwd).toBe(join(streamsDir, 'workspaces', 'readiness'));
      expect(openedOptions[0]?.cwd).not.toBe(scratchDir);

      await supervisor.runTurn({
        teamId: s.team.id,
        threadId: 'chief-thread-sup-ws',
        kind: 'user',
        prompt: 'hello',
        cwd: scratchDir,
      });
      expect(openedOptions[1]?.cwd).toBe(join(streamsDir, 'workspaces', 'chief-thread-sup-ws'));
      expect(openedOptions[1]?.cwd).not.toBe(scratchDir);
      const mcp = openedOptions[1]?.mcpServers?.[0];
      const args = mcp && 'args' in mcp ? (mcp.args ?? []) : [];
      const socketIdx = args.indexOf('--socket');
      const socketPath = socketIdx >= 0 ? args[socketIdx + 1] : undefined;
      expect(typeof socketPath).toBe('string');

      const rpcCall = (method: string, params: Record<string, unknown>, id: number) =>
        new Promise<Record<string, unknown>>((resolve, reject) => {
          const sock = createConnection(socketPath as string);
          let buf = '';
          sock.setEncoding('utf8');
          sock.on('error', reject);
          sock.on('data', (chunk: string) => {
            buf += chunk;
            const nl = buf.indexOf('\n');
            if (nl >= 0) {
              const line = buf.slice(0, nl).trim();
              sock.end();
              resolve(JSON.parse(line) as Record<string, unknown>);
            }
          });
          sock.write(`${JSON.stringify({ jsonrpc: '2.0', id, method, params })}\n`);
        });

      await rpcCall(
        'initialize',
        {
          protocolVersion: '2025-06-18',
          capabilities: {},
          clientInfo: { name: 'test', version: '1.0.0' },
        },
        1,
      );
      const callRes = await rpcCall(
        'tools/call',
        {
          name: 'dispatch_task',
          arguments: {
            prompt: 'Fix bug in local repo',
            projectId: localProjectId,
            clientMessageId: 'sup-ws-1',
          },
        },
        2,
      );
      expect(callRes.error).toBeUndefined();
      const dispatchedEvent = events.at(-1);
      expect(dispatchedEvent).toMatchObject({
        type: 'oar.worker',
        workspace: {
          repoKind: 'local',
          projectId: localProjectId,
          localPath: '/repos/supervisor-app',
          baseBranch: 'main',
        },
      });
      expect('cwd' in (dispatchedEvent ?? {})).toBe(false);
      expect(JSON.stringify(dispatchedEvent)).not.toContain(scratchDir);
    } finally {
      await supervisor.disposeAll();
      release();
    }
  });
});
