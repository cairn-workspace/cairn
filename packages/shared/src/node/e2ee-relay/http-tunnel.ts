import {
  decodeTunnelFrame,
  encodeTunnelFrame,
  type TunnelFrame,
} from '../../protocol/e2ee-relay/tunnel-protocol.js';
import { NoiseReplayError, type NoiseTransportSession } from './noise-nk.js';

const TUNNEL_CHUNK_BYTES = 48 * 1024;
const TUNNEL_ORIGIN = 'http://cairn.tunnel';

export interface NoiseHttpTunnelOptions {
  onRehandshakeRequired?: (reason: string) => void;
  onRevoked?: (reason: string) => void;
}

type FrameSender = (wireFrame: Uint8Array) => void;

function headersToRecord(headers?: RequestInit['headers']): Record<string, string> {
  const out: Record<string, string> = {};
  if (!headers) return out;
  new Headers(headers).forEach((value, key) => {
    out[key] = value;
  });
  return out;
}

function sendEncrypted(session: NoiseTransportSession, send: FrameSender, frame: TunnelFrame) {
  const frames = session.encryptMessage(encodeTunnelFrame(frame));
  for (const wire of frames) send(wire);
}

interface PendingClientStream {
  resolveResponse: (res: Response) => void;
  rejectResponse: (err: Error) => void;
  headersResolved: boolean;
  controller?: ReadableStreamDefaultController<Uint8Array>;
  closed: boolean;
}

export class NoiseHttpTunnelClient {
  private session: NoiseTransportSession;
  private readonly send: FrameSender;
  private readonly opts: NoiseHttpTunnelOptions;
  private readonly streams = new Map<string, PendingClientStream>();
  private seq = 0;
  private revokedReason: string | null = null;

  constructor(
    session: NoiseTransportSession,
    send: FrameSender,
    opts: NoiseHttpTunnelOptions = {},
  ) {
    this.session = session;
    this.send = send;
    this.opts = opts;
  }

  replaceSession(nextSession: NoiseTransportSession): void {
    this.session = nextSession;
  }

  revoke(reason = 'revoked'): void {
    if (this.revokedReason !== null) return;
    this.revokedReason = reason;
    try {
      sendEncrypted(this.session, this.send, {
        type: 'tunnel_control',
        action: 'revoked',
        reason,
      });
    } catch {}
    this.failAllStreams(new Error(`Noise tunnel revoked: ${reason}`));
    this.opts.onRevoked?.(reason);
  }

  async fetch(path: string, init: RequestInit = {}): Promise<Response> {
    if (this.revokedReason !== null) {
      throw new Error(`Noise tunnel revoked: ${this.revokedReason}`);
    }
    const streamId = `s-${++this.seq}`;
    const method = (init.method ?? 'GET').toUpperCase();
    const headers = headersToRecord(init.headers);
    const bodyBytes = await this.normalizeBody(init.body);
    if (this.revokedReason !== null) {
      throw new Error(`Noise tunnel revoked: ${this.revokedReason}`);
    }
    const hasBody = bodyBytes !== null && bodyBytes.length > 0;

    return new Promise<Response>((resolveResponse, rejectResponse) => {
      const entry: PendingClientStream = {
        resolveResponse,
        rejectResponse,
        headersResolved: false,
        closed: false,
      };
      this.streams.set(streamId, entry);

      const onAbort = () => {
        if (entry.closed) return;
        entry.closed = true;
        this.streams.delete(streamId);
        try {
          sendEncrypted(this.session, this.send, {
            type: 'stream_cancel',
            streamId,
            reason: 'client_abort',
          });
        } catch {}
        const abortErr = new Error('The operation was aborted');
        if (!entry.headersResolved) entry.rejectResponse(abortErr);
        else {
          try {
            entry.controller?.error(abortErr);
          } catch {}
        }
      };

      if (init.signal?.aborted) {
        onAbort();
        return;
      }
      init.signal?.addEventListener('abort', onAbort, { once: true });

      try {
        sendEncrypted(this.session, this.send, {
          type: 'http_req_start',
          streamId,
          method,
          path,
          headers,
          hasBody,
        });
        if (hasBody && bodyBytes !== null) {
          for (let offset = 0; offset < bodyBytes.length; offset += TUNNEL_CHUNK_BYTES) {
            const slice = bodyBytes.subarray(
              offset,
              Math.min(bodyBytes.length, offset + TUNNEL_CHUNK_BYTES),
            );
            const done = offset + slice.length >= bodyBytes.length;
            sendEncrypted(this.session, this.send, {
              type: 'http_req_chunk',
              streamId,
              dataB64: Buffer.from(slice).toString('base64'),
              done,
            });
          }
        }
      } catch (err) {
        this.streams.delete(streamId);
        rejectResponse(err instanceof Error ? err : new Error(String(err)));
      }
    });
  }

