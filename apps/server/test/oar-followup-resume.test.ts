import { RUNNER_PROTOCOL_VERSION } from '@cairn/shared';
import { eq, sql } from 'drizzle-orm';
import { afterEach, describe, expect, test } from 'vitest';
import { readyMachine } from '../../../packages/shared/test/fixtures/machine.js';
import { openMemoryDb } from '../src/db/client.js';
import {
  coordinatorInput as coordinatorInputTable,
  machine as machineTable,
  oarSessionFollowup,
  project as projectTable,
  session as sessionTable,
  todo as todoTable,
} from '../src/db/schema.js';
import { sha256Hex } from '../src/lib/crypto.js';
import { oarStreamStoreOf } from '../src/routes/oar-streams.js';
import { listReclaimableMachineWorkspaces } from '../src/services/machines/machine-workspaces.js';
import { buildWorkerHandoffContinuationBrief } from '../src/services/oar/oar-session-handoff.js';
import { relayOarWorkerInput } from '../src/services/oar/oar-worker-dispatch.js';
import { oarWorkerDispatchOf } from '../src/services/oar/oar-worker-dispatch-context.js';
import { bootServer, machineHeaders, type TestServer } from './helpers.js';

const OWNER_TOKEN = 'owner-token-oar-followup-resume';
const unsubscribers: Array<() => void> = [];
afterEach(() => {
  for (const unsub of unsubscribers.splice(0)) unsub();
});

function ownerHeaders() {
  return { authorization: `Bearer ${OWNER_TOKEN}`, 'content-type': 'application/json' };
}

function registerMachine(s: TestServer, machineId: string): string {
  const token = `machine-token-${machineId}`;
  const existing = s.db.select().from(machineTable).where(eq(machineTable.id, machineId)).get();
  if (!existing) {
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
  } else {
    s.db
      .update(machineTable)
      .set({ tokenHash: sha256Hex(token), online: true, lastSeenAt: Date.now() })
      .where(eq(machineTable.id, machineId))
      .run();
  }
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
  runEpoch: number,
) {
  const res = await s.app.request(`/api/machine/oar/sessions/${sessionId}/status`, {
    method: 'POST',
    headers: machineHeaders(token),
    body: JSON.stringify({ sessionId, runEpoch, status }),
  });
  expect(res.status).toBe(200);
  return (await res.json()) as { session: { status: string; runEpoch: number } };
}

async function appendRecords(
  s: TestServer,
  sessionId: string,
  token: string,
  runEpoch: number,
  records: Array<{ oarSeq: number; at: number; kind: string; payload: unknown }>,
) {
  const res = await s.app.request(`/api/machine/oar/sessions/${sessionId}/append`, {
    method: 'POST',
    headers: machineHeaders(token),
    body: JSON.stringify({ sessionId, runEpoch, records }),
  });
  expect(res.status).toBe(200);
}

async function postFollowup(
  s: TestServer,
  sessionId: string,
  text: string,
  clientMessageId?: string,
  arrival?: 'interrupt' | 'steer' | 'queue',
) {
  const res = await s.app.request(`/api/oar/sessions/${sessionId}/input`, {
    method: 'POST',
    headers: ownerHeaders(),
    body: JSON.stringify({
      text,
      ...(clientMessageId ? { clientMessageId } : {}),
      ...(arrival ? { arrival } : {}),
    }),
  });
  const body = (await res.json()) as { ok?: boolean; queued?: boolean; error?: string };
  return { status: res.status, body };
}

async function postPresence(
  s: TestServer,
  token: string,
  held: Array<{ sessionId: string; runEpoch: number; phase: string }> = [],
) {
  const res = await s.app.request('/api/machine/presence', {
    method: 'POST',
    headers: machineHeaders(token),
    body: JSON.stringify({
      bootId: 'boot-1',
      held,
      capabilities: {
        mcpServers: [],
        skills: [],
        runnerProtocolVersion: RUNNER_PROTOCOL_VERSION,
      },
    }),
  });
  expect(res.status).toBe(200);
}

let todoSeq = 1;
function seedProjectTodo(s: TestServer, sessionId: string, machineId: string, idSuffix = '1') {
  const now = Date.now();
  const projectId = `p-${idSuffix}`;
  const todoId = `t-${idSuffix}`;
  s.db
    .insert(projectTable)
    .values({ id: projectId, name: projectId, teamId: s.team.id, archivedAt: null })
    .run();
  s.db
    .insert(todoTable)
    .values({
      id: todoId,
      seqNum: todoSeq++,
      teamId: s.team.id,
      projectId,
      title: `Task ${todoId}`,
      phase: 'done',
      phaseAt: now,
      v: 1,
      latestBuildId: sessionId,
      archivedAt: null,
    })
    .run();
  s.db
    .update(sessionTable)
    .set({ machineId, teamId: s.team.id })
    .where(eq(sessionTable.id, sessionId))
    .run();
  oarStreamStoreOf(s.ctx).writeSessionMetadata(sessionId, {
    projectId,
    workspace: {
      repoKind: 'local',
      projectId,
      localPath: `/tmp/ws-${sessionId}`,
    },
  });
  return { projectId, todoId };
}

