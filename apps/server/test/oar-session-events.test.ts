import { streamServerEventSchema } from '@cairn/shared';
import { eq } from 'drizzle-orm';
import { afterEach, describe, expect, test, vi } from 'vitest';
import {
  chiefThread as chiefThreadTable,
  machine as machineTable,
  session as sessionTable,
  team as teamTable,
} from '../src/db/schema.js';
import { sha256Hex } from '../src/lib/crypto.js';
import { oarStreamStoreOf } from '../src/routes-oar-streams.js';
import { ensureChief } from '../src/services/chief-store.js';
import { createPairedDevice } from '../src/services/paired-devices.js';
import { bootServer, insertMachine, type TestServer } from './helpers.js';

const OWNER_TOKEN = 'owner-token-oar-session-events';
const disposables: Array<() => void> = [];
afterEach(() => {
  for (const dispose of disposables.splice(0)) dispose();
});

type SseEvent = { data: Record<string, unknown>; id?: string };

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

async function appendRecords(
  s: TestServer,
  sessionId: string,
  token: string,
  records: Array<{ oarSeq: number; at: number; kind: string; payload: unknown }>,
) {
  const res = await s.app.request(`/api/machine/oar/sessions/${sessionId}/append`, {
    method: 'POST',
    headers: machineHeaders(token),
    body: JSON.stringify({ sessionId, runEpoch: 1, records }),
  });
  expect(res.status).toBe(200);
}

async function openEvents(
  s: TestServer,
  path: string,
  headers: Record<string, string> = ownerHeaders(),
) {
  const ctrl = new AbortController();
  const res = await s.app.request(path, { headers, signal: ctrl.signal });
  if (!res.body) throw new Error('stream response has no body');
  const reader = res.body.getReader();
  const decoder = new TextDecoder();
  let buf = '';
  const events: SseEvent[] = [];

  async function pump(deadline: number): Promise<void> {
    while (Date.now() < deadline) {
      const read = await Promise.race([
        reader.read(),
        new Promise<null>((resolve) => setTimeout(() => resolve(null), deadline - Date.now())),
      ]);
      if (read === null) return;
      const { value, done } = read;
      if (done) return;
      buf += decoder.decode(value, { stream: true });
      let idx = buf.indexOf('\n\n');
      while (idx >= 0) {
        const frame = buf.slice(0, idx);
        buf = buf.slice(idx + 2);
        let data = '';
        let id: string | undefined;
        for (const line of frame.split('\n')) {
          if (line.startsWith('data:')) data += line.slice(5).trim();
          if (line.startsWith('id:')) id = line.slice(3).trim();
        }
        if (data !== '') events.push({ data: JSON.parse(data) as Record<string, unknown>, id });
        idx = buf.indexOf('\n\n');
      }
      if (events.length > 0) return;
    }
  }

  return {
    status: res.status,
    headers: res.headers,
    async next(
      match: (data: Record<string, unknown>) => boolean,
      timeoutMs = 3000,
    ): Promise<SseEvent> {
      const deadline = Date.now() + timeoutMs;
      for (;;) {
        const hit = events.findIndex((event) => match(event.data));
        if (hit >= 0) return events.splice(hit, 1)[0] as SseEvent;
        await pump(deadline);
        if (!events.some((event) => match(event.data)) && Date.now() >= deadline) {
          throw new Error(`stream timeout waiting for event (buffered ${events.length})`);
        }
      }
    },
    all(): SseEvent[] {
      return events.slice();
    },
    close(): void {
      ctrl.abort();
      void reader.cancel().catch(() => {});
    },
  };
}

function recordSeqs(event: SseEvent): number[] {
  const data = event.data as { type: string; records?: Array<{ globalSeq: number }> };
  return data.type === 'records' ? (data.records ?? []).map((record) => record.globalSeq) : [];
}

async function ownerTicket(s: TestServer): Promise<string> {
  const res = await s.app.request('/api/auth/stream-ticket', {
    method: 'POST',
    headers: ownerHeaders(),
  });
  expect(res.status).toBe(200);
  return ((await res.json()) as { ticket: string }).ticket;
}

