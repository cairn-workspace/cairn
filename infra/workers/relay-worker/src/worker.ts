import {
  type DurableObjectLocationHint,
  parsePositiveInt,
  type RelayRole,
  readBearerToken,
  resolveLocationHint,
  signRelayToken,
  timingSafeEqual,
  verifyRelayToken,
} from './auth.ts';

export { resolveLocationHint, signRelayToken, verifyRelayToken };
export type { DurableObjectLocationHint, RelayRole, RelayTokenPayload } from './auth.ts';

export interface RelayEnv {
  RELAY_ROOMS: DurableObjectNamespace;
  LOCATION_HINT?: string;
  RELAY_REGISTRATION_KEY?: string;
  RELAY_TOKEN_SECRET?: string;
  RESUME_GRACE_S?: string;
  RELAY_TOKEN_TTL_S?: string;
}

interface BufferedFrame {
  payload: string | ArrayBuffer;
  bytes: number;
  enqueuedAt: number;
}

const MAX_FRAME_BYTES = 131_072;
const MAX_PEERS_PER_ROOM = 16;
const MAX_BUFFERED_FRAMES = 64;
const MAX_BUFFERED_BYTES = 1_048_576;
const MAX_PEER_BUFFERED_BYTES = 524_288;
const DEFAULT_RESUME_GRACE_S = 30;
const DEFAULT_TOKEN_TTL_S = 3_600;
const ROOM_ID_RE = /^[A-Za-z0-9_-]{4,128}$/;

function getRoomStub(
  env: RelayEnv,
  id: DurableObjectId,
  locationHint: DurableObjectLocationHint | undefined,
): DurableObjectStub {
  if (!locationHint) return env.RELAY_ROOMS.get(id);
  try {
    return env.RELAY_ROOMS.get(id, { locationHint });
  } catch {
    return env.RELAY_ROOMS.get(id);
  }
}

export class RelayRoom {
  private readonly state: DurableObjectState;
  private readonly resumeGraceMs: number;
  private readonly now: () => number;
  private readonly buffers: Record<RelayRole, BufferedFrame[]> = { host: [], client: [] };
  private readonly bufferedBytes: Record<RelayRole, number> = { host: 0, client: 0 };

  constructor(
    state: DurableObjectState,
    env?: Pick<RelayEnv, 'RESUME_GRACE_S'>,
    now: () => number = () => Date.now(),
  ) {
    this.state = state;
    this.resumeGraceMs = parsePositiveInt(env?.RESUME_GRACE_S, DEFAULT_RESUME_GRACE_S) * 1000;
    this.now = now;
  }

  private pruneExpired(role: RelayRole): void {
    const cutoff = this.now() - this.resumeGraceMs;
    const queue = this.buffers[role];
    while (queue.length > 0 && (queue[0]?.enqueuedAt ?? 0) < cutoff) {
      const dropped = queue.shift();
      if (dropped) this.bufferedBytes[role] -= dropped.bytes;
    }
  }

  private enqueue(role: RelayRole, payload: string | ArrayBuffer, bytes: number): void {
    this.pruneExpired(role);
    const queue = this.buffers[role];
    queue.push({ payload, bytes, enqueuedAt: this.now() });
    this.bufferedBytes[role] += bytes;
    while (queue.length > MAX_BUFFERED_FRAMES || this.bufferedBytes[role] > MAX_BUFFERED_BYTES) {
      const dropped = queue.shift();
      if (!dropped) break;
      this.bufferedBytes[role] -= dropped.bytes;
    }
  }

  flushBufferedForRole(ws: WebSocket, role: RelayRole): void {
    this.pruneExpired(role);
    const queue = this.buffers[role];
    while (queue.length > 0) {
      const next = queue[0];
      if (!next) break;
      if ((ws.bufferedAmount ?? 0) > MAX_PEER_BUFFERED_BYTES) {
        ws.close(1013, 'Peer backpressure limit exceeded');
        return;
      }
      try {
        ws.send(next.payload);
        queue.shift();
        this.bufferedBytes[role] -= next.bytes;
      } catch {
        return;
      }
    }
  }

  async fetch(request: Request): Promise<Response> {
    if (request.headers.get('Upgrade')?.toLowerCase() !== 'websocket') {
      return new Response('Expected WebSocket upgrade', { status: 426 });
    }
    if (this.state.getWebSockets().length >= MAX_PEERS_PER_ROOM) {
      return new Response('Room peer limit exceeded', { status: 429 });
    }
    const url = new URL(request.url);
    const role: RelayRole = url.searchParams.get('role') === 'host' ? 'host' : 'client';
    const pair = new WebSocketPair();
    const [client, server] = [pair[0], pair[1]];
    this.state.acceptWebSocket(server, [role]);
    this.flushBufferedForRole(server, role);
    return new Response(null, { status: 101, webSocket: client });
  }

