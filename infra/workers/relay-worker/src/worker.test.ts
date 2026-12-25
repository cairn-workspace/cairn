import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import worker, {
  RelayRoom,
  resolveLocationHint,
  signRelayToken,
  verifyRelayToken,
} from './worker.ts';

class FakeSocket {
  sent: Array<string | ArrayBuffer> = [];
  closed: { code: number; reason: string } | null = null;
  bufferedAmount = 0;

  send(data: string | ArrayBuffer): void {
    this.sent.push(data);
  }

  close(code = 1000, reason = ''): void {
    this.closed = { code, reason };
  }
}

class FakeState {
  private sockets = new Map<FakeSocket, string[]>();

  acceptWebSocket(ws: FakeSocket, tags: string[] = []): void {
    this.sockets.set(ws, tags);
  }

  getTags(ws: FakeSocket): string[] {
    return this.sockets.get(ws) ?? [];
  }

  getWebSockets(tag?: string): FakeSocket[] {
    const out: FakeSocket[] = [];
    for (const [ws, tags] of this.sockets.entries()) {
      if (ws.closed !== null) continue;
      if (tag === undefined || tags.includes(tag)) out.push(ws);
    }
    return out;
  }

  remove(ws: FakeSocket): void {
    this.sockets.delete(ws);
  }
}

describe('relay-worker hardening', () => {
  it('resolves nearest-region locationHint from auto continent or explicit env override', () => {
    const euReq = new Request('https://relay.example.com/v1/rooms/room-1234');
    Object.defineProperty(euReq, 'cf', { value: { continent: 'EU' } });
    assert.equal(resolveLocationHint(euReq, { LOCATION_HINT: 'auto' }), 'weur');

    const apReq = new Request('https://relay.example.com/v1/rooms/room-1234');
    Object.defineProperty(apReq, 'cf', { value: { continent: 'AS' } });
    assert.equal(resolveLocationHint(apReq, { LOCATION_HINT: 'auto' }), 'apac');

    const explicitReq = new Request('https://relay.example.com/v1/rooms/room-1234');
    assert.equal(resolveLocationHint(explicitReq, { LOCATION_HINT: 'enam' }), 'enam');
    assert.equal(resolveLocationHint(explicitReq, { LOCATION_HINT: 'off' }), undefined);
  });

  it('signs and verifies room-scoped HMAC relay tokens and rejects tampered or expired tokens', async () => {
    const secret = 'test-relay-secret-32-bytes-minimum';
    const now = 1_700_000_000_000;
    const token = await signRelayToken(
      { roomId: 'room_alpha', role: 'host', exp: now + 60_000 },
      secret,
    );
    assert.equal(await verifyRelayToken(token, secret, 'room_alpha', 'host', now), true);
    assert.equal(await verifyRelayToken(token, secret, 'room_other', 'host', now), false);
    assert.equal(await verifyRelayToken(token, secret, 'room_alpha', 'client', now), false);
    assert.equal(await verifyRelayToken(token, secret, 'room_alpha', 'host', now + 61_000), false);
    assert.equal(await verifyRelayToken(`${token}x`, secret, 'room_alpha', 'host', now), false);
  });

  it('enforces registration key on /v1/register and signed token auth on /v1/rooms/:id', async () => {
    const seenHints: Array<string | undefined> = [];
    const env = {
      RELAY_REGISTRATION_KEY: 'reg-key-123',
      RELAY_TOKEN_SECRET: 'token-secret-456',
      LOCATION_HINT: 'apac',
      RESUME_GRACE_S: '20',
      RELAY_ROOMS: {
        idFromName: (name: string) => name,
        get: (_id: unknown, opts?: { locationHint?: string }) => {
          seenHints.push(opts?.locationHint);
          return {
            fetch: async () => new Response('upgraded', { status: 200 }),
          };
        },
      },
    };

    const badReg = await worker.fetch(
      new Request('https://relay.example.com/v1/register', {
        method: 'POST',
        headers: { 'content-type': 'application/json', authorization: 'Bearer wrong' },
        body: JSON.stringify({ roomId: 'room_demo', role: 'host' }),
      }),
      env as never,
    );
    assert.equal(badReg.status, 401);

    const okReg = await worker.fetch(
      new Request('https://relay.example.com/v1/register', {
        method: 'POST',
        headers: { 'content-type': 'application/json', authorization: 'Bearer reg-key-123' },
        body: JSON.stringify({ roomId: 'room_demo', role: 'host' }),
      }),
      env as never,
    );
    assert.equal(okReg.status, 200);
    const issued = (await okReg.json()) as { token: string; roomId: string; role: string };
    assert.equal(issued.roomId, 'room_demo');
    assert.equal(issued.role, 'host');

    const unauthRoom = await worker.fetch(
      new Request('https://relay.example.com/v1/rooms/room_demo?role=host'),
      env as never,
    );
    assert.equal(unauthRoom.status, 401);

    const authRoom = await worker.fetch(
      new Request(
        `https://relay.example.com/v1/rooms/room_demo?role=host&token=${encodeURIComponent(issued.token)}`,
      ),
      env as never,
    );
    assert.equal(authRoom.status, 200);
    assert.deepEqual(seenHints, ['apac']);
  });

  it('buffers frames during reconnect grace window and closes stalled peers on backpressure', () => {
    const state = new FakeState();
    let clock = 10_000;
    const room = new RelayRoom(
      state as never,
      { RESUME_GRACE_S: '10' } as never,
      () => clock,
    );

    const hostWs = new FakeSocket();
    state.acceptWebSocket(hostWs, ['host']);

    room.webSocketMessage(hostWs as never, 'frame-1');
    clock += 5_000;
    room.webSocketMessage(hostWs as never, 'frame-2');

    const clientWs = new FakeSocket();
    state.acceptWebSocket(clientWs, ['client']);
    room.flushBufferedForRole(clientWs as never, 'client');
    assert.deepEqual(clientWs.sent, ['frame-1', 'frame-2']);

    clientWs.bufferedAmount = 1_000_000;
    room.webSocketMessage(hostWs as never, 'frame-3');
    assert.equal(clientWs.closed?.code, 1013);
  });
});