describe('GET /api/oar/sessions/:id/events (stream ticket admission)', () => {
  test('an owner stream ticket opens the events stream without an authorization header', async () => {
    const s = bootServer({ authToken: OWNER_TOKEN });
    disposables.push(() => s.dispose());
    const machineId = insertMachine(s, { name: 'tw-dev' });
    const token = machineToken(s, machineId);
    const sessionId = await createWorkerSession(s, machineId, token);
    await appendRecords(s, sessionId, token, [
      { oarSeq: 0, at: 1, kind: 'assistant', payload: { text: 'ticket' } },
    ]);

    const ticket = await ownerTicket(s);
    const stream = await openEvents(
      s,
      `/api/oar/sessions/${sessionId}/events?afterSeq=0&ticket=${ticket}`,
      {},
    );
    disposables.push(() => stream.close());
    expect(stream.status).toBe(200);
    expect(stream.headers.get('content-type')).toContain('text/event-stream');
    const event = await stream.next((data) => data.type === 'records');
    expect(recordSeqs(event)).toEqual([1]);
  });

  test('a device stream ticket can open the events stream (s96 equal channel rights)', async () => {
    const s = bootServer({ authToken: OWNER_TOKEN });
    disposables.push(() => s.dispose());
    const machineId = insertMachine(s, { name: 'tw-dev' });
    const token = machineToken(s, machineId);
    const sessionId = await createWorkerSession(s, machineId, token);
    const { device } = createPairedDevice(s.db, { teamId: s.team.id, name: 'Phone' });
    const { ticket } = s.ctx.streamTickets.issue({ kind: 'device', deviceId: device.id });

    const stream = await openEvents(
      s,
      `/api/oar/sessions/${sessionId}/events?afterSeq=0&ticket=${ticket}`,
      {},
    );
    disposables.push(() => stream.close());
    expect(stream.status).toBe(200);
  });

  test('the owner bearer still opens the stream with no ticket', async () => {
    const s = bootServer({ authToken: OWNER_TOKEN });
    disposables.push(() => s.dispose());
    const machineId = insertMachine(s, { name: 'tw-dev' });
    const token = machineToken(s, machineId);
    const sessionId = await createWorkerSession(s, machineId, token);

    const stream = await openEvents(s, `/api/oar/sessions/${sessionId}/events?afterSeq=0`);
    disposables.push(() => stream.close());
    expect(stream.status).toBe(200);
  });

  test('a foreign team session stays 404 for an owner ticket', async () => {
    const s = bootServer({ authToken: OWNER_TOKEN });
    disposables.push(() => s.dispose());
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

    const ticket = await ownerTicket(s);
    const res = await s.app.request(`/api/oar/sessions/${foreign.id}/events?ticket=${ticket}`);
    expect(res.status).toBe(404);
    void res.body?.cancel().catch(() => {});
  });

  test('a stream ticket does not admit the machine API', async () => {
    const s = bootServer({ authToken: OWNER_TOKEN });
    disposables.push(() => s.dispose());
    const machineId = insertMachine(s, { name: 'tw-dev' });
    const token = machineToken(s, machineId);
    const sessionId = await createWorkerSession(s, machineId, token);

    const ticket = await ownerTicket(s);
    const res = await s.app.request(
      `/api/machine/oar/sessions/${sessionId}/append?ticket=${ticket}`,
      {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ sessionId, runEpoch: 1, records: [] }),
      },
    );
    expect(res.status).toBe(401);
    expect(await res.json()).toEqual({ error: 'unauthorized' });
  });
});

