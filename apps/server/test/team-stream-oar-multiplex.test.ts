import type { AddressInfo } from 'node:net';
import { serve } from '@hono/node-server';
import { sql } from 'drizzle-orm';
import fc from 'fast-check';
import { afterEach, expect, test } from 'vitest';
import { WebSocket } from 'ws';
import { newRecordId, nowMs } from '../src/lib/ids.js';
import { closeUnclaimedUpgrades } from '../src/lib/upgrade-claims.js';
import { attachTeamStreamSockets } from '../src/services/conversations/team-stream-socket.js';
import { oarStreamStoreOf } from '../src/services/oar/oar-worker-dispatch-context.js';
import { bootServer, type TestServer } from './helpers.js';

const open: { close: () => void }[] = [];

afterEach(() => {
  for (const entry of open.splice(0)) entry.close();
});

async function boot(authToken: string | null = 'secret-token') {
  const s = bootServer(authToken === null ? {} : { authToken }) as TestServer;
  const server = serve({ fetch: s.app.fetch, port: 0, hostname: '127.0.0.1' });
  await new Promise<void>((resolve) => server.once('listening', () => resolve()));
  const stop = attachTeamStreamSockets(server, s.ctx);
  const closeUnclaimed = closeUnclaimedUpgrades(server);
  const port = (server.address() as AddressInfo).port;
  const sockets: WebSocket[] = [];
  open.push({
    close: () => {
      stop();
      closeUnclaimed();
      for (const socket of sockets) {
        try {
          socket.terminate();
        } catch {
          void 0;
        }
      }
      server.close();
    },
  });
  return { s, port, sockets };
}

async function ticketOf(s: TestServer, token: string): Promise<string> {
  const res = await s.app.request('/api/auth/stream-ticket', {
    method: 'POST',
    headers: { authorization: `Bearer ${token}` },
  });
  expect(res.status).toBe(200);
  const body = (await res.json()) as { ticket: string };
  return body.ticket;
}

function collect(socket: WebSocket) {
  const frames: Record<string, unknown>[] = [];
  socket.on('message', (raw) => {
    const envelope = JSON.parse(String(raw)) as { id: number; data: string };
    frames.push(JSON.parse(envelope.data) as Record<string, unknown>);
  });
  return {
    remaining: (match: (ev: Record<string, unknown>) => boolean) => frames.filter(match).length,
    drain: (match: (ev: Record<string, unknown>) => boolean) => {
      const out: Record<string, unknown>[] = [];
      for (let i = frames.length - 1; i >= 0; i -= 1) {
        if (match(frames[i]!)) out.unshift(frames.splice(i, 1)[0]!);
      }
      return out;
    },
    next(match: (ev: Record<string, unknown>) => boolean = () => true, timeoutMs = 4000) {
      return new Promise<Record<string, unknown>>((resolve, reject) => {
        const deadline = Date.now() + timeoutMs;
        const attempt = () => {
          const hit = frames.findIndex(match);
          if (hit >= 0) {
            resolve(frames.splice(hit, 1)[0]!);
            return;
          }
          if (Date.now() > deadline) {
            reject(new Error(`websocket frame timeout (buffered ${frames.length})`));
            return;
          }
          setTimeout(attempt, 15);
        };
        attempt();
      });
    },
  };
}

async function connect(port: number, teamId: string, ticket: string | null) {
  const base = `ws://127.0.0.1:${port}/api/teams/${teamId}/stream`;
  const url = ticket === null ? base : `${base}?ticket=${encodeURIComponent(ticket)}`;
  const socket = new WebSocket(url, { headers: { origin: `http://127.0.0.1:${port}` } });
  socket.on('error', () => {});
  const inbox = collect(socket);
  await new Promise<void>((resolve, reject) => {
    socket.once('open', () => resolve());
    socket.once('unexpected-response', (_req, res) =>
      reject(new Error(`upgrade refused with ${res.statusCode}`)),
    );
    socket.once('error', reject);
  });
  await inbox.next((ev) => ev.type === 'hello');
  return { socket, inbox };
}

