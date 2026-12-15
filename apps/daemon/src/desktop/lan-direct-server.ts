import { createHash, timingSafeEqual } from 'node:crypto';
import { EventEmitter } from 'node:events';
import { createServer as createHttpServer, type IncomingMessage, type Server } from 'node:http';
import { createServer as createTcpServer, type Socket as TcpSocket } from 'node:net';
import { hostname, type NetworkInterfaceInfo, networkInterfaces } from 'node:os';
import type { Duplex } from 'node:stream';
import { TLSSocket } from 'node:tls';
import { LAN_DIRECT_PROTOCOL_PREFIX, type LanDirectAdvertised } from '@cairn/shared';
import type { ComputerScreenConnection } from '../browser/agent-browser-stream.js';
import {
  buildLanDirectTlsContexts,
  type LanDirectTlsMaterial,
  provisionLanDirectTls,
} from './lan-direct-tls.js';

const WS_GUID = '258EAFA5-E914-47DA-95CA-C5AB0DC85B11';
const CHANNEL_PATH_RE = /^\/cairn-lan-screen\/([A-Za-z0-9_-]{1,128})$/;
const DEFAULT_CHANNEL_TTL_MS = 120_000;

export interface LanDirectSocket extends EventEmitter {
  readonly open: boolean;
  send(data: Buffer | Uint8Array | string): void;
  close(code?: number): void;
}

export interface RegisteredLanChannel {
  readonly id: string;
  readonly token: string;
  readonly expiresAt?: number | string;
  readonly openStream?: () => Promise<ComputerScreenConnection>;
  readonly onConnected?: (socket: LanDirectSocket) => void;
}

interface PendingChannel extends RegisteredLanChannel {
  readonly expiresAtMs: number;
  consumed: boolean;
}

export function isPrivateLanIpv4(address: string): boolean {
  const parts = address.split('.').map((part) => Number.parseInt(part, 10));
  if (parts.length !== 4 || parts.some((n) => !Number.isInteger(n) || n < 0 || n > 255)) {
    return false;
  }
  const [a, b] = parts;
  if (a === 10) return true;
  if (a === 172 && b !== undefined && b >= 16 && b <= 31) return true;
  if (a === 192 && b === 168) return true;
  return false;
}

export function discoverLanDirectHosts(options?: {
  readonly interfaces?: NodeJS.Dict<NetworkInterfaceInfo[]>;
  readonly hostname?: string;
}): string[] {
  const ifaces = options?.interfaces ?? networkInterfaces();
  const hosts = new Set<string>();
  for (const entries of Object.values(ifaces)) {
    if (!entries) continue;
    for (const entry of entries) {
      if (entry.internal) continue;
      if (entry.family === 'IPv4' && isPrivateLanIpv4(entry.address)) {
        hosts.add(entry.address);
      }
    }
  }
  const host = (options?.hostname ?? hostname()).trim();
  if (host.length > 0 && host !== 'localhost') {
    const mdns = host.endsWith('.local') ? host : `${host}.local`;
    if (/^[A-Za-z0-9.-]+$/.test(mdns)) {
      hosts.add(mdns);
    }
  }
  return [...hosts];
}

function extractDirectToken(req: IncomingMessage): { token: string | null; wantsBinary: boolean } {
  const raw = req.headers['sec-websocket-protocol'];
  const list = (Array.isArray(raw) ? raw.join(',') : (raw ?? ''))
    .split(',')
    .map((part) => part.trim())
    .filter(Boolean);
  let token: string | null = null;
  let wantsBinary = false;
  for (const proto of list) {
    if (proto === 'binary') {
      wantsBinary = true;
    } else if (proto.startsWith(LAN_DIRECT_PROTOCOL_PREFIX)) {
      token = proto.slice(LAN_DIRECT_PROTOCOL_PREFIX.length);
    }
  }
  return { token, wantsBinary };
}

function tokensEqual(a: string, b: string): boolean {
  const bufA = Buffer.from(a, 'utf8');
  const bufB = Buffer.from(b, 'utf8');
  if (bufA.length !== bufB.length) return false;
  return timingSafeEqual(bufA, bufB);
}