  onFrame(wireFrame: Uint8Array): void {
    let plaintext: Uint8Array | null;
    try {
      plaintext = this.session.decryptFrame(wireFrame);
    } catch (err) {
      if (err instanceof NoiseReplayError) {
        this.opts.onRehandshakeRequired?.('replay_error');
        return;
      }
      throw err;
    }
    if (plaintext === null) return;
    const frame = decodeTunnelFrame(plaintext);
    if (frame.type === 'tunnel_control') {
      if (frame.action === 'revoked') {
        const reason = frame.reason ?? 'revoked';
        this.revokedReason = reason;
        this.failAllStreams(new Error(`Noise tunnel revoked: ${reason}`));
        this.opts.onRevoked?.(reason);
      } else {
        this.opts.onRehandshakeRequired?.(frame.reason ?? 'rehandshake_required');
      }
      return;
    }
    const entry = this.streams.get(frame.streamId);
    if (!entry || entry.closed) return;

    if (frame.type === 'http_res_start') {
      entry.headersResolved = true;
      const body = new ReadableStream<Uint8Array>({
        start: (controller) => {
          entry.controller = controller;
        },
        cancel: () => {
          if (entry.closed) return;
          entry.closed = true;
          this.streams.delete(frame.streamId);
          try {
            sendEncrypted(this.session, this.send, {
              type: 'stream_cancel',
              streamId: frame.streamId,
              reason: 'reader_cancel',
            });
          } catch {}
        },
      });
      const res = new Response(frame.status === 204 || frame.status === 304 ? null : body, {
        status: frame.status,
        headers: frame.headers,
      });
      entry.resolveResponse(res);
      if (frame.status === 204 || frame.status === 304) {
        entry.closed = true;
        this.streams.delete(frame.streamId);
      }
      return;
    }

    if (frame.type === 'http_res_chunk') {
      if (frame.dataB64.length > 0) {
        entry.controller?.enqueue(new Uint8Array(Buffer.from(frame.dataB64, 'base64')));
      }
      if (frame.done) {
        entry.closed = true;
        this.streams.delete(frame.streamId);
        try {
          entry.controller?.close();
        } catch {}
      }
      return;
    }

    if (frame.type === 'stream_error') {
      entry.closed = true;
      this.streams.delete(frame.streamId);
      const err = new Error(`${frame.code}: ${frame.message}`);
      if (!entry.headersResolved) entry.rejectResponse(err);
      else {
        try {
          entry.controller?.error(err);
        } catch {}
      }
    }
  }

  private async normalizeBody(body: RequestInit['body']): Promise<Uint8Array | null> {
    if (body === undefined || body === null) return null;
    if (typeof body === 'string') return new TextEncoder().encode(body);
    if (body instanceof Uint8Array) return body;
    if (body instanceof ArrayBuffer) return new Uint8Array(body);
    return new Uint8Array(await new Response(body).arrayBuffer());
  }

  private failAllStreams(err: Error): void {
    for (const [id, entry] of this.streams) {
      entry.closed = true;
      this.streams.delete(id);
      if (!entry.headersResolved) entry.rejectResponse(err);
      else {
        try {
          entry.controller?.error(err);
        } catch {}
      }
    }
  }
}

interface ActiveServerStream {
  method: string;
  path: string;
  headers: Record<string, string>;
  chunks: Uint8Array[];
  abortController: AbortController;
}

export class NoiseHttpTunnelServer {
  private session: NoiseTransportSession;
  private readonly send: FrameSender;
  private readonly handler: (request: Request) => Promise<Response>;
  private readonly opts: NoiseHttpTunnelOptions;
  private readonly streams = new Map<string, ActiveServerStream>();
  private revokedReason: string | null = null;

  constructor(
    session: NoiseTransportSession,
    send: FrameSender,
    handler: (request: Request) => Promise<Response>,
    opts: NoiseHttpTunnelOptions = {},
  ) {
    this.session = session;
    this.send = send;
    this.handler = handler;
    this.opts = opts;
  }

  replaceSession(nextSession: NoiseTransportSession): void {
    this.session = nextSession;
  }