describe('oar follow-up resume lifecycle', () => {
  test.each([
    'completed',
    'failed',
    'disposed',
    'parked_offline',
    'rate_limited',
    'interrupted',
  ] as const)(
    'resumes settled state %s on the task own runner & workspace and wakes Coordinator with follow-up result',
    async (settledStatus) => {
      const s = bootServer({ authToken: OWNER_TOKEN });
      const machineId = 'runner-own';
      const otherId = 'runner-other';
      const token = registerMachine(s, machineId);
      registerMachine(s, otherId);
      const { events } = connectMachine(s, machineId);
      const { events: otherEvents } = connectMachine(s, otherId);

      const sessionId = await createWorkerSession(s, machineId, token);
      const { todoId } = seedProjectTodo(s, sessionId, machineId, settledStatus);
      s.db
        .update(sessionTable)
        .set({ status: settledStatus, runEpoch: 1, closedAt: Date.now() })
        .where(eq(sessionTable.id, sessionId))
        .run();

      const wakesBefore = s.db.select().from(coordinatorInputTable).all().length;
      const res = await postFollowup(
        s,
        sessionId,
        `follow-up from ${settledStatus}`,
        `cm-${settledStatus}`,
      );
      expect(res.status).toBe(200);
      expect(res.body.ok).toBe(true);

      expect(otherEvents).toHaveLength(0);
      const startEvents = events.filter((e) => e.type === 'oar.worker');
      expect(startEvents).toHaveLength(1);
      expect(startEvents[0]).toMatchObject({
        type: 'oar.worker',
        sessionId,
        runEpoch: 2,
        prompt: `follow-up from ${settledStatus}`,
        workspace: { localPath: `/tmp/ws-${sessionId}` },
      });

      const reopenedTodo = s.db.select().from(todoTable).where(eq(todoTable.id, todoId)).get();
      expect(reopenedTodo?.phase).toBe('building');

      await setStatus(s, sessionId, token, 'active', 2);
      await appendRecords(s, sessionId, token, 2, [
        {
          oarSeq: 0,
          at: Date.now(),
          kind: 'assistant',
          payload: { text: `RESULT-FROM-${settledStatus}` },
        },
      ]);
      await setStatus(s, sessionId, token, 'completed', 2);

      const doneTodo = s.db.select().from(todoTable).where(eq(todoTable.id, todoId)).get();
      expect(doneTodo?.phase).toBe('needs_input');

      const wakesAfter = s.db.select().from(coordinatorInputTable).all();
      expect(wakesAfter.length).toBeGreaterThan(wakesBefore);
      expect(wakesAfter.some((w) => w.content.includes(`RESULT-FROM-${settledStatus}`))).toBe(true);

      const userRecords = oarStreamStoreOf(s.ctx)
        .readAll(sessionId)
        .filter(
          (r) =>
            r.kind === 'user' &&
            (r.payload as { clientMessageId?: string })?.clientMessageId === `cm-${settledStatus}`,
        );
      expect(userRecords).toHaveLength(1);
    },
  );

  describe('a message sent while the worker is answering', () => {
    async function answeringWorker() {
      const s = bootServer({ authToken: OWNER_TOKEN });
      const machineId = 'm-arrival';
      const token = registerMachine(s, machineId);
      const { events } = connectMachine(s, machineId);
      const sessionId = await createWorkerSession(s, machineId, token);
      const { todoId } = seedProjectTodo(s, sessionId, machineId, 'arrival');
      s.db
        .update(sessionTable)
        .set({ status: 'active', runEpoch: 1 })
        .where(eq(sessionTable.id, sessionId))
        .run();
      s.db.update(todoTable).set({ phase: 'building' }).where(eq(todoTable.id, todoId)).run();
      const inputs = () => events.filter((e) => e.type === 'oar.worker.input');
      const waiting = async () => {
        const res = await s.app.request(`/api/oar/sessions/${sessionId}`, {
          headers: ownerHeaders(),
        });
        const body = (await res.json()) as {
          session: { queuedInputs: { clientMessageId: string; text: string }[] };
        };
        return body.session.queuedInputs.map((item) => item.text);
      };
      const phase = () =>
        s.db.select().from(todoTable).where(eq(todoTable.id, todoId)).get()?.phase;
      return { s, token, events, sessionId, inputs, waiting, phase };
    }

    test('interrupts the answer when asked to', async () => {
      const w = await answeringWorker();
      await postFollowup(w.s, w.sessionId, 'use the other branch', 'cm-now', 'interrupt');
      expect(w.inputs()).toEqual([
        expect.objectContaining({ clientMessageId: 'cm-now', interrupt: true }),
      ]);
    });

    test('steers at the next tool boundary without interrupt flag when arrival is steer', async () => {
      const w = await answeringWorker();
      await postFollowup(w.s, w.sessionId, 'prefer the helper function', 'cm-steer', 'steer');
      const sent = w.inputs();
      expect(sent).toHaveLength(1);
      expect(sent[0]).toEqual(
        expect.objectContaining({
          clientMessageId: 'cm-steer',
          text: 'prefer the helper function',
        }),
      );
      expect(sent[0]).not.toHaveProperty('interrupt', true);
    });

    test('waits for the answer to end, one queued message a turn, without calling the task done', async () => {
      const w = await answeringWorker();
      const wakes = () => w.s.db.select().from(coordinatorInputTable).all().length;
      const before = wakes();
      expect((await postFollowup(w.s, w.sessionId, 'first', 'cm-1', 'queue')).body.queued).toBe(
        true,
      );
      await postFollowup(w.s, w.sessionId, 'second', 'cm-2', 'queue');
      await setStatus(w.s, w.sessionId, w.token, 'active', 1);
      expect(w.inputs()).toEqual([]);
      expect(await w.waiting()).toEqual(['first', 'second']);

      await setStatus(w.s, w.sessionId, w.token, 'completed', 1);

      expect(w.phase()).toBe('building');
      expect(wakes()).toBe(before);
      expect(await w.waiting()).toEqual(['second']);
      expect(w.events.filter((e) => e.type === 'oar.worker').map((e) => e.prompt)).toEqual([
        'first',
      ]);
    });

    test('a message that interrupts goes ahead of the queued ones', async () => {
      const w = await answeringWorker();
      await postFollowup(w.s, w.sessionId, 'later', 'cm-later', 'queue');
      await postFollowup(w.s, w.sessionId, 'now', 'cm-now', 'interrupt');
      expect(w.inputs()).toEqual([
        expect.objectContaining({ clientMessageId: 'cm-now', interrupt: true }),
      ]);
      expect(await w.waiting()).toEqual(['later']);
    });

    test('a queued message can be sent now', async () => {
      const w = await answeringWorker();
      await postFollowup(w.s, w.sessionId, 'later', 'cm-later', 'queue');
      await postFollowup(w.s, w.sessionId, 'later', 'cm-later', 'interrupt');
      expect(w.inputs()).toEqual([
        expect.objectContaining({ clientMessageId: 'cm-later', interrupt: true }),
      ]);
      expect(await w.waiting()).toEqual([]);
    });

    test('a queued message can be withdrawn, and only until it is sent', async () => {
      const w = await answeringWorker();
      await postFollowup(w.s, w.sessionId, 'later', 'cm-later', 'queue');
      const withdraw = () =>
        w.s.app.request(`/api/oar/sessions/${w.sessionId}/input/cm-later`, {
          method: 'DELETE',
          headers: ownerHeaders(),
        });
      expect((await withdraw()).status).toBe(200);
      expect(await w.waiting()).toEqual([]);
      expect((await withdraw()).status).toBe(409);
      await setStatus(w.s, w.sessionId, w.token, 'completed', 1);
      expect(w.events.filter((e) => e.type === 'oar.worker')).toEqual([]);
    });
  });

  test.each(['opening', 'active', 'warm_idle', 'waiting_question', 'waiting_approval'] as const)(
    'relays in-place without epoch bump when session is live in %s',
    async (liveStatus) => {
      const s = bootServer({ authToken: OWNER_TOKEN });
      const machineId = 'm-live';
      const token = registerMachine(s, machineId);
      const { events } = connectMachine(s, machineId);
      const sessionId = await createWorkerSession(s, machineId, token);
      seedProjectTodo(s, sessionId, machineId, liveStatus);
      s.db
        .update(sessionTable)
        .set({ status: liveStatus, runEpoch: 1 })
        .where(eq(sessionTable.id, sessionId))
        .run();

      const res = await postFollowup(s, sessionId, `steer ${liveStatus}`, `cm-${liveStatus}`);
      expect(res.status).toBe(200);
      expect(res.body.ok).toBe(true);
      expect(
        events.some(
          (e) =>
            e.type === 'oar.worker.input' &&
            e.runEpoch === 1 &&
            e.text === `steer ${liveStatus}` &&
            e.clientMessageId === `cm-${liveStatus}`,
        ),
      ).toBe(true);
    },
  );

  test('a durable runner echo without delivery proof retries once without a duplicate user bubble', async () => {
    const s = bootServer({ authToken: OWNER_TOKEN });
    const machineId = 'm-retry-echo';
    const token = registerMachine(s, machineId);
    const { events } = connectMachine(s, machineId);
    const sessionId = await createWorkerSession(s, machineId, token);
    seedProjectTodo(s, sessionId, machineId, 'retry-echo');
    await setStatus(s, sessionId, token, 'active', 1);

    const res = await postFollowup(s, sessionId, 'retry this exact input', 'cm-retry-echo');
    expect(res.status).toBe(200);
    expect(
      events.some(
        (e) =>
          e.type === 'oar.worker.input' &&
          e.runEpoch === 1 &&
          e.clientMessageId === 'cm-retry-echo',
      ),
    ).toBe(true);

    await appendRecords(s, sessionId, token, 1, [
      {
        oarSeq: 0,
        at: Date.now(),
        kind: 'user',
        payload: { text: 'retry this exact input', clientMessageId: 'cm-retry-echo' },
      },
    ]);
    await setStatus(s, sessionId, token, 'failed', 1);

    expect(
      events.some(
        (e) => e.type === 'oar.worker' && e.runEpoch === 2 && e.prompt === 'retry this exact input',
      ),
    ).toBe(true);
    const bubbles = oarStreamStoreOf(s.ctx)
      .readAll(sessionId)
      .filter(
        (record) =>
          record.kind === 'user' &&
          (record.payload as { clientMessageId?: string })?.clientMessageId === 'cm-retry-echo',
      );
    expect(bubbles).toHaveLength(1);
  });

  test('rejected live input waits for the terminal status, then resumes once through the follow-up ledger', async () => {
    const s = bootServer({ authToken: OWNER_TOKEN });
    const machineId = 'm-rejected-input';
    const token = registerMachine(s, machineId);
    const { events } = connectMachine(s, machineId);
    const sessionId = await createWorkerSession(s, machineId, token);
    seedProjectTodo(s, sessionId, machineId, 'rejected-input');
    await setStatus(s, sessionId, token, 'active', 1);

    const res = await postFollowup(s, sessionId, 'retry the rejected input', 'cm-rejected-input');
    expect(res.status).toBe(200);
    expect(
      events.some(
        (e) =>
          e.type === 'oar.worker.input' &&
          e.runEpoch === 1 &&
          e.clientMessageId === 'cm-rejected-input',
      ),
    ).toBe(true);

    await appendRecords(s, sessionId, token, 1, [
      {
        oarSeq: 0,
        at: Date.now(),
        kind: 'lifecycle',
        payload: {
          event: 'input_delivery',
          clientMessageId: 'cm-rejected-input',
          outcome: 'rejected',
          code: 'busy',
        },
      },
    ]);

    const duringTurn = s.db.select().from(sessionTable).where(eq(sessionTable.id, sessionId)).get();
    expect(duringTurn).toMatchObject({ status: 'active', runEpoch: 1 });
    expect(events.some((e) => e.type === 'oar.worker' && e.runEpoch === 2)).toBe(false);
    expect(events.some((e) => e.type === 'oar.worker.input' && e.runEpoch === 2)).toBe(false);
    expect(events.filter((e) => e.type === 'oar.worker.input' && e.runEpoch === 1)).toHaveLength(1);
    expect(
      s.db
        .select()
        .from(oarSessionFollowup)
        .where(eq(oarSessionFollowup.clientMessageId, 'cm-rejected-input'))
        .get(),
    ).toMatchObject({ state: 'queued_offline', targetEpoch: 1 });

    await setStatus(s, sessionId, token, 'completed', 1);

    const starts = events.filter((e) => e.type === 'oar.worker' && e.runEpoch === 2);
    expect(starts).toHaveLength(1);
    expect(starts[0]).toMatchObject({
      prompt: 'retry the rejected input',
      clientMessageId: 'cm-rejected-input',
    });
    expect(events.some((e) => e.type === 'oar.worker.input' && e.runEpoch === 2)).toBe(false);
    const bubbles = oarStreamStoreOf(s.ctx)
      .readAll(sessionId)
      .filter(
        (record) =>
          record.kind === 'user' &&
          (record.payload as { clientMessageId?: string })?.clientMessageId === 'cm-rejected-input',
      );
    expect(bubbles).toHaveLength(1);
  });

  test('a live steer cannot pass an older offline queued follow-up', async () => {
    const s = bootServer({ authToken: OWNER_TOKEN });
    const machineId = 'm-fifo-offline';
    const token = registerMachine(s, machineId);
    const firstConnection = connectMachine(s, machineId);
    const sessionId = await createWorkerSession(s, machineId, token);
    seedProjectTodo(s, sessionId, machineId, 'fifo-offline');
    oarStreamStoreOf(s.ctx).writeSessionMetadata(sessionId, {
      ...oarStreamStoreOf(s.ctx).readSessionMetadata(sessionId),
      prompt: 'original task prompt',
    });
    await setStatus(s, sessionId, token, 'active', 1);
    await setStatus(s, sessionId, token, 'completed', 1);
    firstConnection.disconnect();

    expect((await postFollowup(s, sessionId, 'offline first', 'cm-fifo-first')).status).toBe(200);
    expect((await postFollowup(s, sessionId, 'offline second', 'cm-fifo-second')).status).toBe(200);

    const secondConnection = connectMachine(s, machineId);
    await postPresence(s, token, []);
    expect(
      secondConnection.events.some(
        (e) =>
          e.type === 'oar.worker' &&
          e.runEpoch === 2 &&
          e.prompt === 'offline first' &&
          e.clientMessageId === 'cm-fifo-first',
      ),
    ).toBe(true);
    await setStatus(s, sessionId, token, 'active', 2);

    expect((await postFollowup(s, sessionId, 'live third', 'cm-fifo-third')).status).toBe(200);
    expect(
      secondConnection.events.some(
        (e) => e.type === 'oar.worker.input' && e.clientMessageId === 'cm-fifo-third',
      ),
    ).toBe(false);
    expect(
      s.db
        .select()
        .from(oarSessionFollowup)
        .where(eq(oarSessionFollowup.clientMessageId, 'cm-fifo-third'))
        .get(),
    ).toMatchObject({ state: 'queued_offline', targetEpoch: null });

    await setStatus(s, sessionId, token, 'completed', 2);
    expect(
      secondConnection.events.some(
        (e) =>
          e.type === 'oar.worker' &&
          e.runEpoch === 3 &&
          e.prompt === 'offline second' &&
          e.clientMessageId === 'cm-fifo-second',
      ),
    ).toBe(true);
    expect(
      secondConnection.events.some(
        (e) => e.type === 'oar.worker' && e.runEpoch === 3 && e.clientMessageId === 'cm-fifo-third',
      ),
    ).toBe(false);
  });

  test('a rejected input blocks newer live input until it resumes first', async () => {
    const s = bootServer({ authToken: OWNER_TOKEN });
    const machineId = 'm-rejected-fifo';
    const token = registerMachine(s, machineId);
    const { events } = connectMachine(s, machineId);
    const sessionId = await createWorkerSession(s, machineId, token);
    seedProjectTodo(s, sessionId, machineId, 'rejected-fifo');
    oarStreamStoreOf(s.ctx).writeSessionMetadata(sessionId, {
      ...oarStreamStoreOf(s.ctx).readSessionMetadata(sessionId),
      prompt: 'original task prompt',
    });
    await setStatus(s, sessionId, token, 'active', 1);

    expect(
      (await postFollowup(s, sessionId, 'first rejected input', 'cm-rejected-first')).status,
    ).toBe(200);
    await appendRecords(s, sessionId, token, 1, [
      {
        oarSeq: 0,
        at: Date.now(),
        kind: 'user',
        payload: { text: 'first rejected input', clientMessageId: 'cm-rejected-first' },
      },
      {
        oarSeq: 1,
        at: Date.now() + 1,
        kind: 'lifecycle',
        payload: {
          event: 'input_delivery',
          clientMessageId: 'cm-rejected-first',
          outcome: 'rejected',
          code: 'busy',
        },
      },
    ]);
    expect(
      s.db
        .select()
        .from(oarSessionFollowup)
        .where(eq(oarSessionFollowup.clientMessageId, 'cm-rejected-first'))
        .get(),
    ).toMatchObject({ state: 'queued_offline', targetEpoch: 1 });

    expect(
      (await postFollowup(s, sessionId, 'second live steer', 'cm-after-rejected')).status,
    ).toBe(200);
    expect(
      events.some(
        (e) => e.type === 'oar.worker.input' && e.clientMessageId === 'cm-after-rejected',
      ),
    ).toBe(false);
    expect(
      s.db
        .select()
        .from(oarSessionFollowup)
        .where(eq(oarSessionFollowup.clientMessageId, 'cm-after-rejected'))
        .get(),
    ).toMatchObject({ state: 'queued_offline', targetEpoch: null });

    await setStatus(s, sessionId, token, 'warm_idle', 1);
    expect(
      events.some(
        (e) => e.type === 'oar.worker.dispose' && e.runEpoch === 1 && e.sessionId === sessionId,
      ),
    ).toBe(true);
    expect(
      events.some(
        (e) => e.type === 'oar.worker.input' && e.clientMessageId === 'cm-after-rejected',
      ),
    ).toBe(false);
    await setStatus(s, sessionId, token, 'disposed', 1);
    await setStatus(s, sessionId, token, 'active', 2);

    const firstRestartIndex = events.findIndex(
      (e) =>
        e.type === 'oar.worker' && e.runEpoch === 2 && e.clientMessageId === 'cm-rejected-first',
    );
    const secondRelayIndex = events.findIndex(
      (e) => e.type === 'oar.worker.input' && e.clientMessageId === 'cm-after-rejected',
    );
    expect(firstRestartIndex).toBeGreaterThanOrEqual(0);
    expect(secondRelayIndex).toBeGreaterThan(firstRestartIndex);
  });

  test('epoch restart keeps the oldest unproven input as owner even when it had no echo', async () => {
    const s = bootServer({ authToken: OWNER_TOKEN });
    const machineId = 'm-restart-fifo-owner';
    const token = registerMachine(s, machineId);
    const { events } = connectMachine(s, machineId);
    const sessionId = await createWorkerSession(s, machineId, token);
    seedProjectTodo(s, sessionId, machineId, 'restart-fifo-owner');
    oarStreamStoreOf(s.ctx).writeSessionMetadata(sessionId, {
      ...oarStreamStoreOf(s.ctx).readSessionMetadata(sessionId),
      prompt: 'original task prompt',
    });
    await setStatus(s, sessionId, token, 'active', 1);

    const at = Date.now();
    for (const row of [
      {
        id: 'ofu_restart_older',
        clientMessageId: 'cm-restart-older',
        text: 'older unechoed input',
        userRecordEmitted: 0,
        createdAt: at,
      },
      {
        id: 'ofu_restart_newer',
        clientMessageId: 'cm-restart-newer',
        text: 'newer echoed input',
        userRecordEmitted: 1,
        createdAt: at,
      },
    ]) {
      s.db
        .insert(oarSessionFollowup)
        .values({
          id: row.id,
          sessionId,
          teamId: s.team.id,
          machineId,
          clientMessageId: row.clientMessageId,
          text: row.text,
          state: 'queued_offline',
          targetEpoch: 1,
          userRecordEmitted: row.userRecordEmitted,
          createdAt: row.createdAt,
          updatedAt: row.createdAt,
        })
        .run();
    }

    await postPresence(s, token, []);

    const restart = events.find((e) => e.type === 'oar.worker' && e.runEpoch === 2);
    expect(restart).toMatchObject({
      prompt: 'older unechoed input',
      clientMessageId: 'cm-restart-older',
    });
    expect(
      s.db
        .select()
        .from(oarSessionFollowup)
        .where(eq(oarSessionFollowup.clientMessageId, 'cm-restart-older'))
        .get(),
    ).toMatchObject({ state: 'resuming', targetEpoch: 2 });
    expect(
      s.db
        .select()
        .from(oarSessionFollowup)
        .where(eq(oarSessionFollowup.clientMessageId, 'cm-restart-newer'))
        .get(),
    ).toMatchObject({ state: 'queued_offline', targetEpoch: null });
    const bubbles = oarStreamStoreOf(s.ctx)
      .readAll(sessionId)
      .filter(
        (record) =>
          record.kind === 'user' &&
          (record.payload as { clientMessageId?: string })?.clientMessageId === 'cm-restart-older',
      );
    expect(bubbles).toHaveLength(1);
    expect(bubbles[0]).toMatchObject({ runEpoch: 1 });
    expect(
      s.db.select().from(sessionTable).where(eq(sessionTable.id, sessionId)).get(),
    ).toMatchObject({ status: 'opening', runEpoch: 2 });
  });

  test('a user echo alone does not prove a resuming input started', async () => {
    const s = bootServer({ authToken: OWNER_TOKEN });
    const machineId = 'm-echo-not-proof';
    const token = registerMachine(s, machineId);
    const { events } = connectMachine(s, machineId);
    const sessionId = await createWorkerSession(s, machineId, token);
    seedProjectTodo(s, sessionId, machineId, 'echo-not-proof');
    oarStreamStoreOf(s.ctx).writeSessionMetadata(sessionId, {
      ...oarStreamStoreOf(s.ctx).readSessionMetadata(sessionId),
      prompt: 'original task prompt',
    });
    await setStatus(s, sessionId, token, 'active', 1);

    const at = Date.now();
    s.db
      .insert(oarSessionFollowup)
      .values({
        id: 'ofu_echo_not_proof',
        sessionId,
        teamId: s.team.id,
        machineId,
        clientMessageId: 'cm-echo-not-proof',
        text: 'echoed but never started',
        state: 'resuming',
        targetEpoch: 1,
        userRecordEmitted: 1,
        createdAt: at,
        updatedAt: at,
      })
      .run();
    oarStreamStoreOf(s.ctx).appendServerOwnedSync({
      sessionId,
      runEpoch: 1,
      records: [
        {
          oarSeq: 0,
          at,
          kind: 'user',
          payload: { text: 'echoed but never started', clientMessageId: 'cm-echo-not-proof' },
        },
      ],
    });

    await postPresence(s, token, []);

    expect(events.find((e) => e.type === 'oar.worker' && e.runEpoch === 2)).toMatchObject({
      prompt: 'echoed but never started',
      clientMessageId: 'cm-echo-not-proof',
    });
    expect(
      s.db
        .select()
        .from(oarSessionFollowup)
        .where(eq(oarSessionFollowup.clientMessageId, 'cm-echo-not-proof'))
        .get(),
    ).toMatchObject({ state: 'resuming', targetEpoch: 2 });
  });

  test('a terminal status with only a user echo does not prove a resuming input started', async () => {
    const s = bootServer({ authToken: OWNER_TOKEN });
    const machineId = 'm-terminal-echo-not-proof';
    const token = registerMachine(s, machineId);
    const { events } = connectMachine(s, machineId);
    const sessionId = await createWorkerSession(s, machineId, token);
    seedProjectTodo(s, sessionId, machineId, 'terminal-echo-not-proof');
    oarStreamStoreOf(s.ctx).writeSessionMetadata(sessionId, {
      ...oarStreamStoreOf(s.ctx).readSessionMetadata(sessionId),
      prompt: 'original task prompt',
    });
    await setStatus(s, sessionId, token, 'active', 1);

    const at = Date.now();
    s.db
      .insert(oarSessionFollowup)
      .values({
        id: 'ofu_terminal_echo_not_proof',
        sessionId,
        teamId: s.team.id,
        machineId,
        clientMessageId: 'cm-terminal-echo-not-proof',
        text: 'terminal echo but never started',
        state: 'resuming',
        targetEpoch: 1,
        userRecordEmitted: 1,
        createdAt: at,
        updatedAt: at,
      })
      .run();
    oarStreamStoreOf(s.ctx).appendServerOwnedSync({
      sessionId,
      runEpoch: 1,
      records: [
        {
          oarSeq: 0,
          at,
          kind: 'user',
          payload: {
            text: 'terminal echo but never started',
            clientMessageId: 'cm-terminal-echo-not-proof',
          },
        },
      ],
    });

    await setStatus(s, sessionId, token, 'completed', 1);

    expect(events.find((e) => e.type === 'oar.worker' && e.runEpoch === 2)).toMatchObject({
      prompt: 'terminal echo but never started',
      clientMessageId: 'cm-terminal-echo-not-proof',
    });
    expect(
      s.db
        .select()
        .from(oarSessionFollowup)
        .where(eq(oarSessionFollowup.clientMessageId, 'cm-terminal-echo-not-proof'))
        .get(),
    ).toMatchObject({ state: 'resuming', targetEpoch: 2 });
  });

  test('an infrastructure git receipt alone does not prove a resuming input started', async () => {
    const s = bootServer({ authToken: OWNER_TOKEN });
    const machineId = 'm-receipt-not-proof';
    const token = registerMachine(s, machineId);
    const { events } = connectMachine(s, machineId);
    const sessionId = await createWorkerSession(s, machineId, token);
    seedProjectTodo(s, sessionId, machineId, 'receipt-not-proof');
    oarStreamStoreOf(s.ctx).writeSessionMetadata(sessionId, {
      ...oarStreamStoreOf(s.ctx).readSessionMetadata(sessionId),
      prompt: 'original task prompt',
    });
    await setStatus(s, sessionId, token, 'active', 1);

    const at = Date.now();
    s.db
      .insert(oarSessionFollowup)
      .values({
        id: 'ofu_receipt_not_proof',
        sessionId,
        teamId: s.team.id,
        machineId,
        clientMessageId: 'cm-receipt-not-proof',
        text: 'workspace refused before runtime start',
        state: 'resuming',
        targetEpoch: 1,
        userRecordEmitted: 1,
        createdAt: at,
        updatedAt: at,
      })
      .run();
    await appendRecords(s, sessionId, token, 1, [
      {
        oarSeq: 0,
        at,
        kind: 'tool',
        payload: {
          type: 'git_receipt',
          name: 'git_receipt',
          stage: 'ended',
          result: 'failed',
          output: {
            branch: `cairn/task-${sessionId}`,
            headSha: null,
            ahead: 0,
            files: [],
            pushed: false,
            reason: 'repo_missing',
            detail: 'workspace prepare failed: repository missing',
          },
        },
      },
    ]);

    await setStatus(s, sessionId, token, 'failed', 1);

    expect(events.find((e) => e.type === 'oar.worker' && e.runEpoch === 2)).toMatchObject({
      prompt: 'workspace refused before runtime start',
      clientMessageId: 'cm-receipt-not-proof',
    });
  });

  test('presence redispatch does not rerun a resuming input already proven by epoch records', async () => {
    const s = bootServer({ authToken: OWNER_TOKEN });
    const machineId = 'm-presence-proven-owner';
    const token = registerMachine(s, machineId);
    const { events } = connectMachine(s, machineId);
    const sessionId = await createWorkerSession(s, machineId, token);
    seedProjectTodo(s, sessionId, machineId, 'presence-proven-owner');
    oarStreamStoreOf(s.ctx).writeSessionMetadata(sessionId, {
      ...oarStreamStoreOf(s.ctx).readSessionMetadata(sessionId),
      prompt: 'original task prompt',
    });
    await setStatus(s, sessionId, token, 'active', 1);
    await setStatus(s, sessionId, token, 'completed', 1);

    expect(
      (await postFollowup(s, sessionId, 'resume with this input', 'cm-resume-proven')).status,
    ).toBe(200);
    expect(
      events.some(
        (e) =>
          e.type === 'oar.worker' && e.runEpoch === 2 && e.clientMessageId === 'cm-resume-proven',
      ),
    ).toBe(true);

    // The runner has already started producing the epoch-2 turn, but the active-status
    // bookkeeping that normally marks the owner delivered has not landed yet.
    await appendRecords(s, sessionId, token, 2, [
      {
        oarSeq: 0,
        at: Date.now(),
        kind: 'assistant',
        payload: { text: 'the follow-up turn already started' },
      },
    ]);
    await postPresence(s, token, []);

    const epoch3 = events.find((e) => e.type === 'oar.worker' && e.runEpoch === 3);
    expect(epoch3).toMatchObject({ prompt: 'original task prompt' });
    expect(epoch3?.clientMessageId).not.toBe('cm-resume-proven');
    expect(
      s.db
        .select()
        .from(oarSessionFollowup)
        .where(eq(oarSessionFollowup.clientMessageId, 'cm-resume-proven'))
        .get(),
    ).toMatchObject({ state: 'delivered', targetEpoch: 2 });
  });

  test('a retargeted unproven input remains the next restart owner after the prior owner is proven', async () => {
    const s = bootServer({ authToken: OWNER_TOKEN });
    const machineId = 'm-retarget-fifo-owner';
    const token = registerMachine(s, machineId);
    const { events } = connectMachine(s, machineId);
    const sessionId = await createWorkerSession(s, machineId, token);
    seedProjectTodo(s, sessionId, machineId, 'retarget-fifo-owner');
    oarStreamStoreOf(s.ctx).writeSessionMetadata(sessionId, {
      ...oarStreamStoreOf(s.ctx).readSessionMetadata(sessionId),
      prompt: 'original task prompt',
    });
    await setStatus(s, sessionId, token, 'active', 1);

    const at = Date.now();
    for (const row of [
      {
        id: 'ofu_retarget_first',
        clientMessageId: 'cm-retarget-first',
        text: 'first owner input',
      },
      {
        id: 'ofu_retarget_second',
        clientMessageId: 'cm-retarget-second',
        text: 'second fifo input',
        userRecordEmitted: 1,
      },
      {
        id: 'ofu_retarget_third',
        clientMessageId: 'cm-retarget-third',
        text: 'third fifo input',
        userRecordEmitted: 1,
      },
    ]) {
      s.db
        .insert(oarSessionFollowup)
        .values({
          id: row.id,
          sessionId,
          teamId: s.team.id,
          machineId,
          clientMessageId: row.clientMessageId,
          text: row.text,
          state: 'queued_offline',
          targetEpoch: 1,
          userRecordEmitted: row.userRecordEmitted ?? 0,
          createdAt: at,
          updatedAt: at,
        })
        .run();
    }

    await postPresence(s, token, []);
    expect(events.find((e) => e.type === 'oar.worker' && e.runEpoch === 2)).toMatchObject({
      clientMessageId: 'cm-retarget-first',
    });
    expect(
      s.db
        .select()
        .from(oarSessionFollowup)
        .where(eq(oarSessionFollowup.clientMessageId, 'cm-retarget-second'))
        .get(),
    ).toMatchObject({ state: 'queued_offline', targetEpoch: null });

    s.db
      .update(oarSessionFollowup)
      .set({ targetEpoch: 1 })
      .where(eq(oarSessionFollowup.clientMessageId, 'cm-retarget-third'))
      .run();

    await setStatus(s, sessionId, token, 'active', 2);
    expect(
      s.db
        .select()
        .from(oarSessionFollowup)
        .where(eq(oarSessionFollowup.clientMessageId, 'cm-retarget-first'))
        .get(),
    ).toMatchObject({ state: 'delivered', targetEpoch: 2 });

    s.db
      .update(sessionTable)
      .set({ dispatchLossCount: 0 })
      .where(eq(sessionTable.id, sessionId))
      .run();
    await postPresence(s, token, []);
    expect(events.find((e) => e.type === 'oar.worker' && e.runEpoch === 3)).toMatchObject({
      prompt: 'second fifo input',
      clientMessageId: 'cm-retarget-second',
    });
    expect(
      s.db
        .select()
        .from(oarSessionFollowup)
        .where(eq(oarSessionFollowup.clientMessageId, 'cm-retarget-second'))
        .get(),
    ).toMatchObject({ state: 'resuming', targetEpoch: 3 });
    expect(
      s.db
        .select()
        .from(oarSessionFollowup)
        .where(eq(oarSessionFollowup.clientMessageId, 'cm-retarget-third'))
        .get(),
    ).toMatchObject({ state: 'queued_offline', targetEpoch: null });
  });

  test('unconfirmed resend does not pass a rejected input that still owns the live epoch', async () => {
    const s = bootServer({ authToken: OWNER_TOKEN });
    const machineId = 'm-resend-rejected-barrier';
    const token = registerMachine(s, machineId);
    const { events } = connectMachine(s, machineId);
    const sessionId = await createWorkerSession(s, machineId, token);
    seedProjectTodo(s, sessionId, machineId, 'resend-rejected-barrier');
    await setStatus(s, sessionId, token, 'active', 1);

    expect((await postFollowup(s, sessionId, 'older rejected', 'cm-resend-older')).status).toBe(
      200,
    );
    expect((await postFollowup(s, sessionId, 'newer unconfirmed', 'cm-resend-newer')).status).toBe(
      200,
    );
    const newerSendsBefore = events.filter(
      (e) => e.type === 'oar.worker.input' && e.clientMessageId === 'cm-resend-newer',
    ).length;
    expect(newerSendsBefore).toBe(1);

    await appendRecords(s, sessionId, token, 1, [
      {
        oarSeq: 0,
        at: Date.now(),
        kind: 'user',
        payload: { text: 'older rejected', clientMessageId: 'cm-resend-older' },
      },
      {
        oarSeq: 1,
        at: Date.now() + 1,
        kind: 'lifecycle',
        payload: {
          event: 'input_delivery',
          clientMessageId: 'cm-resend-older',
          outcome: 'rejected',
          code: 'busy',
        },
      },
    ]);
    expect(
      s.db
        .select()
        .from(oarSessionFollowup)
        .where(eq(oarSessionFollowup.clientMessageId, 'cm-resend-older'))
        .get(),
    ).toMatchObject({ state: 'queued_offline', targetEpoch: 1 });

    const { setOarInputDeliveryTimeoutMsForTest } = await import(
      '../src/services/oar/worker-dispatch-followup-store.js'
    );
    setOarInputDeliveryTimeoutMsForTest(0);
    try {
      await postPresence(s, token, [{ sessionId, runEpoch: 1, phase: 'active' }]);
    } finally {
      setOarInputDeliveryTimeoutMsForTest(10_000);
    }

    expect(
      events.filter(
        (e) => e.type === 'oar.worker.input' && e.clientMessageId === 'cm-resend-newer',
      ),
    ).toHaveLength(newerSendsBefore);
  });

  test('a failed epoch-restart commit does not leave a server echo that conflicts with the runner', async () => {
    const s = bootServer({ authToken: OWNER_TOKEN });
    const machineId = 'm-restart-echo-atomic';
    const token = registerMachine(s, machineId);
    connectMachine(s, machineId);
    const sessionId = await createWorkerSession(s, machineId, token);
    seedProjectTodo(s, sessionId, machineId, 'restart-echo-atomic');
    oarStreamStoreOf(s.ctx).writeSessionMetadata(sessionId, {
      ...oarStreamStoreOf(s.ctx).readSessionMetadata(sessionId),
      prompt: 'original task prompt',
    });
    await setStatus(s, sessionId, token, 'active', 1);

    const at = Date.now();
    s.db
      .insert(oarSessionFollowup)
      .values({
        id: 'ofu_restart_echo_atomic',
        sessionId,
        teamId: s.team.id,
        machineId,
        clientMessageId: 'cm-restart-echo-atomic',
        text: 'unechoed restart input',
        state: 'queued_offline',
        targetEpoch: 1,
        userRecordEmitted: 0,
        createdAt: at,
        updatedAt: at,
      })
      .run();
    s.db.run(sql`CREATE TEMP TRIGGER fail_restart_echo_commit
      BEFORE UPDATE OF state ON oar_session_followup
      WHEN NEW.state = 'resuming'
      BEGIN
        SELECT RAISE(ABORT, 'injected_restart_echo_failure');
      END`);

    const presence = await s.app.request('/api/machine/presence', {
      method: 'POST',
      headers: machineHeaders(token),
      body: JSON.stringify({
        bootId: 'boot-restart-echo-atomic',
        held: [],
        capabilities: {
          mcpServers: [],
          skills: [],
          runnerProtocolVersion: RUNNER_PROTOCOL_VERSION,
        },
      }),
    });
    expect(presence.status).not.toBe(200);
    expect(
      s.db.select().from(sessionTable).where(eq(sessionTable.id, sessionId)).get(),
    ).toMatchObject({ status: 'active', runEpoch: 1 });
    expect(
      oarStreamStoreOf(s.ctx)
        .readAll(sessionId)
        .filter(
          (record) =>
            record.kind === 'user' &&
            (record.payload as { clientMessageId?: string })?.clientMessageId ===
              'cm-restart-echo-atomic',
        ),
    ).toHaveLength(0);

    const runnerEcho = await s.app.request(`/api/machine/oar/sessions/${sessionId}/append`, {
      method: 'POST',
      headers: machineHeaders(token),
      body: JSON.stringify({
        sessionId,
        runEpoch: 1,
        records: [
          {
            oarSeq: 0,
            at: Date.now() + 1,
            kind: 'user',
            payload: {
              text: 'unechoed restart input',
              clientMessageId: 'cm-restart-echo-atomic',
            },
          },
        ],
      }),
    });
    expect(runnerEcho.status).toBe(200);
  });

  test('a relayed input with echo but no delivery proof survives runner restart', async () => {
    const s = bootServer({ authToken: OWNER_TOKEN });
    const machineId = 'm-relayed-restart';
    const token = registerMachine(s, machineId);
    const { events } = connectMachine(s, machineId);
    const sessionId = await createWorkerSession(s, machineId, token);
    seedProjectTodo(s, sessionId, machineId, 'relayed-restart');
    oarStreamStoreOf(s.ctx).writeSessionMetadata(sessionId, {
      ...oarStreamStoreOf(s.ctx).readSessionMetadata(sessionId),
      prompt: 'original task prompt',
    });
    await setStatus(s, sessionId, token, 'active', 1);

    expect(
      (await postFollowup(s, sessionId, 'retry relayed input', 'cm-relayed-crash')).status,
    ).toBe(200);
    await appendRecords(s, sessionId, token, 1, [
      {
        oarSeq: 0,
        at: Date.now(),
        kind: 'user',
        payload: { text: 'retry relayed input', clientMessageId: 'cm-relayed-crash' },
      },
    ]);
    expect(
      s.db
        .select()
        .from(oarSessionFollowup)
        .where(eq(oarSessionFollowup.clientMessageId, 'cm-relayed-crash'))
        .get(),
    ).toMatchObject({ state: 'relayed', targetEpoch: 1, userRecordEmitted: 1 });

    await postPresence(s, token, []);

    const restart = events.find((e) => e.type === 'oar.worker' && e.runEpoch === 2);
    expect(restart).toMatchObject({
      prompt: 'retry relayed input',
      clientMessageId: 'cm-relayed-crash',
    });
    expect(
      s.db
        .select()
        .from(oarSessionFollowup)
        .where(eq(oarSessionFollowup.clientMessageId, 'cm-relayed-crash'))
        .get(),
    ).toMatchObject({ state: 'resuming', targetEpoch: 2 });
  });

  test('a rejected input survives runner restart instead of staying targeted to the dead epoch', async () => {
    const s = bootServer({ authToken: OWNER_TOKEN });
    const machineId = 'm-rejected-restart';
    const token = registerMachine(s, machineId);
    const { events } = connectMachine(s, machineId);
    const sessionId = await createWorkerSession(s, machineId, token);
    seedProjectTodo(s, sessionId, machineId, 'rejected-restart');
    oarStreamStoreOf(s.ctx).writeSessionMetadata(sessionId, {
      ...oarStreamStoreOf(s.ctx).readSessionMetadata(sessionId),
      prompt: 'original task prompt',
    });
    await setStatus(s, sessionId, token, 'active', 1);

    expect(
      (await postFollowup(s, sessionId, 'retry after rejection', 'cm-rejected-crash')).status,
    ).toBe(200);
    await appendRecords(s, sessionId, token, 1, [
      {
        oarSeq: 0,
        at: Date.now(),
        kind: 'user',
        payload: { text: 'retry after rejection', clientMessageId: 'cm-rejected-crash' },
      },
      {
        oarSeq: 1,
        at: Date.now() + 1,
        kind: 'lifecycle',
        payload: {
          event: 'input_delivery',
          clientMessageId: 'cm-rejected-crash',
          outcome: 'rejected',
          code: 'busy',
        },
      },
    ]);
    expect(
      s.db
        .select()
        .from(oarSessionFollowup)
        .where(eq(oarSessionFollowup.clientMessageId, 'cm-rejected-crash'))
        .get(),
    ).toMatchObject({ state: 'queued_offline', targetEpoch: 1 });

    await postPresence(s, token, []);

    const restart = events.find((e) => e.type === 'oar.worker' && e.runEpoch === 2);
    expect(restart).toMatchObject({
      prompt: 'retry after rejection',
      clientMessageId: 'cm-rejected-crash',
    });
    expect(
      s.db
        .select()
        .from(oarSessionFollowup)
        .where(eq(oarSessionFollowup.clientMessageId, 'cm-rejected-crash'))
        .get(),
    ).toMatchObject({ state: 'resuming', targetEpoch: 2 });
  });

  test('boundary race: follow-up relayed into warm_idle right as runner disposes recovers into runEpoch + 1', async () => {
    const s = bootServer({ authToken: OWNER_TOKEN });
    const machineId = 'm-race';
    const token = registerMachine(s, machineId);
    const { events } = connectMachine(s, machineId);
    const sessionId = await createWorkerSession(s, machineId, token);
    const { todoId } = seedProjectTodo(s, sessionId, machineId, 'race');
    await setStatus(s, sessionId, token, 'active', 1);
    await setStatus(s, sessionId, token, 'completed', 1);
    await setStatus(s, sessionId, token, 'warm_idle', 1);

    const res = await postFollowup(s, sessionId, 'raced message', 'cm-race');
    expect(res.status).toBe(200);
    expect(events.some((e) => e.type === 'oar.worker.input' && e.runEpoch === 1)).toBe(true);

    await setStatus(s, sessionId, token, 'disposed', 1);

    const row = s.db.select().from(sessionTable).where(eq(sessionTable.id, sessionId)).get();
    expect(row?.runEpoch).toBe(2);
    expect(row?.status).toBe('opening');
    expect(
      events.some(
        (e) => e.type === 'oar.worker' && e.runEpoch === 2 && e.prompt === 'raced message',
      ),
    ).toBe(true);
    const reopened = s.db.select().from(todoTable).where(eq(todoTable.id, todoId)).get();
    expect(reopened?.phase).toBe('building');
  });

  test('stopping queues follow-up without sequence conflict and drains into runEpoch + 1 when stopping settles', async () => {
    const s = bootServer({ authToken: OWNER_TOKEN });
    const machineId = 'm-stop';
    const token = registerMachine(s, machineId);
    const { events } = connectMachine(s, machineId);
    const sessionId = await createWorkerSession(s, machineId, token);
    const { todoId } = seedProjectTodo(s, sessionId, machineId, 'stop');
    await setStatus(s, sessionId, token, 'active', 1);
    s.db
      .update(sessionTable)
      .set({ status: 'stopping' })
      .where(eq(sessionTable.id, sessionId))
      .run();

    const res = await postFollowup(s, sessionId, 'after stop', 'cm-stop');
    expect(res.status).toBe(200);
    expect(res.body).toEqual({ ok: true, queued: true });

    await appendRecords(s, sessionId, token, 1, [
      { oarSeq: 0, at: Date.now(), kind: 'assistant', payload: { text: 'partial before stop' } },
    ]);
    await setStatus(s, sessionId, token, 'completed', 1);

    const row = s.db.select().from(sessionTable).where(eq(sessionTable.id, sessionId)).get();
    expect(row?.runEpoch).toBe(2);
    expect(row?.status).toBe('opening');
    expect(
      events.some((e) => e.type === 'oar.worker' && e.runEpoch === 2 && e.prompt === 'after stop'),
    ).toBe(true);
    const todoRow = s.db.select().from(todoTable).where(eq(todoTable.id, todoId)).get();
    expect(todoRow?.phase).toBe('building');
  });

  test('offline runner + server restart + duplicate retry: emits waiting notice, survives restart, drains FIFO exactly once', async () => {
    const sharedDb = openMemoryDb();
    const s1 = bootServer({ db: sharedDb, authToken: OWNER_TOKEN });
    const machineId = 'm-offline';
    const token = registerMachine(s1, machineId);
    const conn1 = connectMachine(s1, machineId);
    const sessionId = await createWorkerSession(s1, machineId, token);
    seedProjectTodo(s1, sessionId, machineId, 'off');
    await setStatus(s1, sessionId, token, 'active', 1);
    await appendRecords(s1, sessionId, token, 1, [
      { oarSeq: 0, at: Date.now(), kind: 'assistant', payload: { text: 'turn 1 answer' } },
    ]);
    await setStatus(s1, sessionId, token, 'completed', 1);

    conn1.disconnect();

    const r1 = await postFollowup(s1, sessionId, 'offline msg 1', 'cm-off-1');
    const r1Retry = await postFollowup(s1, sessionId, 'offline msg 1', 'cm-off-1');
    const r2 = await postFollowup(s1, sessionId, 'offline msg 2', 'cm-off-2');
    expect(r1).toEqual({ status: 200, body: { ok: true, queued: true } });
    expect(r1Retry).toEqual({ status: 200, body: { ok: true, queued: true } });
    expect(r2).toEqual({ status: 200, body: { ok: true, queued: true } });

    const preRestartRecords = oarStreamStoreOf(s1.ctx).readAll(sessionId);
    expect(
      preRestartRecords.filter(
        (r) =>
          r.kind === 'user' &&
          (r.payload as { clientMessageId?: string })?.clientMessageId === 'cm-off-1',
      ),
    ).toHaveLength(1);
    expect(
      preRestartRecords.some(
        (r) =>
          r.kind === 'lifecycle' &&
          (r.payload as { event?: string })?.event === 'followup_waiting_for_runner',
      ),
    ).toBe(true);

    const s2 = bootServer({
      db: sharedDb,
      dataDir: s1.dataDir,
      homeDir: s1.homeDir,
      workspacesDir: s1.workspacesDir,
      authToken: OWNER_TOKEN,
    });
    const conn2 = connectMachine(s2, machineId);
    await postPresence(s2, token, []);

    expect(
      conn2.events.some(
        (e) => e.type === 'oar.worker' && e.runEpoch === 2 && e.prompt === 'offline msg 1',
      ),
    ).toBe(true);

    await setStatus(s2, sessionId, token, 'active', 2);
    await appendRecords(s2, sessionId, token, 2, [
      { oarSeq: 0, at: Date.now(), kind: 'assistant', payload: { text: 'reply 1' } },
    ]);
    await setStatus(s2, sessionId, token, 'completed', 2);

    expect(
      conn2.events.some(
        (e) => e.type === 'oar.worker' && e.runEpoch === 3 && e.prompt === 'offline msg 2',
      ),
    ).toBe(true);

    await setStatus(s2, sessionId, token, 'active', 3);
    await appendRecords(s2, sessionId, token, 3, [
      { oarSeq: 0, at: Date.now(), kind: 'assistant', payload: { text: 'reply 2' } },
    ]);
    await setStatus(s2, sessionId, token, 'completed', 3);

    const finalRecords = oarStreamStoreOf(s2.ctx).readAll(sessionId);
    for (const cmId of ['cm-off-1', 'cm-off-2']) {
      expect(
        finalRecords.filter(
          (r) =>
            r.kind === 'user' &&
            (r.payload as { clientMessageId?: string })?.clientMessageId === cmId,
        ),
      ).toHaveLength(1);
    }
  });

  test('model-based state-machine check matching OarFollowupLifecycle.tla invariants across 50 randomized trajectories', async () => {
    let seed = 0x5f3759df;
    const nextRand = (mod: number) => {
      seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0;
      return seed % mod;
    };

    for (let run = 0; run < 50; run += 1) {
      const sharedDb = openMemoryDb();
      let srv = bootServer({ db: sharedDb, authToken: OWNER_TOKEN });
      const machineId = `m-mbt-${run}`;
      const token = registerMachine(srv, machineId);
      let conn: ReturnType<typeof connectMachine> | null = connectMachine(srv, machineId);
      const sessionId = await createWorkerSession(srv, machineId, token);
      seedProjectTodo(srv, sessionId, machineId, `mbt-${run}`);
      await setStatus(srv, sessionId, token, 'active', 1);
      let runnerHeldEpoch: number | null = 1;
      const runnerSeenInputIds = new Set<string>();

      const currentHeld = () =>
        runnerHeldEpoch !== null ? [{ sessionId, runEpoch: runnerHeldEpoch, phase: 'active' }] : [];

      const sentMessages: Array<{ id: string; text: string }> = [];
      const executedByRunner = new Map<string, number>();
      const nextSeqByEpoch = new Map<number, number>();
      const allocSeq = (ep: number) => {
        const cur = nextSeqByEpoch.get(ep) ?? 0;
        nextSeqByEpoch.set(ep, cur + 1);
        return cur;
      };

      const stepRunner = async () => {
        if (!conn) return;
        const pending = conn.events.splice(0);
        for (const ev of pending) {
          if (ev.type === 'oar.worker') {
            const ep = ev.runEpoch as number;
            if (runnerHeldEpoch === ep) continue;
            runnerHeldEpoch = ep;
            const prompt = ev.prompt as string;
            const matched = sentMessages.find((m) => m.text === prompt);
            if (matched) {
              executedByRunner.set(matched.id, (executedByRunner.get(matched.id) ?? 0) + 1);
            }
            await setStatus(srv, sessionId, token, 'active', ep);
            await appendRecords(srv, sessionId, token, ep, [
              {
                oarSeq: allocSeq(ep),
                at: Date.now(),
                kind: 'assistant',
                payload: { text: `ack:${prompt}` },
              },
            ]);
          } else if (ev.type === 'oar.worker.input') {
            const ep = ev.runEpoch as number;
            const cmId = ev.clientMessageId as string;
            if (runnerHeldEpoch === ep && !runnerSeenInputIds.has(`${ep}:${cmId}`)) {
              runnerSeenInputIds.add(`${ep}:${cmId}`);
              executedByRunner.set(cmId, (executedByRunner.get(cmId) ?? 0) + 1);
              await setStatus(srv, sessionId, token, 'active', ep);
              await appendRecords(srv, sessionId, token, ep, [
                {
                  oarSeq: allocSeq(ep),
                  at: Date.now(),
                  kind: 'user',
                  payload: { text: ev.text, clientMessageId: cmId },
                },
                {
                  oarSeq: allocSeq(ep),
                  at: Date.now(),
                  kind: 'lifecycle',
                  payload: { event: 'input_delivery', clientMessageId: cmId, outcome: 'landed' },
                },
              ]);
            }
          } else if (ev.type === 'oar.worker.dispose') {
            const ep = ev.runEpoch as number;
            if (runnerHeldEpoch === ep) {
              runnerHeldEpoch = null;
              await setStatus(srv, sessionId, token, 'disposed', ep);
            }
          }
        }
      };

      for (let step = 0; step < 14; step += 1) {
        const action = nextRand(6);
        if (action === 0 && sentMessages.length < 4) {
          const idx = sentMessages.length + 1;
          const m = { id: `cm-${run}-${idx}`, text: `msg-${run}-${idx}` };
          sentMessages.push(m);
          const resp = await postFollowup(srv, sessionId, m.text, m.id);
          expect(resp.status).toBe(200);
        } else if (action === 1 && sentMessages.length > 0) {
          const m = sentMessages[nextRand(sentMessages.length)]!;
          const resp = await postFollowup(srv, sessionId, m.text, m.id);
          expect(resp.status).toBe(200);
        } else if (action === 2) {
          await stepRunner();
        } else if (action === 3 && conn !== null && runnerHeldEpoch !== null) {
          const ep = runnerHeldEpoch;
          const term = (['completed', 'failed', 'disposed', 'rate_limited'] as const)[nextRand(4)]!;
          runnerHeldEpoch = null;
          await setStatus(srv, sessionId, token, term, ep);
        } else if (action === 4) {
          if (conn !== null) {
            conn.disconnect();
            conn = null;
          } else {
            conn = connectMachine(srv, machineId);
            await postPresence(srv, token, currentHeld());
          }
        } else if (action === 5) {
          if (conn !== null) conn.disconnect();
          srv = bootServer({
            db: sharedDb,
            dataDir: srv.dataDir,
            homeDir: srv.homeDir,
            workspacesDir: srv.workspacesDir,
            authToken: OWNER_TOKEN,
          });
          conn = connectMachine(srv, machineId);
          await postPresence(srv, token, currentHeld());
        }
      }

      if (conn === null) {
        conn = connectMachine(srv, machineId);
        await postPresence(srv, token, currentHeld());
      }
      for (let settle = 0; settle < 12; settle += 1) {
        await stepRunner();
        if (runnerHeldEpoch !== null) {
          const ep = runnerHeldEpoch;
          runnerHeldEpoch = null;
          await setStatus(srv, sessionId, token, 'completed', ep);
        }
      }

      const allStream = oarStreamStoreOf(srv.ctx).readAll(sessionId);
      for (const m of sentMessages) {
        expect(executedByRunner.get(m.id)).toBe(1);
        const bubbles = allStream.filter(
          (r) =>
            r.kind === 'user' &&
            (r.payload as { clientMessageId?: string })?.clientMessageId === m.id,
        );
        expect(bubbles).toHaveLength(1);
      }
      const settledTodo = srv.db
        .select()
        .from(todoTable)
        .where(eq(todoTable.latestBuildId, sessionId))
        .get();
      const reclaimable = listReclaimableMachineWorkspaces(srv.db, {
        machineId,
        teamId: srv.team.id,
      });
      if (['done', 'stopped', 'closed'].includes(settledTodo?.phase ?? ''))
        expect(reclaimable).toContain(sessionId);
      else expect(reclaimable).not.toContain(sessionId);
    }
  });

  test('workspace_prepare_failed parks session with zero retry storm even with relayed follow-up', async () => {
    const s = bootServer({ authToken: OWNER_TOKEN });
    const machineId = 'm-prepare-parked';
    const token = registerMachine(s, machineId);
    const { events } = connectMachine(s, machineId);
    const sessionId = await createWorkerSession(s, machineId, token);
    seedProjectTodo(s, sessionId, machineId, 'prepare-parked');
    await setStatus(s, sessionId, token, 'active', 1);

    const fuRes = await s.app.request(`/api/oar/sessions/${sessionId}/input`, {
      method: 'POST',
      headers: { authorization: `Bearer ${OWNER_TOKEN}`, 'content-type': 'application/json' },
      body: JSON.stringify({ text: 'steer during prepare fail', clientMessageId: 'cm-prep-fail' }),
    });
    expect(fuRes.status).toBe(200);

    const reason =
      'Task parked: cairn/task-x cannot be reconciled with origin/cairn/task-x — rebase conflict';
    const appendRes = await s.app.request(`/api/machine/oar/sessions/${sessionId}/append`, {
      method: 'POST',
      headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' },
      body: JSON.stringify({
        sessionId,
        runEpoch: 1,
        records: [
          {
            oarSeq: 0,
            at: Date.now(),
            kind: 'error',
            payload: {
              code: 'workspace_prepare_failed',
              message: reason,
              detail: reason,
              event: 'runner_refused',
              outcome: 'failed',
              failure: 'invalid_request',
              reason,
            },
          },
        ],
      }),
    });
    expect(appendRes.status).toBe(200);

    const { session: settled } = await setStatus(s, sessionId, token, 'failed', 1);
    expect(settled.runEpoch).toBe(1);
    expect(settled.status).toBe('failed');
    expect(events.filter((e) => e.type === 'oar.worker' && Number(e.runEpoch) > 1)).toHaveLength(0);

    await postPresence(s, token, []);
    expect(events.filter((e) => e.type === 'oar.worker' && Number(e.runEpoch) > 1)).toHaveLength(0);
  });

  describe('a follow-up whose epoch cannot start', () => {
    async function openSettledSession(label: string) {
      const s = bootServer({ authToken: OWNER_TOKEN });
      const machineId = `m-${label}`;
      const token = registerMachine(s, machineId);
      const { events } = connectMachine(s, machineId);
      const sessionId = await createWorkerSession(s, machineId, token);
      const { todoId } = seedProjectTodo(s, sessionId, machineId, label);
      s.db
        .update(sessionTable)
        .set({ status: 'completed', runEpoch: 1, closedAt: Date.now() })
        .where(eq(sessionTable.id, sessionId))
        .run();
      return { s, token, events, sessionId, todoId };
    }

    async function failEveryStart(
      ctx: Awaited<ReturnType<typeof openSettledSession>>,
      reason: string,
    ): Promise<number[]> {
      const { s, token, events, sessionId } = ctx;
      const started = () =>
        events.filter((e) => e.type === 'oar.worker').map((e) => Number(e.runEpoch));
      for (let round = 0; round < 12; round += 1) {
        const epochs = started();
        const epoch = epochs[epochs.length - 1];
        if (epoch === undefined || epoch !== round + 2) break;
        await appendRecords(s, sessionId, token, epoch, [
          { oarSeq: 0, at: Date.now(), kind: 'error', payload: { reason } },
        ]);
        await setStatus(s, sessionId, token, 'failed', epoch);
      }
      return started();
    }

    function coordinatorWakes(s: TestServer): number {
      return s.db
        .select()
        .from(coordinatorInputTable)
        .all()
        .filter((row) => JSON.stringify(row).includes('wake:failed')).length;
    }

    test('stops reopening after the same transient cause three times in a row', async () => {
      const ctx = await openSettledSession('transient-cap');
      const res = await postFollowup(ctx.s, ctx.sessionId, 'carry on', 'cm-transient-cap');
      expect(res.status).toBe(200);

      const epochs = await failEveryStart(ctx, 'Connection closed');

      expect(epochs).toEqual([2, 3, 4]);
      const row = ctx.s.db
        .select()
        .from(sessionTable)
        .where(eq(sessionTable.id, ctx.sessionId))
        .get();
      expect(row?.status).toBe('failed');
      expect(row?.runEpoch).toBe(4);
      const stoppedTodo = ctx.s.db
        .select()
        .from(todoTable)
        .where(eq(todoTable.id, ctx.todoId))
        .get();
      expect(stoppedTodo?.phase).toBe('failed');
      await postPresence(ctx.s, ctx.token, []);
      expect(ctx.events.filter((e) => e.type === 'oar.worker')).toHaveLength(3);
    });

    test('an owner retry after the stop gets a fresh budget of three attempts', async () => {
      const ctx = await openSettledSession('owner-retry');
      await postFollowup(ctx.s, ctx.sessionId, 'carry on', 'cm-owner-retry-1');
      expect(await failEveryStart(ctx, 'Connection closed')).toEqual([2, 3, 4]);

      const retry = await postFollowup(ctx.s, ctx.sessionId, 'retry now', 'cm-owner-retry-2');
      expect(retry.status).toBe(200);
      const started = ctx.events.filter((e) => e.type === 'oar.worker');
      expect(started).toHaveLength(4);
      expect(started[3]).toMatchObject({ runEpoch: 5 });
    });

    test('a deterministic configuration failure stops after the first attempt', async () => {
      const ctx = await openSettledSession('config-stop');
      await postFollowup(ctx.s, ctx.sessionId, 'carry on', 'cm-config-stop');

      const epochs = await failEveryStart(
        ctx,
        'workspace prepare failed: Task parked: cairn/task-x cannot be reconciled with origin/cairn/task-x',
      );

      expect(epochs).toEqual([2]);
      await postPresence(ctx.s, ctx.token, []);
      expect(ctx.events.filter((e) => e.type === 'oar.worker')).toHaveLength(1);
    });

    test('a failure that will be retried wakes nothing and the stop wakes once', async () => {
      const ctx = await openSettledSession('quiet-retry');
      await postFollowup(ctx.s, ctx.sessionId, 'carry on', 'cm-quiet-retry');
      const wakes: number[] = [];
      for (const epoch of [2, 3, 4]) {
        await appendRecords(ctx.s, ctx.sessionId, ctx.token, epoch, [
          { oarSeq: 0, at: Date.now(), kind: 'error', payload: { reason: 'Connection closed' } },
        ]);
        await setStatus(ctx.s, ctx.sessionId, ctx.token, 'failed', epoch);
        wakes.push(coordinatorWakes(ctx.s));
      }

      expect(wakes).toEqual([0, 0, 1]);
    });

    test('a Coordinator steer after the stop does not reset the retry budget', async () => {
      const ctx = await openSettledSession('steer-budget');
      await postFollowup(ctx.s, ctx.sessionId, 'carry on', 'cm-steer-budget');
      expect(await failEveryStart(ctx, 'Connection closed')).toEqual([2, 3, 4]);

      await relayOarWorkerInput(
        oarWorkerDispatchOf(ctx.s.ctx),
        ctx.sessionId,
        { text: 'try again', clientMessageId: 'cm-steer-budget-2' },
        { origin: 'coordinator' },
      );
      expect(ctx.events.filter((e) => e.type === 'oar.worker')).toHaveLength(4);
      await appendRecords(ctx.s, ctx.sessionId, ctx.token, 5, [
        { oarSeq: 0, at: Date.now(), kind: 'error', payload: { reason: 'Connection closed' } },
      ]);
      await setStatus(ctx.s, ctx.sessionId, ctx.token, 'failed', 5);

      expect(ctx.events.filter((e) => e.type === 'oar.worker')).toHaveLength(4);
      expect(coordinatorWakes(ctx.s)).toBe(1);
    });

    test('one failed start wakes the Coordinator exactly once', async () => {
      const ctx = await openSettledSession('one-wake');
      await postFollowup(ctx.s, ctx.sessionId, 'carry on', 'cm-one-wake');
      const before = coordinatorWakes(ctx.s);

      const epochs = await failEveryStart(
        ctx,
        'workspace prepare failed: Task parked: cairn/task-x cannot be reconciled with origin/cairn/task-x',
      );

      expect(epochs).toEqual([2]);
      expect(coordinatorWakes(ctx.s) - before).toBe(1);
    });

    test('merges streaming assistant chunks, reads payload.input, and injects continuation handoff when continuity is lost', async () => {
      const ctx = await openSettledSession('acct-handoff');
      const streamStore = oarStreamStoreOf(ctx.s.ctx);
      const prevMeta = streamStore.readSessionMetadata(ctx.sessionId);
      streamStore.writeSessionMetadata(ctx.sessionId, {
        ...prevMeta,
        accountId: 'acct-old',
        prompt: 'Original task: audit payment webhook retries',
      });
      ctx.s.db
        .update(sessionTable)
        .set({ status: 'active' })
        .where(eq(sessionTable.id, ctx.sessionId))
        .run();
      await streamStore.append({
        sessionId: ctx.sessionId,
        runEpoch: 1,
        records: [
          {
            oarSeq: 0,
            at: Date.now(),
            kind: 'user',
            payload: { input: 'Initial user input via payload.input' },
          },
          ...Array.from({ length: 45 }, (_, idx) => ({
            oarSeq: idx + 1,
            at: Date.now() + idx,
            kind: 'assistant' as const,
            payload: { text: `chunk-${idx} ` },
          })),
        ],
      });
      ctx.s.db
        .update(sessionTable)
        .set({ status: 'completed' })
        .where(eq(sessionTable.id, ctx.sessionId))
        .run();
      const briefResult = await buildWorkerHandoffContinuationBrief(
        { db: ctx.s.db, store: streamStore, teamId: ctx.s.team.id },
        { sessionId: ctx.sessionId },
      );
      expect(briefResult.brief).toContain('Initial user input via payload.input');
      expect(briefResult.brief).toContain('chunk-0 chunk-1');

      ctx.s.db
        .update(sessionTable)
        .set({ runtimeSessionId: null })
        .where(eq(sessionTable.id, ctx.sessionId))
        .run();
      await postFollowup(ctx.s, ctx.sessionId, 'Continue with step 2', 'cm-acct-handoff');
      const dispatched = ctx.events.filter((e) => e.type === 'oar.worker').at(-1);
      const prompt = (dispatched as { prompt?: string } | undefined)?.prompt ?? '';
      expect(prompt).toContain('Continue with step 2');
      expect(prompt).toContain('Original task: audit payment webhook retries');
      expect(prompt).toContain('Initial user input via payload.input');
    });
  });
});