function encodeWsFrame(opcode: number, payload: Buffer): Buffer {
  const len = payload.length;
  let header: Buffer;
  if (len < 126) {
    header = Buffer.allocUnsafe(2);
    header[0] = 0x80 | (opcode & 0x0f);
    header[1] = len;
  } else if (len < 65536) {
    header = Buffer.allocUnsafe(4);
    header[0] = 0x80 | (opcode & 0x0f);
    header[1] = 126;
    header.writeUInt16BE(len, 2);
  } else {
    header = Buffer.allocUnsafe(10);
    header[0] = 0x80 | (opcode & 0x0f);
    header[1] = 127;
    header.writeBigUInt64BE(BigInt(len), 2);
  }
  return Buffer.concat([header, payload]);
}

class MinimalWsConnection extends EventEmitter implements LanDirectSocket {
  private readonly socket: Duplex;
  private buffer: Buffer = Buffer.alloc(0);
  private closed = false;

  constructor(socket: Duplex, head: Buffer) {
    super();
    this.socket = socket;
    this.socket.on('data', (chunk: Buffer) => this.onData(chunk));
    this.socket.on('close', () => this.finish());
    this.socket.on('end', () => this.finish());
    this.socket.on('error', (err) => {
      if (!this.closed) this.emit('error', err);
      this.finish();
    });
    if (head.length > 0) this.onData(head);
  }

  get open(): boolean {
    return !this.closed && !this.socket.destroyed;
  }

  send(data: Buffer | Uint8Array | string): void {
    if (!this.open) return;
    const isText = typeof data === 'string';
    const payload = isText ? Buffer.from(data, 'utf8') : Buffer.from(data);
    this.socket.write(encodeWsFrame(isText ? 0x01 : 0x02, payload));
  }

  close(code = 1000): void {
    if (this.closed) return;
    const payload = Buffer.allocUnsafe(2);
    payload.writeUInt16BE(code, 0);
    try {
      this.socket.write(encodeWsFrame(0x08, payload));
    } catch {
      this.socket.destroy();
    }
    this.socket.end();
    this.finish();
  }

  private finish(): void {
    if (this.closed) return;
    this.closed = true;
    this.emit('close');
  }

  private onData(chunk: Buffer): void {
    this.buffer = this.buffer.length === 0 ? chunk : Buffer.concat([this.buffer, chunk]);
    while (this.buffer.length >= 2) {
      const b0 = this.buffer[0] ?? 0;
      const b1 = this.buffer[1] ?? 0;
      const opcode = b0 & 0x0f;
      const masked = (b1 & 0x80) !== 0;
      let payloadLen = b1 & 0x7f;
      let offset = 2;

      if (payloadLen === 126) {
        if (this.buffer.length < 4) return;
        payloadLen = this.buffer.readUInt16BE(2);
        offset = 4;
      } else if (payloadLen === 127) {
        if (this.buffer.length < 10) return;
        payloadLen = Number(this.buffer.readBigUInt64BE(2));
        offset = 10;
      }

      const maskLen = masked ? 4 : 0;
      if (this.buffer.length < offset + maskLen + payloadLen) return;

      const payload = Buffer.allocUnsafe(payloadLen);
      if (masked) {
        const mask = this.buffer.subarray(offset, offset + 4);
        offset += 4;
        for (let i = 0; i < payloadLen; i += 1) {
          payload[i] = (this.buffer[offset + i] ?? 0) ^ (mask[i % 4] ?? 0);
        }
      } else {
        this.buffer.copy(payload, 0, offset, offset + payloadLen);
      }
      this.buffer = this.buffer.subarray(offset + payloadLen);

      if (opcode === 0x08) {
        this.close(1000);
        return;
      }
      if (opcode === 0x09) {
        if (this.open) this.socket.write(encodeWsFrame(0x0a, payload));
        continue;
      }
      if (opcode === 0x0a) continue;
      if (opcode === 0x01 || opcode === 0x02 || opcode === 0x00) {
        this.emit('message', payload);
      }
    }
  }
}

