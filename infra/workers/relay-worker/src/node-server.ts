import { createHash } from 'node:crypto';
import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http';
import type { Duplex } from 'node:stream';
import {
  type RelayRole,
  readBearerToken,
  signRelayToken,
  timingSafeEqual,
  verifyRelayToken,
} from './auth.ts';

export interface NodeRelayEnv {
  LOCATION_HINT?: string;
  RELAY_REGISTRATION_KEY?: string;
  RELAY_TOKEN_SECRET?: string;
  RESUME_GRACE_S?: string;
  RELAY_TOKEN_TTL_S?: string;
}

interface BufferedFrame {
  opcode: 1 | 2;
  payload: Buffer;
  enqueuedAt: number;
}

interface PeerSocket {
  role: RelayRole;
  socket: Duplex;
  closed: boolean;
  send: (opcode: 1 | 2, payload: Buffer) => boolean;
  close: (code: number, reason: string) => void;
}

const WS_MAGIC = '258EAFA5-E914-47DA-95CA-C5AB0DC85B11';
const MAX_FRAME_BYTES = 131_072;
const MAX_BUFFERED_FRAMES = 64;
const MAX_BUFFERED_BYTES = 1_048_576;
const MAX_PEER_BUFFERED_BYTES = 524_288;
const DEFAULT_RESUME_GRACE_S = 30;
const DEFAULT_TOKEN_TTL_S = 3_600;
const ROOM_ID_RE = /^[A-Za-z0-9_-]{4,128}$/;

function parsePositiveInt(raw: string | undefined, fallback: number): number {
  if (!raw) return fallback;
  const parsed = Number.parseInt(raw, 10);
  return Number.isFinite(parsed) && parsed > 0 ? parsed : fallback;
}

function encodeWsFrame(opcode: number, payload: Buffer): Buffer {
  const len = payload.length;
  let header: Buffer;
  if (len < 126) {
    header = Buffer.alloc(2);
    header[0] = 0x80 | opcode;
    header[1] = len;
  } else if (len < 65_536) {
    header = Buffer.alloc(4);
    header[0] = 0x80 | opcode;
    header[1] = 126;
    header.writeUInt16BE(len, 2);
  } else {
    header = Buffer.alloc(10);
    header[0] = 0x80 | opcode;
    header[1] = 127;
    header.writeBigUInt64BE(BigInt(len), 2);
  }
  return Buffer.concat([header, payload]);
}

function encodeCloseFrame(code: number, reason: string): Buffer {
  const reasonBuf = Buffer.from(reason, 'utf8').subarray(0, 123);
  const body = Buffer.alloc(2 + reasonBuf.length);
  body.writeUInt16BE(code, 0);
  reasonBuf.copy(body, 2);
  return encodeWsFrame(0x8, body);
}

class NodeRelayRoom {
  private readonly peers: Record<RelayRole, Set<PeerSocket>> = {
    host: new Set(),
    client: new Set(),
  };
  private readonly buffers: Record<RelayRole, BufferedFrame[]> = {
    host: [],
    client: [],
  };
  private readonly bufferedBytes: Record<RelayRole, number> = {
    host: 0,
    client: 0,
  };
  private readonly resumeGraceMs: number;

  constructor(resumeGraceMs: number) {
    this.resumeGraceMs = resumeGraceMs;
  }

  private pruneExpired(role: RelayRole): void {
    const cutoff = Date.now() - this.resumeGraceMs;
    const queue = this.buffers[role];
    while (queue.length > 0 && (queue[0]?.enqueuedAt ?? 0) < cutoff) {
      const dropped = queue.shift();
      if (dropped) this.bufferedBytes[role] -= dropped.payload.length;
    }
  }

  private enqueue(role: RelayRole, opcode: 1 | 2, payload: Buffer): void {
    this.pruneExpired(role);
    const queue = this.buffers[role];
    queue.push({ opcode, payload: Buffer.from(payload), enqueuedAt: Date.now() });
    this.bufferedBytes[role] += payload.length;
    while (queue.length > MAX_BUFFERED_FRAMES || this.bufferedBytes[role] > MAX_BUFFERED_BYTES) {
      const dropped = queue.shift();
      if (!dropped) break;
      this.bufferedBytes[role] -= dropped.payload.length;
    }
  }

  addPeer(peer: PeerSocket): void {
    this.peers[peer.role].add(peer);
    this.pruneExpired(peer.role);
    const queue = this.buffers[peer.role];
    while (queue.length > 0 && !peer.closed) {
      const next = queue[0];
      if (!next) break;
      if (!peer.send(next.opcode, next.payload)) return;
      queue.shift();
      this.bufferedBytes[peer.role] -= next.payload.length;
    }
  }

  removePeer(peer: PeerSocket): void {
    this.peers[peer.role].delete(peer);
  }