  revoke(reason = 'revoked'): void {
    if (this.revokedReason !== null) return;
    this.revokedReason = reason;
    for (const [id, active] of this.streams) {
      active.abortController.abort();
      this.streams.delete(id);
    }
    try {
      sendEncrypted(this.session, this.send, {
        type: 'tunnel_control',
        action: 'revoked',
        reason,
      });
    } catch {}
    this.opts.onRevoked?.(reason);
  }

  onFrame(wireFrame: Uint8Array): void {
    if (this.revokedReason !== null) return;
    let plaintext: Uint8Array | null;
    try {
      plaintext = this.session.decryptFrame(wireFrame);
    } catch (err) {
      if (err instanceof NoiseReplayError) {
        this.opts.onRehandshakeRequired?.('replay_error');
        return;
      }
      throw err;
    }
    if (plaintext === null) return;
    const frame = decodeTunnelFrame(plaintext);

    if (frame.type === 'stream_cancel') {
      const active = this.streams.get(frame.streamId);
      if (active) {
        active.abortController.abort();
        this.streams.delete(frame.streamId);
      }
      return;
    }

    if (frame.type === 'tunnel_control') {
      if (frame.action === 'revoked') {
        this.revoke(frame.reason ?? 'peer_revoked');
      } else {
        this.opts.onRehandshakeRequired?.(frame.reason ?? 'rehandshake_required');
      }
      return;
    }

    if (frame.type === 'http_req_start') {
      const active: ActiveServerStream = {
        method: frame.method,
        path: frame.path,
        headers: frame.headers,
        chunks: [],
        abortController: new AbortController(),
      };
      this.streams.set(frame.streamId, active);
      if (!frame.hasBody) {
        void this.dispatch(frame.streamId, active, null);
      }
      return;
    }

    if (frame.type === 'http_req_chunk') {
      const active = this.streams.get(frame.streamId);
      if (!active) return;
      if (frame.dataB64.length > 0) {
        active.chunks.push(new Uint8Array(Buffer.from(frame.dataB64, 'base64')));
      }
      if (frame.done) {
        const merged = Buffer.concat(active.chunks);
        active.chunks = [];
        void this.dispatch(frame.streamId, active, new Uint8Array(merged));
      }
    }
  }

  private async dispatch(
    streamId: string,
    active: ActiveServerStream,
    body: Uint8Array | null,
  ): Promise<void> {
    try {
      const url =
        active.path.startsWith('http://') || active.path.startsWith('https://')
          ? active.path
          : `${TUNNEL_ORIGIN}${active.path.startsWith('/') ? '' : '/'}${active.path}`;
      const req = new Request(url, {
        method: active.method,
        headers: active.headers,
        signal: active.abortController.signal,
        ...(body !== null && active.method !== 'GET' && active.method !== 'HEAD'
          ? { body: Buffer.from(body) }
          : {}),
      });
      const res = await this.handler(req);
      if (active.abortController.signal.aborted || this.revokedReason !== null) return;
      sendEncrypted(this.session, this.send, {
        type: 'http_res_start',
        streamId,
        status: res.status,
        headers: headersToRecord(res.headers),
      });
      if (res.status === 204 || res.status === 304 || res.body === null) {
        if (res.status !== 204 && res.status !== 304) {
          sendEncrypted(this.session, this.send, {
            type: 'http_res_chunk',
            streamId,
            dataB64: '',
            done: true,
          });
        }
        return;
      }
      const reader = res.body.getReader();
      for (;;) {
        const { done, value } = await reader.read();
        if (active.abortController.signal.aborted || this.revokedReason !== null) {
          await reader.cancel().catch(() => {});
          return;
        }
        if (done) {
          sendEncrypted(this.session, this.send, {
            type: 'http_res_chunk',
            streamId,
            dataB64: '',
            done: true,
          });
          return;
        }
        for (let offset = 0; offset < value.length; offset += TUNNEL_CHUNK_BYTES) {
          const slice = value.subarray(offset, Math.min(value.length, offset + TUNNEL_CHUNK_BYTES));
          sendEncrypted(this.session, this.send, {
            type: 'http_res_chunk',
            streamId,
            dataB64: Buffer.from(slice).toString('base64'),
            done: false,
          });
        }
      }
    } catch (err) {
      if (active.abortController.signal.aborted || this.revokedReason !== null) return;
      try {
        sendEncrypted(this.session, this.send, {
          type: 'stream_error',
          streamId,
          code: 'handler_error',
          message: err instanceof Error ? err.message : String(err),
        });
      } catch {}
    } finally {
      this.streams.delete(streamId);
    }
  }
}
