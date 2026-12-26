import assert from 'node:assert/strict';
import type { AddressInfo } from 'node:net';
import { describe, it } from 'vitest';
import { createNodeRelayServer } from './node-server.ts';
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

  it('serves service identity and limits on / and /health', async () => {
    const env = { LOCATION_HINT: 'auto', RESUME_GRACE_S: '30', RELAY_ROOMS: {} };
    for (const path of ['/', '/health']) {
      const res = await worker.fetch(new Request(`https://relay.cairne.org${path}`), env as never);
      assert.equal(res.status, 200);
      const body = (await res.json()) as {
        ok: boolean;
        service: string;
        limits: { maxFrameBytes: number; maxPeersPerRoom: number };
      };
      assert.equal(body.ok, true);
      assert.equal(body.service, 'cairn-e2ee-relay');
      assert.equal(body.limits.maxPeersPerRoom, 16);
      assert.equal(body.limits.maxFrameBytes, 131_072);
    }
  });

  it('rejects WebSocket upgrade with 429 once a room reaches MAX_PEERS_PER_ROOM', async () => {
    const state = new FakeState();
    for (let i = 0; i < 16; i += 1) {
      state.acceptWebSocket(new FakeSocket(), [i % 2 === 0 ? 'host' : 'client']);
    }
    const room = new RelayRoom(state as never);
    const res = await room.fetch(
      new Request('https://relay.cairne.org/v1/rooms/full-room?role=client', {
        headers: { Upgrade: 'websocket' },
      }),
    );
    assert.equal(res.status, 429);
  });
});

describe('standalone Node relay server', () => {
  it('serves /health, enforces /v1/register + token auth, relays frames, and buffers during reconnect grace', async () => {
    const server = createNodeRelayServer({
      RELAY_REGISTRATION_KEY: 'node-reg-key',
      RELAY_TOKEN_SECRET: 'node-token-secret',
      RESUME_GRACE_S: '20',
      LOCATION_HINT: 'auto',
    });
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    const { port } = server.address() as AddressInfo;
    const baseHttp = `http://127.0.0.1:${port}`;
    const baseWs = `ws://127.0.0.1:${port}`;

    try {
      const health = (await (await fetch(`${baseHttp}/health`)).json()) as {
        ok: boolean;
        runtime: string;
        authRequired: boolean;
      };
      assert.equal(health.ok, true);
      assert.equal(health.runtime, 'node');
      assert.equal(health.authRequired, true);

      const unauthReg = await fetch(`${baseHttp}/v1/register`, {
        method: 'POST',
        headers: { 'content-type': 'application/json', authorization: 'Bearer wrong' },
        body: JSON.stringify({ roomId: 'room_node1', role: 'host' }),
      });
      assert.equal(unauthReg.status, 401);

      const issue = async (role: 'host' | 'client') => {
        const res = await fetch(`${baseHttp}/v1/register`, {
          method: 'POST',
          headers: { 'content-type': 'application/json', authorization: 'Bearer node-reg-key' },
          body: JSON.stringify({ roomId: 'room_node1', role }),
        });
        assert.equal(res.status, 200);
        return ((await res.json()) as { token: string }).token;
      };

      const hostToken = await issue('host');
      const clientToken = await issue('client');

      const hostWs = new WebSocket(
        `${baseWs}/v1/rooms/room_node1?role=host&token=${encodeURIComponent(hostToken)}`,
      );
      await new Promise<void>((resolve, reject) => {
        hostWs.addEventListener('open', () => resolve(), { once: true });
        hostWs.addEventListener('error', (e) => reject(e), { once: true });
      });

      hostWs.send('buffered-while-offline');
      await new Promise((r) => setTimeout(r, 30));

      const clientWs = new WebSocket(
        `${baseWs}/v1/rooms/room_node1?role=client&token=${encodeURIComponent(clientToken)}`,
      );
      const firstClientMsg = await new Promise<string>((resolve, reject) => {
        clientWs.addEventListener('message', (ev) => resolve(String(ev.data)), { once: true });
        clientWs.addEventListener('error', (e) => reject(e), { once: true });
      });
      assert.equal(firstClientMsg, 'buffered-while-offline');

      const hostEcho = new Promise<string>((resolve) => {
        hostWs.addEventListener('message', (ev) => resolve(String(ev.data)), { once: true });
      });
      clientWs.send('client-reply');
      assert.equal(await hostEcho, 'client-reply');

      hostWs.close();
      clientWs.close();
    } finally {
      server.closeAllConnections?.();
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  });
});