  webSocketMessage(ws: WebSocket, message: string | ArrayBuffer): void {
    const size = typeof message === 'string' ? message.length : message.byteLength;
    if (size === 0 || size > MAX_FRAME_BYTES) {
      ws.close(1009, 'Frame exceeds size limit');
      return;
    }
    const tags = this.state.getTags(ws);
    const senderRole: RelayRole = tags[0] === 'host' ? 'host' : 'client';
    const targetRole: RelayRole = senderRole === 'host' ? 'client' : 'host';
    const peers = this.state.getWebSockets(targetRole).filter((peer) => peer !== ws);
    if (peers.length === 0) {
      this.enqueue(targetRole, message, size);
      return;
    }
    let delivered = false;
    for (const peer of peers) {
      if ((peer.bufferedAmount ?? 0) > MAX_PEER_BUFFERED_BYTES) {
        peer.close(1013, 'Peer backpressure limit exceeded');
        continue;
      }
      try {
        peer.send(message);
        delivered = true;
      } catch {
        continue;
      }
    }
    if (!delivered) {
      this.enqueue(targetRole, message, size);
    }
  }

  webSocketClose(ws: WebSocket, code: number, reason: string): void {
    try {
      ws.close(code, reason);
    } catch {
      return;
    }
  }
}

export default {
  async fetch(request: Request, env: RelayEnv): Promise<Response> {
    const url = new URL(request.url);
    if (url.pathname === '/' || url.pathname === '/health') {
      return Response.json({
        ok: true,
        service: 'cairn-e2ee-relay',
        protocol: 'Noise_NK_25519_ChaChaPoly_SHA256',
        authRequired: Boolean(env.RELAY_TOKEN_SECRET),
        locationHint: env.LOCATION_HINT ?? 'auto',
        resumeGraceSeconds: parsePositiveInt(env.RESUME_GRACE_S, DEFAULT_RESUME_GRACE_S),
        limits: {
          maxFrameBytes: MAX_FRAME_BYTES,
          maxPeersPerRoom: MAX_PEERS_PER_ROOM,
        },
      });
    }
    if (url.pathname === '/v1/register' && request.method === 'POST') {
      if (!env.RELAY_REGISTRATION_KEY || !env.RELAY_TOKEN_SECRET) {
        return Response.json({ error: 'Registration disabled' }, { status: 503 });
      }
      const enc = new TextEncoder();
      const provided = readBearerToken(request) ?? '';
      if (!timingSafeEqual(enc.encode(provided), enc.encode(env.RELAY_REGISTRATION_KEY))) {
        return new Response('Unauthorized', { status: 401 });
      }
      let body: { roomId?: string; role?: string };
      try {
        body = (await request.json()) as { roomId?: string; role?: string };
      } catch {
        return new Response('Invalid JSON body', { status: 400 });
      }
      const roomId = body.roomId?.trim() ?? '';
      const role: RelayRole = body.role === 'host' ? 'host' : 'client';
      if (roomId !== '*' && !ROOM_ID_RE.test(roomId)) {
        return new Response('Invalid roomId', { status: 400 });
      }
      const ttlMs = parsePositiveInt(env.RELAY_TOKEN_TTL_S, DEFAULT_TOKEN_TTL_S) * 1000;
      const exp = Date.now() + ttlMs;
      const token = await signRelayToken({ roomId, role, exp }, env.RELAY_TOKEN_SECRET);
      return Response.json({ token, roomId, role, expiresAt: new Date(exp).toISOString() });
    }
    const match = /^\/v1\/rooms\/([A-Za-z0-9_-]{4,128})$/.exec(url.pathname);
    const roomId = match?.[1];
    if (!roomId || !ROOM_ID_RE.test(roomId)) {
      return new Response('Not found', { status: 404 });
    }
    const role: RelayRole = url.searchParams.get('role') === 'host' ? 'host' : 'client';
    if (env.RELAY_TOKEN_SECRET) {
      const token = readBearerToken(request) ?? url.searchParams.get('token');
      const ok = await verifyRelayToken(token, env.RELAY_TOKEN_SECRET, roomId, role);
      if (!ok) {
        return new Response('Unauthorized', { status: 401 });
      }
    }
    const id = env.RELAY_ROOMS.idFromName(roomId);
    const locationHint = resolveLocationHint(request, env);
    return getRoomStub(env, id, locationHint).fetch(request);
  },
};