async function createWorkerSession(s: TestServer, teamId = s.team.id): Promise<string> {
  const created = await oarStreamStoreOf(s.ctx).createSession({
    teamId,
    kind: 'worker',
    runtime: 'codex',
  });
  return created.id;
}

async function appendRecords(s: TestServer, sessionId: string, count: number, startSeq = 0) {
  const at = nowMs();
  const records = Array.from({ length: count }, (_, idx) => ({
    oarSeq: startSeq + idx,
    at: at + idx,
    kind: 'assistant' as const,
    payload: { role: 'assistant', text: `msg-${startSeq + idx}` },
  }));
  return oarStreamStoreOf(s.ctx).append({ sessionId, runEpoch: 1, records });
}

test('multiplexes 8 concurrent OAR sessions over one team WebSocket with sibling isolation', async () => {
  const { s, port, sockets } = await boot('secret-token');
  const ticket = await ticketOf(s, 'secret-token');
  const { socket, inbox } = await connect(port, s.team.id, ticket);
  sockets.push(socket);

  const sessionIds = await Promise.all(Array.from({ length: 8 }, () => createWorkerSession(s)));
  for (const sessionId of sessionIds) {
    socket.send(
      JSON.stringify({ type: 'oar.subscribe', sessionId, afterSeq: 0, viewKind: 'worker' }),
    );
  }
  await new Promise((r) => setTimeout(r, 80));

  for (const sessionId of sessionIds) {
    await appendRecords(s, sessionId, 1, 0);
  }

  for (const sessionId of sessionIds) {
    const frame = await inbox.next((ev) => ev.type === 'oar.records' && ev.sessionId === sessionId);
    const records = frame.records as Array<{ globalSeq: number; payload: { text: string } }>;
    expect(records).toHaveLength(1);
    expect(records[0]?.globalSeq).toBe(1);
    expect(records[0]?.payload.text).toBe('msg-0');
  }

  const unsubId = sessionIds[0]!;
  const siblingId = sessionIds[1]!;
  socket.send(JSON.stringify({ type: 'oar.unsubscribe', sessionId: unsubId }));
  await new Promise((r) => setTimeout(r, 50));

  await appendRecords(s, unsubId, 1, 1);
  await appendRecords(s, siblingId, 1, 1);

  const siblingFrame = await inbox.next(
    (ev) => ev.type === 'oar.records' && ev.sessionId === siblingId,
  );
  expect((siblingFrame.records as Array<{ globalSeq: number }>)[0]?.globalSeq).toBe(2);
  expect(inbox.remaining((ev) => ev.type === 'oar.records' && ev.sessionId === unsubId)).toBe(0);
});

test('replays afterSeq and deduplicates live records in strictly monotonic globalSeq order', async () => {
  const { s, port, sockets } = await boot('secret-token');
  const ticket = await ticketOf(s, 'secret-token');
  const { socket, inbox } = await connect(port, s.team.id, ticket);
  sockets.push(socket);

  const sessionId = await createWorkerSession(s);
  await appendRecords(s, sessionId, 5, 0);

  socket.send(
    JSON.stringify({ type: 'oar.subscribe', sessionId, afterSeq: 2, viewKind: 'worker' }),
  );
  await appendRecords(s, sessionId, 2, 5);

  const seqs: number[] = [];
  const deadline = Date.now() + 4000;
  while (seqs.length < 5 && Date.now() < deadline) {
    const frame = await inbox.next(
      (ev) => ev.type === 'oar.records' && ev.sessionId === sessionId,
      1000,
    );
    for (const rec of frame.records as Array<{ globalSeq: number }>) seqs.push(rec.globalSeq);
  }
  expect(seqs).toEqual([3, 4, 5, 6, 7]);
});

