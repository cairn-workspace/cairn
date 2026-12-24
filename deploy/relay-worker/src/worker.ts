/**
 * Cairn Blind E2EE Relay (Cloudflare Workers + Durable Objects).
 *
 * Security invariant: This worker forwards opaque Noise_NK_25519_ChaChaPoly_SHA256
 * frames between a paired host and client in a room. It NEVER holds private keys
 * and NEVER inspects or decrypts application plaintext.
 */

export interface RelayEnv {
  RELAY_ROOMS: DurableObjectNamespace;
}

const MAX_FRAME_BYTES = 131_072;
const ROOM_ID_RE = /^[A-Za-z0-9_-]{4,128}$/;

export class RelayRoom {
  private readonly state: DurableObjectState;

  constructor(state: DurableObjectState) {
    this.state = state;
  }

  async fetch(request: Request): Promise<Response> {
    if (request.headers.get('Upgrade')?.toLowerCase() !== 'websocket') {
      return new Response('Expected WebSocket upgrade', { status: 426 });
    }
    const url = new URL(request.url);
    const role = url.searchParams.get('role') === 'host' ? 'host' : 'client';
    const pair = new WebSocketPair();
    const [client, server] = [pair[0], pair[1]];
    this.state.acceptWebSocket(server, [role]);
    return new Response(null, { status: 101, webSocket: client });
  }

  webSocketMessage(ws: WebSocket, message: string | ArrayBuffer): void {
    const size = typeof message === 'string' ? message.length : message.byteLength;
    if (size === 0 || size > MAX_FRAME_BYTES) {
      ws.close(1009, 'Frame exceeds size limit');
      return;
    }
    const tags = this.state.getTags(ws);
    const senderRole = tags[0] ?? 'client';
    const targetRole = senderRole === 'host' ? 'client' : 'host';
    for (const peer of this.state.getWebSockets(targetRole)) {
      if (peer !== ws) {
        try {
          peer.send(message);
        } catch {
          // Peer disconnected; Durable Object runtime will clean up socket.
        }
      }
    }
  }

  webSocketClose(ws: WebSocket, code: number, reason: string): void {
    try {
      ws.close(code, reason);
    } catch {
      // Ignore already-closed sockets.
    }
  }
}

export default {
  async fetch(request: Request, env: RelayEnv): Promise<Response> {
    const url = new URL(request.url);
    if (url.pathname === '/health') {
      return Response.json({ ok: true, protocol: 'Noise_NK_25519_ChaChaPoly_SHA256' });
    }
    const match = /^\/v1\/rooms\/([A-Za-z0-9_-]{4,128})$/.exec(url.pathname);
    const roomId = match?.[1];
    if (!roomId || !ROOM_ID_RE.test(roomId)) {
      return new Response('Not found', { status: 404 });
    }
    const id = env.RELAY_ROOMS.idFromName(roomId);
    return env.RELAY_ROOMS.get(id).fetch(request);
  },
};