export interface LanDirectServer {
  readonly port: number;
  advertised(): LanDirectAdvertised | undefined;
  registerChannel(channel: RegisteredLanChannel): void;
  revokeChannel(id: string): void;
  close(): Promise<void>;
}

export interface StartLanDirectServerOptions {
  readonly bindHost?: string;
  readonly port?: number;
  readonly hosts?: string[];
  readonly tls?: LanDirectTlsMaterial | false;
  readonly tlsCacheDir?: string;
  readonly disableTailscaleTls?: boolean;
  readonly onTlsUpdated?: () => void;
}

export async function startLanDirectServer(
  options: StartLanDirectServerOptions = {},
): Promise<LanDirectServer> {
  const channels = new Map<string, PendingChannel>();
  const activeSockets = new Set<MinimalWsConnection>();
  const initialHosts = options.hosts ?? discoverLanDirectHosts();

  let tlsMaterial: LanDirectTlsMaterial | null = null;
  let tlsContexts: ReturnType<typeof buildLanDirectTlsContexts> | null = null;
  let tailscaleDnsName: string | undefined;

  const applyTlsMaterial = (material: LanDirectTlsMaterial) => {
    tlsMaterial = material;
    tlsContexts = buildLanDirectTlsContexts(material);
    tailscaleDnsName =
      material.tailscaleDnsName !== undefined && material.tailscaleCert !== undefined
        ? material.tailscaleDnsName
        : undefined;
  };

  if (options.tls !== false) {
    if (options.tls !== undefined) {
      applyTlsMaterial(options.tls);
    } else {
      const provisioned = await provisionLanDirectTls({
        hosts: initialHosts,
        ...(options.tlsCacheDir !== undefined ? { cacheDir: options.tlsCacheDir } : {}),
        ...(options.disableTailscaleTls !== undefined
          ? { disableTailscale: options.disableTailscaleTls }
          : {}),
        onTailscaleTlsReady: (updated) => {
          applyTlsMaterial(updated);
          options.onTlsUpdated?.();
        },
      }).catch(() => null);
      if (provisioned !== null) {
        applyTlsMaterial(provisioned);
      }
    }
  }

  const rejectUpgrade = (socket: Duplex, status: number, text: string) => {
    try {
      socket.write(`HTTP/1.1 ${status} ${text}\r\nConnection: close\r\n\r\n`);
    } catch {
      socket.destroy();
    }
    socket.destroy();
  };

  const server: Server = createHttpServer((_req, res) => {
    res.writeHead(404);
    res.end();
  });

  server.on('upgrade', (req, socket, head) => {
    const rawPath = (req.url ?? '').split('?')[0] ?? '';
    const match = CHANNEL_PATH_RE.exec(rawPath);
    const channelId = match?.[1];
    if (!channelId) {
      rejectUpgrade(socket, 404, 'Not Found');
      return;
    }
    const pending = channels.get(channelId);
    if (!pending || pending.consumed || Date.now() >= pending.expiresAtMs) {
      channels.delete(channelId);
      rejectUpgrade(socket, 404, 'Not Found');
      return;
    }
    const { token, wantsBinary } = extractDirectToken(req);
    if (!token || !tokensEqual(token, pending.token)) {
      rejectUpgrade(socket, 401, 'Unauthorized');
      return;
    }
    const wsKey = req.headers['sec-websocket-key'];
    if (typeof wsKey !== 'string' || wsKey.length === 0) {
      rejectUpgrade(socket, 400, 'Bad Request');
      return;
    }
    pending.consumed = true;
    channels.delete(channelId);

    const accept = createHash('sha1').update(`${wsKey}${WS_GUID}`).digest('base64');
    const headers = [
      'HTTP/1.1 101 Switching Protocols',
      'Upgrade: websocket',
      'Connection: Upgrade',
      `Sec-WebSocket-Accept: ${accept}`,
    ];
    if (wantsBinary) headers.push('Sec-WebSocket-Protocol: binary');
    socket.write(`${headers.join('\r\n')}\r\n\r\n`);

    const ws = new MinimalWsConnection(socket, head);
    activeSockets.add(ws);
    ws.once('close', () => activeSockets.delete(ws));
    pending.onConnected?.(ws);

    if (pending.openStream) {
      void pending
        .openStream()
        .then((conn) => {
          if (!ws.open) {
            void conn.close();
            return;
          }
          const closeAll = () => {
            ws.close();
            void conn.close();
          };
          conn.stream.on('data', (chunk: Buffer | string) => {
            if (ws.open) {
              ws.send(typeof chunk === 'string' ? Buffer.from(chunk, 'utf8') : chunk);
            }
          });
          conn.stream.once('end', closeAll);
          conn.stream.once('close', closeAll);
          conn.stream.once('error', closeAll);
          ws.on('message', (data: Buffer) => {
            conn.stream.write(data);
          });
          ws.once('close', () => {
            void conn.close();
          });
          ws.once('error', () => {
            void conn.close();
          });
        })
        .catch(() => {
          ws.close(1011);
        });
    }
  });

  const tcpServer = createTcpServer((rawSocket: TcpSocket) => {
    let dispatched = false;
    const onError = () => {
      if (!rawSocket.destroyed) rawSocket.destroy();
    };
    rawSocket.on('error', onError);
    const onReadable = () => {
      if (dispatched) return;
      const first = rawSocket.read(1) as Buffer | null;
      if (first === null) return;
      dispatched = true;
      rawSocket.off('readable', onReadable);
      rawSocket.unshift(first);
      if (first[0] === 0x16 && tlsContexts !== null) {
        const tlsSocket = new TLSSocket(rawSocket, {
          isServer: true,
          secureContext: tlsContexts.defaultContext,
          SNICallback: tlsContexts.sniCallback,
        });
        tlsSocket.on('error', () => {
          if (!tlsSocket.destroyed) tlsSocket.destroy();
        });
        server.emit('connection', tlsSocket);
      } else {
        server.emit('connection', rawSocket);
      }
    };
    rawSocket.on('readable', onReadable);
  });

  await new Promise<void>((resolve, reject) => {
    tcpServer.once('error', reject);
    tcpServer.listen(options.port ?? 0, options.bindHost ?? '0.0.0.0', () => {
      tcpServer.off('error', reject);
      resolve();
    });
  });

  const addr = tcpServer.address();
  if (!addr || typeof addr === 'string') {
    throw new Error('LAN direct server failed to bind a TCP port');
  }
  const boundPort = addr.port;
  const fixedHosts = options.hosts;

  return {
    port: boundPort,
    advertised(): LanDirectAdvertised | undefined {
      const discovered = fixedHosts ?? discoverLanDirectHosts();
      const ordered =
        tailscaleDnsName !== undefined
          ? [tailscaleDnsName, ...discovered.filter((h) => h !== tailscaleDnsName)]
          : discovered;
      const hosts = ordered.slice(0, 8);
      if (hosts.length === 0) return undefined;
      return {
        hosts,
        port: boundPort,
        protocol:
          tlsContexts !== null &&
          tailscaleDnsName !== undefined &&
          tlsMaterial?.tailscaleCert !== undefined
            ? 'wss'
            : 'ws',
      };
    },
    registerChannel(channel: RegisteredLanChannel): void {
      const parsedExp =
        typeof channel.expiresAt === 'number'
          ? channel.expiresAt
          : channel.expiresAt
            ? Date.parse(channel.expiresAt)
            : Number.NaN;
      const expiresAtMs = Number.isFinite(parsedExp)
        ? parsedExp
        : Date.now() + DEFAULT_CHANNEL_TTL_MS;
      channels.set(channel.id, { ...channel, expiresAtMs, consumed: false });
    },
    revokeChannel(id: string): void {
      channels.delete(id);
    },
    async close(): Promise<void> {
      channels.clear();
      for (const ws of activeSockets) {
        ws.close(1001);
      }
      activeSockets.clear();
      await new Promise<void>((resolve) => {
        tcpServer.close(() => resolve());
      });
      server.close();
    },
  };
}