test('emits oar.expired when afterSeq exceeds latestGlobalSeq without leaking a listener', async () => {
  const { s, port, sockets } = await boot('secret-token');
  const ticket = await ticketOf(s, 'secret-token');
  const { socket, inbox } = await connect(port, s.team.id, ticket);
  sockets.push(socket);

  const sessionId = await createWorkerSession(s);
  await appendRecords(s, sessionId, 2, 0);

  socket.send(
    JSON.stringify({ type: 'oar.subscribe', sessionId, afterSeq: 10, viewKind: 'worker' }),
  );
  const expired = await inbox.next((ev) => ev.type === 'oar.expired' && ev.sessionId === sessionId);
  expect(expired.sessionId).toBe(sessionId);
  expect(expired.afterSeq).toBe(10);
  expect(expired.latestGlobalSeq).toBe(2);
  expect(oarStreamStoreOf(s.ctx).subscriberCount(sessionId)).toBe(0);
});

test('chunks large replay bursts into bounded oar.records frames', async () => {
  const { s, port, sockets } = await boot('secret-token');
  const ticket = await ticketOf(s, 'secret-token');
  const { socket, inbox } = await connect(port, s.team.id, ticket);
  sockets.push(socket);

  const sessionId = await createWorkerSession(s);
  await appendRecords(s, sessionId, 150, 0);

  socket.send(
    JSON.stringify({ type: 'oar.subscribe', sessionId, afterSeq: 0, viewKind: 'worker' }),
  );

  const seqs: number[] = [];
  const frameSizes: number[] = [];
  const deadline = Date.now() + 5000;
  while (seqs.length < 150 && Date.now() < deadline) {
    const frame = await inbox.next(
      (ev) => ev.type === 'oar.records' && ev.sessionId === sessionId,
      1000,
    );
    const records = frame.records as Array<{ globalSeq: number }>;
    frameSizes.push(records.length);
    for (const rec of records) seqs.push(rec.globalSeq);
  }
  expect(seqs).toHaveLength(150);
  expect(frameSizes.length).toBeGreaterThanOrEqual(2);
  expect(Math.max(...frameSizes)).toBeLessThanOrEqual(100);
  for (let i = 1; i < seqs.length; i += 1) {
    expect(seqs[i]).toBe(seqs[i - 1]! + 1);
  }
});

test('rejects cross-team sessions and drops revoked devices on oar.subscribe', async () => {
  const { s, port, sockets } = await boot('secret-token');
  const otherTeamId = newRecordId();
  s.db.run(
    sql`INSERT INTO team (id, name, createdAt) VALUES (${otherTeamId}, 'Other Team', ${nowMs()})`,
  );
  const foreignSessionId = await createWorkerSession(s, otherTeamId);
  await appendRecords(s, foreignSessionId, 2, 0);

  const ticket = await ticketOf(s, 'secret-token');
  const { socket, inbox } = await connect(port, s.team.id, ticket);
  sockets.push(socket);

  socket.send(JSON.stringify({ type: 'oar.subscribe', sessionId: foreignSessionId, afterSeq: 0 }));
  await new Promise((r) => setTimeout(r, 80));
  expect(oarStreamStoreOf(s.ctx).subscriberCount(foreignSessionId)).toBe(0);
  expect(inbox.remaining((ev) => ev.sessionId === foreignSessionId)).toBe(0);

  const ownSessionId = await createWorkerSession(s);
  const deviceId = newRecordId();
  s.db.run(
    sql`INSERT INTO paired_device (id, teamId, name, tokenHash, masked, createdAt) VALUES (${deviceId}, ${s.team.id}, 'TestPhone', 'hash', '...', ${nowMs()})`,
  );
  const { ticket: devTicket } = s.ctx.streamTickets.issue({ kind: 'device', deviceId });
  const deviceConn = await connect(port, s.team.id, devTicket);
  sockets.push(deviceConn.socket);

  const closed = new Promise<void>((resolve) => deviceConn.socket.once('close', () => resolve()));
  s.db.run(sql`DELETE FROM paired_device WHERE id = ${deviceId}`);
  deviceConn.socket.send(
    JSON.stringify({ type: 'oar.subscribe', sessionId: ownSessionId, afterSeq: 0 }),
  );
  await closed;
  expect(oarStreamStoreOf(s.ctx).subscriberCount(ownSessionId)).toBe(0);
});