  relayMessage(sender: PeerSocket, opcode: 1 | 2, payload: Buffer): void {
    if (payload.length === 0 || payload.length > MAX_FRAME_BYTES) {
      sender.close(1009, 'Frame exceeds size limit');
      return;
    }
    const targetRole: RelayRole = sender.role === 'host' ? 'client' : 'host';
    const targets = [...this.peers[targetRole]].filter((p) => !p.closed && p !== sender);
    if (targets.length === 0) {
      this.enqueue(targetRole, opcode, payload);
      return;
    }
    let delivered = false;
    for (const peer of targets) {
      if (peer.send(opcode, payload)) {
        delivered = true;
      }
    }
    if (!delivered) {
      this.enqueue(targetRole, opcode, payload);
    }
  }
}

function writeJson(res: ServerResponse, status: number, body: unknown): void {
  const payload = JSON.stringify(body);
  res.writeHead(status, {
    'content-type': 'application/json; charset=utf-8',
    'cache-control': 'no-store',
  });
  res.end(payload);
}

function readJsonBody(req: IncomingMessage, maxBytes = 16_384): Promise<unknown> {
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = [];
    let total = 0;
    req.on('data', (chunk: Buffer) => {
      total += chunk.length;
      if (total > maxBytes) {
        req.destroy();
        reject(new Error('Body too large'));
        return;
      }
      chunks.push(chunk);
    });
    req.on('end', () => {
      try {
        resolve(JSON.parse(Buffer.concat(chunks).toString('utf8')));
      } catch (err) {
        reject(err);
      }
    });
    req.on('error', reject);
  });
}

function rejectUpgrade(socket: Duplex, status: number, message: string): void {
  socket.write(
    `HTTP/1.1 ${status} ${message}\r\nConnection: close\r\nContent-Type: text/plain\r\nContent-Length: ${Buffer.byteLength(message)}\r\n\r\n${message}`,
  );
  socket.destroy();
}

function toWebRequestHeaders(req: IncomingMessage): Request {
  const headers = new Headers();
  for (const [k, v] of Object.entries(req.headers)) {
    if (typeof v === 'string') headers.set(k, v);
    else if (Array.isArray(v)) headers.set(k, v.join(', '));
  }
  const host = req.headers.host ?? 'localhost';
  return new Request(`http://${host}${req.url ?? '/'}`, { headers });
}