describe('GET /api/oar/sessions/:id/events (owner OAR session SSE)', () => {
  test('replays durable records in globalSeq order and sets the SSE id', async () => {
    const s = bootServer({ authToken: OWNER_TOKEN });
    disposables.push(() => s.dispose());
    const machineId = insertMachine(s, { name: 'tw-dev' });
    const token = machineToken(s, machineId);
    const sessionId = await createWorkerSession(s, machineId, token);
    await appendRecords(s, sessionId, token, [
      { oarSeq: 0, at: 1, kind: 'assistant', payload: { text: 'a' } },
      { oarSeq: 1, at: 2, kind: 'assistant', payload: { text: 'b' } },
      { oarSeq: 2, at: 3, kind: 'assistant', payload: { text: 'c' } },
    ]);

    const stream = await openEvents(s, `/api/oar/sessions/${sessionId}/events?afterSeq=0`);
    disposables.push(() => stream.close());
    expect(stream.status).toBe(200);
    expect(stream.headers.get('content-type')).toContain('text/event-stream');
    expect(stream.headers.get('x-accel-buffering')).toBe('no');
    const event = await stream.next((data) => data.type === 'records');
    expect(recordSeqs(event)).toEqual([1, 2, 3]);
    expect(event.id).toBe('3');
  });

  test('afterSeq skips earlier records', async () => {
    const s = bootServer({ authToken: OWNER_TOKEN });
    disposables.push(() => s.dispose());
    const machineId = insertMachine(s, { name: 'tw-dev' });
    const token = machineToken(s, machineId);
    const sessionId = await createWorkerSession(s, machineId, token);
    await appendRecords(s, sessionId, token, [
      { oarSeq: 0, at: 1, kind: 'assistant', payload: { text: 'a' } },
      { oarSeq: 1, at: 2, kind: 'assistant', payload: { text: 'b' } },
    ]);

    const stream = await openEvents(s, `/api/oar/sessions/${sessionId}/events?afterSeq=1`);
    disposables.push(() => stream.close());
    const event = await stream.next((data) => data.type === 'records');
    expect(recordSeqs(event)).toEqual([2]);
  });

  test('a live append reaches an open stream', async () => {
    const s = bootServer({ authToken: OWNER_TOKEN });
    disposables.push(() => s.dispose());
    const machineId = insertMachine(s, { name: 'tw-dev' });
    const token = machineToken(s, machineId);
    const sessionId = await createWorkerSession(s, machineId, token);

    const stream = await openEvents(s, `/api/oar/sessions/${sessionId}/events?afterSeq=0`);
    disposables.push(() => stream.close());
    await appendRecords(s, sessionId, token, [
      { oarSeq: 0, at: 1, kind: 'assistant', payload: { text: 'live' } },
    ]);
    const event = await stream.next((data) => data.type === 'records');
    expect(recordSeqs(event)).toEqual([1]);
  });

  test('replay and live append do not duplicate a globalSeq', async () => {
    const s = bootServer({ authToken: OWNER_TOKEN });
    disposables.push(() => s.dispose());
    const machineId = insertMachine(s, { name: 'tw-dev' });
    const token = machineToken(s, machineId);
    const sessionId = await createWorkerSession(s, machineId, token);
    await appendRecords(s, sessionId, token, [
      { oarSeq: 0, at: 1, kind: 'assistant', payload: { text: 'a' } },
      { oarSeq: 1, at: 2, kind: 'assistant', payload: { text: 'b' } },
    ]);

    const stream = await openEvents(s, `/api/oar/sessions/${sessionId}/events?afterSeq=0`);
    disposables.push(() => stream.close());
    await appendRecords(s, sessionId, token, [
      { oarSeq: 2, at: 3, kind: 'assistant', payload: { text: 'c' } },
    ]);
    const seen = new Set<number>();
    for (let attempt = 0; attempt < 5; attempt += 1) {
      try {
        const event = await stream.next((data) => data.type === 'records', 200);
        for (const seq of recordSeqs(event)) {
          expect(seen.has(seq)).toBe(false);
          seen.add(seq);
        }
      } catch {
        break;
      }
    }
    expect([...seen].sort()).toEqual([1, 2, 3]);
  });

  test('foreign and unknown sessions return 404 without leaking existence', async () => {
    const s = bootServer({ authToken: OWNER_TOKEN });
    disposables.push(() => s.dispose());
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

    expect(
      (await s.app.request(`/api/oar/sessions/${foreign.id}/events`, { headers: ownerHeaders() }))
        .status,
    ).toBe(404);
    expect(
      (await s.app.request('/api/oar/sessions/missing-session/events', { headers: ownerHeaders() }))
        .status,
    ).toBe(404);
    expect(
      (await s.app.request('/api/oar/sessions/%21%21%21/events', { headers: ownerHeaders() }))
        .status,
    ).toBe(404);
  });

  test('another session append is not delivered on this stream', async () => {
    const s = bootServer({ authToken: OWNER_TOKEN });
    disposables.push(() => s.dispose());
    const machineId = insertMachine(s, { name: 'tw-dev' });
    const token = machineToken(s, machineId);
    const first = await createWorkerSession(s, machineId, token);
    const second = await oarStreamStoreOf(s.ctx).createSession({
      teamId: s.team.id,
      kind: 'worker',
      runtime: 'antigravity',
      machineId,
    });
    await appendRecords(s, second.id, token, [
      { oarSeq: 0, at: 1, kind: 'assistant', payload: { text: 'other' } },
    ]);

    const stream = await openEvents(s, `/api/oar/sessions/${first}/events?afterSeq=0`);
    disposables.push(() => stream.close());
    await expect(stream.next(() => true, 300)).rejects.toThrow(/timeout/);
  });

  test('replay/live boundary never duplicates a globalSeq (deterministic replay gate)', async () => {
    const s = bootServer({ authToken: OWNER_TOKEN });
    disposables.push(() => s.dispose());
    const machineId = insertMachine(s, { name: 'tw-dev' });
    const token = machineToken(s, machineId);
    const sessionId = await createWorkerSession(s, machineId, token);
    await appendRecords(s, sessionId, token, [
      { oarSeq: 0, at: 1, kind: 'assistant', payload: { text: 'a' } },
    ]);

    const store = oarStreamStoreOf(s.ctx);
    const originalRead = store.read.bind(store);
    let entered!: () => void;
    const enteredPromise = new Promise<void>((resolve) => {
      entered = resolve;
    });
    let release!: () => void;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    let firstRead = true;
    const spy = vi.spyOn(store, 'read').mockImplementation(async (input) => {
      if (firstRead) {
        firstRead = false;
        entered();
        await gate;
      }
      return originalRead(input);
    });
    disposables.push(() => spy.mockRestore());

    const stream = await openEvents(s, `/api/oar/sessions/${sessionId}/events?afterSeq=0`);
    disposables.push(() => stream.close());
    await enteredPromise;
    await appendRecords(s, sessionId, token, [
      { oarSeq: 1, at: 2, kind: 'assistant', payload: { text: 'b' } },
    ]);
    release();

    const received: number[] = [];
    const first = await stream.next((data) => data.type === 'records');
    received.push(...recordSeqs(first));
    for (let attempt = 0; attempt < 3; attempt += 1) {
      try {
        const event = await stream.next((data) => data.type === 'records', 150);
        received.push(...recordSeqs(event));
      } catch {
        break;
      }
    }
    expect(received).toEqual([1, 2]);
  });

  test('requires authenticated caller, allows paired device, and rejects a malformed afterSeq', async () => {
    const s = bootServer({ authToken: OWNER_TOKEN });
    disposables.push(() => s.dispose());
    expect((await s.app.request('/api/oar/sessions/session-1/events')).status).toBe(401);
    const { token: deviceToken } = createPairedDevice(s.db, {
      teamId: s.team.id,
      name: 'Phone',
    });
    expect(
      (
        await s.app.request('/api/oar/sessions/session-1/events', {
          headers: { authorization: `Bearer ${deviceToken}` },
        })
      ).status,
    ).toBe(404);
    const machineId = insertMachine(s, { name: 'tw-dev' });
    const machineTokenValue = machineToken(s, machineId);
    const sessionId = await createWorkerSession(s, machineId, machineTokenValue);
    expect(
      (
        await s.app.request(`/api/oar/sessions/${sessionId}/events?afterSeq=-1`, {
          headers: ownerHeaders(),
        })
      ).status,
    ).toBe(400);
  });

  test('pushes a materialized checkpoint event over SSE when checkpointEveryRecords is reached', async () => {
    const s = bootServer({ authToken: OWNER_TOKEN });
    disposables.push(() => s.dispose());
    const machineId = insertMachine(s, { name: 'tw-dev' });
    const token = machineToken(s, machineId);
    const sessionId = await createWorkerSession(s, machineId, token);
    s.db
      .update(sessionTable)
      .set({ checkpointEveryRecords: 3 })
      .where(eq(sessionTable.id, sessionId))
      .run();

    const stream = await openEvents(s, `/api/oar/sessions/${sessionId}/events?afterSeq=0`);
    disposables.push(() => stream.close());

    await appendRecords(s, sessionId, token, [
      { oarSeq: 0, at: 10, kind: 'assistant', payload: { text: 'one' } },
      { oarSeq: 1, at: 20, kind: 'assistant', payload: { text: 'two' } },
      { oarSeq: 2, at: 30, kind: 'assistant', payload: { text: 'three' } },
    ]);

    const recordsEvent = await stream.next((data) => data.type === 'records');
    expect(recordSeqs(recordsEvent)).toEqual([1, 2, 3]);
    expect(recordsEvent.id).toBe('3');

    const checkpointEvent = await stream.next((data) => data.type === 'checkpoint');
    expect(checkpointEvent.id).toBeUndefined();
    const parsed = streamServerEventSchema.parse(checkpointEvent.data);
    expect(parsed).toMatchObject({
      type: 'checkpoint',
      sessionId,
      checkpoint: {
        sessionId,
        globalSeq: 3,
        viewKind: 'worker',
        state: {
          v: 1,
          viewKind: 'worker',
          foldedThroughSeq: 3,
          recordCount: 3,
          lastRunEpoch: 1,
          lastRecordAt: 30,
        },
      },
    });
  });

  test('pushes explicit machine checkpoint writes over SSE and filters by viewKind', async () => {
    const s = bootServer({ authToken: OWNER_TOKEN });
    disposables.push(() => s.dispose());
    const machineId = insertMachine(s, { name: 'tw-dev' });
    const token = machineToken(s, machineId);
    const sessionId = await createWorkerSession(s, machineId, token);
    await appendRecords(s, sessionId, token, [
      { oarSeq: 0, at: 1, kind: 'assistant', payload: { text: 'a' } },
      { oarSeq: 1, at: 2, kind: 'assistant', payload: { text: 'b' } },
    ]);

    const stream = await openEvents(s, `/api/oar/sessions/${sessionId}/events?afterSeq=2`);
    disposables.push(() => stream.close());

    const coordRes = await s.app.request(`/api/machine/oar/sessions/${sessionId}/checkpoint`, {
      method: 'POST',
      headers: machineHeaders(token),
      body: JSON.stringify({
        sessionId,
        runEpoch: 1,
        globalSeq: 2,
        viewKind: 'coordinator',
        state: { scope: 'coordinator' },
      }),
    });
    expect(coordRes.status).toBe(200);

    const workerRes = await s.app.request(`/api/machine/oar/sessions/${sessionId}/checkpoint`, {
      method: 'POST',
      headers: machineHeaders(token),
      body: JSON.stringify({
        sessionId,
        runEpoch: 1,
        globalSeq: 2,
        viewKind: 'worker',
        state: { scope: 'worker' },
      }),
    });
    expect(workerRes.status).toBe(200);

    const checkpointEvent = await stream.next((data) => data.type === 'checkpoint');
    expect(streamServerEventSchema.parse(checkpointEvent.data)).toMatchObject({
      type: 'checkpoint',
      sessionId,
      checkpoint: {
        sessionId,
        globalSeq: 2,
        viewKind: 'worker',
        state: { scope: 'worker' },
      },
    });
    expect(stream.all()).toEqual([]);
  });

  test('replay/live boundary delivers checkpoint at most once (deterministic replay gate)', async () => {
    const s = bootServer({ authToken: OWNER_TOKEN });
    disposables.push(() => s.dispose());
    const machineId = insertMachine(s, { name: 'tw-dev' });
    const token = machineToken(s, machineId);
    const sessionId = await createWorkerSession(s, machineId, token);
    s.db
      .update(sessionTable)
      .set({ checkpointEveryRecords: 2 })
      .where(eq(sessionTable.id, sessionId))
      .run();
    await appendRecords(s, sessionId, token, [
      { oarSeq: 0, at: 1, kind: 'assistant', payload: { text: 'a' } },
    ]);

    const store = oarStreamStoreOf(s.ctx);
    const originalRead = store.read.bind(store);
    let entered!: () => void;
    const enteredPromise = new Promise<void>((resolve) => {
      entered = resolve;
    });
    let release!: () => void;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    let firstRead = true;
    const spy = vi.spyOn(store, 'read').mockImplementation(async (input) => {
      if (firstRead) {
        firstRead = false;
        entered();
        await gate;
      }
      return originalRead(input);
    });
    disposables.push(() => spy.mockRestore());

    const stream = await openEvents(s, `/api/oar/sessions/${sessionId}/events?afterSeq=0`);
    disposables.push(() => stream.close());
    await enteredPromise;
    await appendRecords(s, sessionId, token, [
      { oarSeq: 1, at: 2, kind: 'assistant', payload: { text: 'b' } },
    ]);
    release();

    const checkpoint = await stream.next((data) => data.type === 'checkpoint');
    expect(streamServerEventSchema.parse(checkpoint.data)).toMatchObject({
      type: 'checkpoint',
      sessionId,
      checkpoint: { globalSeq: 2, viewKind: 'worker' },
    });
    await expect(stream.next((data) => data.type === 'checkpoint', 200)).rejects.toThrow(/timeout/);
  });

  test('replay/live boundary never emits an overwritten same-seq checkpoint after a newer one', async () => {
    const s = bootServer({ authToken: OWNER_TOKEN });
    disposables.push(() => s.dispose());
    const machineId = insertMachine(s, { name: 'tw-dev' });
    const token = machineToken(s, machineId);
    const sessionId = await createWorkerSession(s, machineId, token);
    s.db
      .update(sessionTable)
      .set({ checkpointEveryRecords: 2 })
      .where(eq(sessionTable.id, sessionId))
      .run();
    await appendRecords(s, sessionId, token, [
      { oarSeq: 0, at: 1, kind: 'assistant', payload: { text: 'a' } },
    ]);

    const store = oarStreamStoreOf(s.ctx);
    const originalRead = store.read.bind(store);
    let enteredBeforeRead!: () => void;
    const beforeReadPromise = new Promise<void>((resolve) => {
      enteredBeforeRead = resolve;
    });
    let releaseBeforeRead!: () => void;
    const beforeReadGate = new Promise<void>((resolve) => {
      releaseBeforeRead = resolve;
    });
    let enteredAfterRead!: () => void;
    const afterReadPromise = new Promise<void>((resolve) => {
      enteredAfterRead = resolve;
    });
    let releaseAfterRead!: () => void;
    const afterReadGate = new Promise<void>((resolve) => {
      releaseAfterRead = resolve;
    });

    let firstRead = true;
    const spy = vi.spyOn(store, 'read').mockImplementation(async (input) => {
      if (firstRead) {
        firstRead = false;
        enteredBeforeRead();
        await beforeReadGate;
        const page = await originalRead(input);
        enteredAfterRead();
        await afterReadGate;
        return page;
      }
      return originalRead(input);
    });
    disposables.push(() => spy.mockRestore());

    const stream = await openEvents(s, `/api/oar/sessions/${sessionId}/events?afterSeq=0`);
    disposables.push(() => stream.close());

    await beforeReadPromise;
    await appendRecords(s, sessionId, token, [
      { oarSeq: 1, at: 2, kind: 'assistant', payload: { text: 'b' } },
    ]);
    const c2Res = await s.app.request(`/api/machine/oar/sessions/${sessionId}/checkpoint`, {
      method: 'POST',
      headers: machineHeaders(token),
      body: JSON.stringify({
        sessionId,
        runEpoch: 1,
        globalSeq: 2,
        viewKind: 'worker',
        state: { revision: 'c2' },
      }),
    });
    expect(c2Res.status).toBe(200);
    releaseBeforeRead();

    await afterReadPromise;
    const c3Res = await s.app.request(`/api/machine/oar/sessions/${sessionId}/checkpoint`, {
      method: 'POST',
      headers: machineHeaders(token),
      body: JSON.stringify({
        sessionId,
        runEpoch: 1,
        globalSeq: 2,
        viewKind: 'worker',
        state: { revision: 'c3' },
      }),
    });
    expect(c3Res.status).toBe(200);
    releaseAfterRead();

    const firstCheckpoint = await stream.next((data) => data.type === 'checkpoint');
    expect(streamServerEventSchema.parse(firstCheckpoint.data)).toMatchObject({
      type: 'checkpoint',
      sessionId,
      checkpoint: { globalSeq: 2, viewKind: 'worker', state: { revision: 'c2' } },
    });

    const secondCheckpoint = await stream.next((data) => data.type === 'checkpoint');
    expect(streamServerEventSchema.parse(secondCheckpoint.data)).toMatchObject({
      type: 'checkpoint',
      sessionId,
      checkpoint: { globalSeq: 2, viewKind: 'worker', state: { revision: 'c3' } },
    });

    await expect(stream.next((data) => data.type === 'checkpoint', 200)).rejects.toThrow(/timeout/);
  });

  test('delivers a same-millisecond checkpoint overwrite that arrives after pre-existing replay read', async () => {
    const fixedNow = 1_796_980_000_000;
    const nowSpy = vi.spyOn(Date, 'now').mockReturnValue(fixedNow);
    disposables.push(() => nowSpy.mockRestore());

    const s = bootServer({ authToken: OWNER_TOKEN });
    disposables.push(() => s.dispose());
    const machineId = insertMachine(s, { name: 'tw-dev' });
    const token = machineToken(s, machineId);
    const sessionId = await createWorkerSession(s, machineId, token);
    await appendRecords(s, sessionId, token, [
      { oarSeq: 0, at: 1, kind: 'assistant', payload: { text: 'a' } },
      { oarSeq: 1, at: 2, kind: 'assistant', payload: { text: 'b' } },
    ]);

    const c1Res = await s.app.request(`/api/machine/oar/sessions/${sessionId}/checkpoint`, {
      method: 'POST',
      headers: machineHeaders(token),
      body: JSON.stringify({
        sessionId,
        runEpoch: 1,
        globalSeq: 2,
        viewKind: 'worker',
        state: { revision: 'c1-preexisting' },
      }),
    });
    expect(c1Res.status).toBe(200);

    const store = oarStreamStoreOf(s.ctx);
    const originalRead = store.read.bind(store);
    let enteredAfterRead!: () => void;
    const afterReadPromise = new Promise<void>((resolve) => {
      enteredAfterRead = resolve;
    });
    let releaseAfterRead!: () => void;
    const afterReadGate = new Promise<void>((resolve) => {
      releaseAfterRead = resolve;
    });
    let firstRead = true;
    const readSpy = vi.spyOn(store, 'read').mockImplementation(async (input) => {
      const page = await originalRead(input);
      if (firstRead) {
        firstRead = false;
        enteredAfterRead();
        await afterReadGate;
      }
      return page;
    });
    disposables.push(() => readSpy.mockRestore());

    const stream = await openEvents(s, `/api/oar/sessions/${sessionId}/events?afterSeq=0`);
    disposables.push(() => stream.close());

    await afterReadPromise;
    const c2Res = await s.app.request(`/api/machine/oar/sessions/${sessionId}/checkpoint`, {
      method: 'POST',
      headers: machineHeaders(token),
      body: JSON.stringify({
        sessionId,
        runEpoch: 1,
        globalSeq: 2,
        viewKind: 'worker',
        state: { revision: 'c2-same-ms' },
      }),
    });
    expect(c2Res.status).toBe(200);
    releaseAfterRead();

    const firstCheckpoint = await stream.next((data) => data.type === 'checkpoint');
    expect(streamServerEventSchema.parse(firstCheckpoint.data)).toMatchObject({
      type: 'checkpoint',
      sessionId,
      checkpoint: {
        globalSeq: 2,
        viewKind: 'worker',
        createdAt: fixedNow,
        state: { revision: 'c1-preexisting' },
      },
    });

    const secondCheckpoint = await stream.next((data) => data.type === 'checkpoint');
    expect(streamServerEventSchema.parse(secondCheckpoint.data)).toMatchObject({
      type: 'checkpoint',
      sessionId,
      checkpoint: {
        globalSeq: 2,
        viewKind: 'worker',
        createdAt: fixedNow,
        state: { revision: 'c2-same-ms' },
      },
    });
  });

  test('returns 410 cursor_expired when afterSeq exceeds latestGlobalSeq', async () => {
    const s = bootServer({ authToken: OWNER_TOKEN });
    disposables.push(() => s.dispose());
    const machineId = insertMachine(s, { name: 'tw-dev' });
    const token = machineToken(s, machineId);
    const sessionId = await createWorkerSession(s, machineId, token);

    await appendRecords(s, sessionId, token, [
      { oarSeq: 0, at: 1, kind: 'assistant', payload: { text: 'one' } },
      { oarSeq: 1, at: 2, kind: 'assistant', payload: { text: 'two' } },
      { oarSeq: 2, at: 3, kind: 'assistant', payload: { text: 'three' } },
    ]);

    const res = await s.app.request(`/api/oar/sessions/${sessionId}/events?afterSeq=8`, {
      headers: ownerHeaders(),
    });
    expect(res.status).toBe(410);
    const body = (await res.json()) as {
      error: string;
      afterSeq: number;
      latestGlobalSeq: number;
    };
    expect(body).toEqual({
      error: 'cursor_expired',
      afterSeq: 8,
      latestGlobalSeq: 3,
    });
  });

  test('conversation SSE returns 410 when afterSeq is older than retained window', async () => {
    const s = bootServer({ authToken: OWNER_TOKEN });
    disposables.push(() => s.dispose());
    const chiefRow = ensureChief({ db: s.db, hub: s.hub, user: s.user }, s.team.id);
    const threadId = 'chief-cursor-expired-test';
    const now = Date.now();
    s.db
      .insert(chiefThreadTable)
      .values({
        id: threadId,
        chiefId: chiefRow.id,
        userId: s.user.id,
        teamId: s.team.id,
        title: 'cursor test',
        createdAt: now,
        updatedAt: now,
        sessionId: '',
        sessionOpenedAt: now,
      })
      .run();

    // Publish more events than the retained window (default 200) so cursor 1 expires.
    for (let i = 0; i < 205; i += 1) {
      s.ctx.convHub?.publishTextDelta(threadId, `chunk-${i}`);
    }

    const expired = await s.app.request(`/api/conversations/${threadId}/stream?afterSeq=1`, {
      headers: ownerHeaders(),
    });
    expect(expired.status).toBe(410);

    const ahead = await s.app.request(`/api/conversations/${threadId}/stream?afterSeq=999`, {
      headers: ownerHeaders(),
    });
    expect(ahead.status).toBe(410);

    // A cursor inside the retained window still opens SSE with 200.
    const valid = await openEvents(s, `/api/conversations/${threadId}/stream?afterSeq=204`);
    disposables.push(() => valid.close());
    expect(valid.status).toBe(200);
  });

  test('flushes an immediate keepalive chunk when afterSeq equals latestGlobalSeq and still delivers live appends', async () => {
    const s = bootServer({ authToken: OWNER_TOKEN });
    disposables.push(() => s.dispose());
    const machineId = insertMachine(s, { name: 'tw-dev' });
    const token = machineToken(s, machineId);
    const sessionId = await createWorkerSession(s, machineId, token);

    await appendRecords(s, sessionId, token, [
      { oarSeq: 0, at: 1, kind: 'assistant', payload: { text: 'one' } },
      { oarSeq: 1, at: 2, kind: 'assistant', payload: { text: 'two' } },
    ]);

    const ctrl = new AbortController();
    const startedAt = Date.now();
    const res = await s.app.request(`/api/oar/sessions/${sessionId}/events?afterSeq=2`, {
      headers: ownerHeaders(),
      signal: ctrl.signal,
    });
    expect(res.status).toBe(200);
    expect(res.body).not.toBeNull();
    const reader = res.body!.getReader();
    try {
      const chunk = await Promise.race([
        reader.read(),
        new Promise<never>((_, reject) =>
          setTimeout(() => reject(new Error('SSE initial keepalive timed out after 1000ms')), 1000),
        ),
      ]);
      const elapsedMs = Date.now() - startedAt;
      expect(elapsedMs).toBeLessThan(1000);
      expect(chunk.done).toBe(false);
      const text = new TextDecoder().decode(chunk.value);
      expect(text).toContain('data:');
    } finally {
      ctrl.abort();
      void reader.cancel().catch(() => {});
    }

    const liveStream = await openEvents(s, `/api/oar/sessions/${sessionId}/events?afterSeq=2`);
    disposables.push(() => liveStream.close());
    await appendRecords(s, sessionId, token, [
      { oarSeq: 2, at: 3, kind: 'assistant', payload: { text: 'three' } },
    ]);
    const liveEvent = await liveStream.next((data) => data.type === 'records');
    expect(recordSeqs(liveEvent)).toEqual([3]);
  });
});