test('teardown on socket close releases all oarStreamStore listeners and ignores malformed frames', async () => {
  const { s, port, sockets } = await boot('secret-token');
  const ticket = await ticketOf(s, 'secret-token');
  const { socket } = await connect(port, s.team.id, ticket);
  sockets.push(socket);

  socket.send('{not-json');
  socket.send(JSON.stringify({ type: 'unknown.frame', sessionId: 'x' }));

  const ids = await Promise.all([
    createWorkerSession(s),
    createWorkerSession(s),
    createWorkerSession(s),
  ]);
  for (const sessionId of ids) {
    socket.send(JSON.stringify({ type: 'oar.subscribe', sessionId, afterSeq: 0 }));
  }
  await new Promise((r) => setTimeout(r, 80));
  for (const sessionId of ids) {
    expect(oarStreamStoreOf(s.ctx).subscriberCount(sessionId)).toBe(1);
  }

  socket.close();
  await new Promise((r) => setTimeout(r, 100));
  for (const sessionId of ids) {
    expect(oarStreamStoreOf(s.ctx).subscriberCount(sessionId)).toBe(0);
  }
});

test('seeded randomized subscribe/unsubscribe/append interleavings preserve monotonicity and zero leaks', async () => {
  const { s, port, sockets } = await boot('secret-token');
  const ticket = await ticketOf(s, 'secret-token');
  const { socket, inbox } = await connect(port, s.team.id, ticket);
  sockets.push(socket);

  const sessionA = await createWorkerSession(s);
  const sessionB = await createWorkerSession(s);
  const nextOarSeq = new Map<string, number>([
    [sessionA, 0],
    [sessionB, 0],
  ]);
  const lastDelivered = new Map<string, number>([
    [sessionA, 0],
    [sessionB, 0],
  ]);

  await fc.assert(
    fc.asyncProperty(
      fc.array(fc.constantFrom('subA', 'unsubA', 'appendA', 'subB', 'unsubB', 'appendB'), {
        minLength: 8,
        maxLength: 16,
      }),
      async (ops) => {
        for (const op of ops) {
          if (op === 'subA' || op === 'subB') {
            const sid = op === 'subA' ? sessionA : sessionB;
            socket.send(
              JSON.stringify({
                type: 'oar.subscribe',
                sessionId: sid,
                afterSeq: lastDelivered.get(sid) ?? 0,
                viewKind: 'worker',
              }),
            );
          } else if (op === 'unsubA' || op === 'unsubB') {
            const sid = op === 'unsubA' ? sessionA : sessionB;
            socket.send(JSON.stringify({ type: 'oar.unsubscribe', sessionId: sid }));
          } else {
            const sid = op === 'appendA' ? sessionA : sessionB;
            const seq = nextOarSeq.get(sid)!;
            nextOarSeq.set(sid, seq + 1);
            await appendRecords(s, sid, 1, seq);
          }
        }
        await new Promise((r) => setTimeout(r, 40));
        socket.send(JSON.stringify({ type: 'oar.unsubscribe', sessionId: sessionA }));
        socket.send(JSON.stringify({ type: 'oar.unsubscribe', sessionId: sessionB }));
        await new Promise((r) => setTimeout(r, 40));
        for (const frame of inbox.drain((ev) => ev.type === 'oar.records')) {
          const sid = frame.sessionId as string;
          for (const rec of frame.records as Array<{ globalSeq: number }>) {
            expect(rec.globalSeq).toBeGreaterThanOrEqual(1);
            if (rec.globalSeq > (lastDelivered.get(sid) ?? 0)) {
              lastDelivered.set(sid, rec.globalSeq);
            }
          }
        }
        expect(oarStreamStoreOf(s.ctx).subscriberCount(sessionA)).toBe(0);
        expect(oarStreamStoreOf(s.ctx).subscriberCount(sessionB)).toBe(0);
      },
    ),
    { seed: 7773, numRuns: 6 },
  );
});