export function createNodeRelayServer(env: NodeRelayEnv = process.env): Server {
  const resumeGraceSeconds = parsePositiveInt(env.RESUME_GRACE_S, DEFAULT_RESUME_GRACE_S);
  const resumeGraceMs = resumeGraceSeconds * 1000;
  const tokenTtlMs = parsePositiveInt(env.RELAY_TOKEN_TTL_S, DEFAULT_TOKEN_TTL_S) * 1000;
  const rooms = new Map<string, NodeRelayRoom>();

  const getRoom = (roomId: string): NodeRelayRoom => {
    let room = rooms.get(roomId);
    if (!room) {
      room = new NodeRelayRoom(resumeGraceMs);
      rooms.set(roomId, room);
    }
    return room;
  };

  const server = createServer(async (req, res) => {
    const url = new URL(req.url ?? '/', `http://${req.headers.host ?? 'localhost'}`);
    if (url.pathname === '/health' && req.method === 'GET') {
      writeJson(res, 200, {
        ok: true,
        runtime: 'node',
        protocol: 'Noise_NK_25519_ChaChaPoly_SHA256',
        authRequired: Boolean(env.RELAY_TOKEN_SECRET),
        locationHint: env.LOCATION_HINT ?? 'auto',
        resumeGraceSeconds,
      });
      return;
    }

    if (url.pathname === '/v1/register' && req.method === 'POST') {
      if (!env.RELAY_REGISTRATION_KEY || !env.RELAY_TOKEN_SECRET) {
        writeJson(res, 503, { error: 'Registration disabled' });
        return;
      }
      const enc = new TextEncoder();
      const provided = readBearerToken(toWebRequestHeaders(req)) ?? '';
      if (!timingSafeEqual(enc.encode(provided), enc.encode(env.RELAY_REGISTRATION_KEY))) {
        res.writeHead(401, { 'content-type': 'text/plain' });
        res.end('Unauthorized');
        return;
      }
      let body: { roomId?: string; role?: string };
      try {
        body = (await readJsonBody(req)) as { roomId?: string; role?: string };
      } catch {
        res.writeHead(400, { 'content-type': 'text/plain' });
        res.end('Invalid JSON body');
        return;
      }
      const roomId = body.roomId?.trim() ?? '';
      const role: RelayRole = body.role === 'host' ? 'host' : 'client';
      if (roomId !== '*' && !ROOM_ID_RE.test(roomId)) {
        res.writeHead(400, { 'content-type': 'text/plain' });
        res.end('Invalid roomId');
        return;
      }
      const exp = Date.now() + tokenTtlMs;
      const token = await signRelayToken({ roomId, role, exp }, env.RELAY_TOKEN_SECRET);
      writeJson(res, 200, { token, roomId, role, expiresAt: new Date(exp).toISOString() });
      return;
    }

    res.writeHead(404, { 'content-type': 'text/plain' });
    res.end('Not found');
  });

  server.on('upgrade', async (req: IncomingMessage, socket: Duplex, head: Buffer) => {
    const url = new URL(req.url ?? '/', `http://${req.headers.host ?? 'localhost'}`);
    const match = /^\/v1\/rooms\/([A-Za-z0-9_-]{4,128})$/.exec(url.pathname);
    const roomId = match?.[1];
    if (!roomId || !ROOM_ID_RE.test(roomId)) {
      rejectUpgrade(socket, 404, 'Not Found');
      return;
    }
    const role: RelayRole = url.searchParams.get('role') === 'host' ? 'host' : 'client';
    if (env.RELAY_TOKEN_SECRET) {
      const token =
        readBearerToken(toWebRequestHeaders(req)) ?? url.searchParams.get('token');
      const ok = await verifyRelayToken(token, env.RELAY_TOKEN_SECRET, roomId, role);
      if (!ok) {
        rejectUpgrade(socket, 401, 'Unauthorized');
        return;
      }
    }
    const key = req.headers['sec-websocket-key'];
    if (typeof key !== 'string' || req.headers.upgrade?.toLowerCase() !== 'websocket') {
      rejectUpgrade(socket, 400, 'Bad Request');
      return;
    }
    const accept = createHash('sha1').update(`${key}${WS_MAGIC}`).digest('base64');
    socket.write(
      `HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Accept: ${accept}\r\n\r\n`,
    );

    const room = getRoom(roomId);
    const peer: PeerSocket = {
      role,
      socket,
      closed: false,
      send(opcode, payload) {
        if (peer.closed || socket.destroyed) return false;
        const buffered = (socket as { writableLength?: number }).writableLength ?? 0;
        if (buffered > MAX_PEER_BUFFERED_BYTES) {
          peer.close(1013, 'Peer backpressure limit exceeded');
          return false;
        }
        try {
          socket.write(encodeWsFrame(opcode, payload));
          return true;
        } catch {
          return false;
        }
      },
      close(code, reason) {
        if (peer.closed) return;
        peer.closed = true;
        room.removePeer(peer);
        if (!socket.destroyed) {
          try {
            socket.end(encodeCloseFrame(code, reason));
          } catch {
            socket.destroy();
          }
        }
      },
    };

    room.addPeer(peer);

    let rx = Buffer.from(head);
    const cleanup = () => {
      if (!peer.closed) {
        peer.closed = true;
        room.removePeer(peer);
      }
    };
    socket.on('close', cleanup);
    socket.on('end', cleanup);
    socket.on('error', cleanup);

    const drainFrames = () => {
      while (rx.length >= 2) {
        const b0 = rx[0] ?? 0;
        const b1 = rx[1] ?? 0;
        const opcode = b0 & 0x0f;
        const masked = (b1 & 0x80) !== 0;
        let payloadLen = b1 & 0x7f;
        let offset = 2;
        if (payloadLen === 126) {
          if (rx.length < 4) return;
          payloadLen = rx.readUInt16BE(2);
          offset = 4;
        } else if (payloadLen === 127) {
          if (rx.length < 10) return;
          const bigLen = rx.readBigUInt64BE(2);
          if (bigLen > BigInt(MAX_FRAME_BYTES)) {
            peer.close(1009, 'Frame exceeds size limit');
            return;
          }
          payloadLen = Number(bigLen);
          offset = 10;
        }
        if (payloadLen > MAX_FRAME_BYTES) {
          peer.close(1009, 'Frame exceeds size limit');
          return;
        }
        const maskLen = masked ? 4 : 0;
        const totalFrameLen = offset + maskLen + payloadLen;
        if (rx.length < totalFrameLen) return;
        const mask = masked ? rx.subarray(offset, offset + 4) : null;
        const rawPayload = rx.subarray(offset + maskLen, totalFrameLen);
        rx = rx.subarray(totalFrameLen);

        const payload = Buffer.from(rawPayload);
        if (mask) {
          for (let i = 0; i < payload.length; i += 1) {
            payload[i] = (payload[i] ?? 0) ^ (mask[i % 4] ?? 0);
          }
        }

        if (opcode === 0x8) {
          peer.close(1000, 'Normal closure');
          return;
        }
        if (opcode === 0x9) {
          if (!socket.destroyed) socket.write(encodeWsFrame(0x0a, payload));
          continue;
        }
        if (opcode === 0x1 || opcode === 0x2) {
          room.relayMessage(peer, opcode, payload);
        }
      }
    };

    if (rx.length > 0) drainFrames();
    socket.on('data', (chunk: Buffer) => {
      rx = Buffer.concat([rx, chunk]);
      drainFrames();
    });
  });

  return server;
}

if (
  process.argv[1] &&
  import.meta.url === new URL(`file://${process.argv[1]}`).href
) {
  const port = parsePositiveInt(process.env.PORT, 8787);
  const host = process.env.HOST ?? '0.0.0.0';
  const server = createNodeRelayServer(process.env);
  server.listen(port, host, () => {
    console.log(`[cairn-relay] listening on http://${host}:${port}`);
  });
}
