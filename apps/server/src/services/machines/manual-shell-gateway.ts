import { randomBytes } from 'node:crypto';
import type { IncomingMessage } from 'node:http';
import type { Duplex } from 'node:stream';
import {
  CLIENT_ERROR_CODES,
  type ManualShellRequest,
  manualShellRequestSchema,
  type OpenManualShellBody,
  openManualShellBodySchema,
  WS_SUBPROTOCOL_PREFIXES,
} from '@cairn/shared';
import { and, eq } from 'drizzle-orm';
import { type WebSocket, WebSocketServer } from 'ws';
import { z } from 'zod';
import type { Db } from '../../db/client.js';
import { machine as machineTable } from '../../db/schema.js';
import { HttpError, notFound } from '../../lib/errors.js';
import { isSameOriginRequest } from '../../lib/request-origin.js';
import type { KeySecretBox } from '../../lib/secret-box.js';
import { claimUpgrade } from '../../lib/upgrade-claims.js';
import { findMachineByBearer } from './machine-credential.js';
import type { MachineWakeHub } from './machine-wake-hub.js';
import { deviceStreamsOf } from './paired-devices.js';
import { normalizeRawData } from './websocket-data.js';

export const MANUAL_SHELL_TOKEN_TTL_MS = 60_000;
export const DEFAULT_MANUAL_SHELL_WARM_IDLE_MS = 180_000;
export const MIN_MANUAL_SHELL_WARM_IDLE_MS = 100;
export const MAX_MANUAL_SHELL_WARM_IDLE_MS = 300_000;
export const MANUAL_SHELL_MAX_FRAME_BYTES = 1024 * 1024;
const PAIR_TIMEOUT_MS = 15_000;
const MAX_CHANNELS = 64;
const MAX_QUEUED_FRAMES = 128;
const CAP_PROTOCOL_PREFIX = WS_SUBPROTOCOL_PREFIXES.pty;
const CAP_PURPOSE = 'cairn-manual-shell-v1';

const viewerCapabilitySchema = z
  .object({
    purpose: z.literal(CAP_PURPOSE),
    channel: manualShellRequestSchema,
  })
  .strict();

interface UpgradeServer {
  on(
    event: 'upgrade',
    listener: (request: IncomingMessage, socket: Duplex, head: Buffer) => void,
  ): unknown;
  off(
    event: 'upgrade',
    listener: (request: IncomingMessage, socket: Duplex, head: Buffer) => void,
  ): unknown;
}

interface ManualShellDependencies {
  db: Db;
  machineHub: MachineWakeHub;
  secretBox: KeySecretBox;
  trustedProxies?: ReadonlySet<string>;
}

interface QueuedFrame {
  readonly data: Buffer | string;
  readonly isBinary: boolean;
}

interface ShellChannel {
  readonly request: ManualShellRequest;
  readonly teamId: string;
  readonly userId: string;
  viewerUsed: boolean;
  machineUsed: boolean;
  machineTokenHash?: string;
  viewer?: WebSocket;
  machine?: WebSocket;
  readonly pendingToViewer: QueuedFrame[];
  readonly pendingToMachine: QueuedFrame[];
  readonly openedAt: number;
  revoked: boolean;
  unbindDevice: () => void;
}

const VIEWER_PATH_RE = /^\/api\/machines\/([^/]+)\/pty\/([a-f0-9]{64})$/;
const MACHINE_PATH_RE = /^\/api\/machine\/pty\/([a-f0-9]{64})$/;

function parseUpgradePath(
  pathname: string,
):
  | { side: 'viewer'; machineId: string; channelId: string }
  | { side: 'machine'; channelId: string }
  | null {
  const viewerMatch = VIEWER_PATH_RE.exec(pathname);
  if (viewerMatch) {
    let machineId: string;
    try {
      machineId = decodeURIComponent(viewerMatch[1] ?? '');
    } catch {
      return null;
    }
    return {
      side: 'viewer',
      machineId,
      channelId: viewerMatch[2] ?? '',
    };
  }
  const machineMatch = MACHINE_PATH_RE.exec(pathname);
  if (machineMatch) {
    return {
      side: 'machine',
      channelId: machineMatch[1] ?? '',
    };
  }
  return null;
}

const gateways = new WeakMap<ManualShellDependencies['machineHub'], ManualShellGateway>();

export function manualShellsOf(deps: ManualShellDependencies): ManualShellGateway {
  let gateway = gateways.get(deps.machineHub);
  if (!gateway) {
    gateway = new ManualShellGateway(deps);
    gateways.set(deps.machineHub, gateway);
  }
  return gateway;
}

export class ManualShellGateway {
  private readonly channels = new Map<string, ShellChannel>();
  private readonly servers = new Map<
    UpgradeServer,
    (request: IncomingMessage, socket: Duplex, head: Buffer) => void
  >();
  private readonly sockets = new WebSocketServer({
    noServer: true,
    perMessageDeflate: false,
    maxPayload: MANUAL_SHELL_MAX_FRAME_BYTES,
    handleProtocols: (protocols) => {
      for (const proto of protocols) {
        if (proto.startsWith(CAP_PROTOCOL_PREFIX)) return proto;
      }
      if (protocols.has('binary')) return 'binary';
      return false;
    },
  });
  private readonly timer: NodeJS.Timeout;
  private readonly offDisconnect: () => void;
  private closed = false;

  constructor(private readonly deps: ManualShellDependencies) {
    this.timer = setInterval(() => this.sweep(), 500);
    this.timer.unref();
    this.offDisconnect = deps.machineHub.onDisconnect((machineId) => {
      for (const channel of [...this.channels.values()]) {
        if (channel.request.machineId === machineId) {
          this.revoke(channel, 'machine_disconnected');
        }
      }
    });
  }

  open(
    teamId: string,
    userId: string,
    machineId: string,
    rawInput: OpenManualShellBody | unknown,
    deviceId: string | null = null,
    opts?: { ttlMs?: number; now?: number },
  ) {
    if (this.closed) throw new HttpError(503, 'manual shell gateway is closed');
    if (deviceStreamsOf(this.deps.db).isRevoked(deviceId)) {
      throw new HttpError(401, 'this device was revoked');
    }
    const parsed = openManualShellBodySchema.safeParse(rawInput ?? {});
    if (!parsed.success) throw new HttpError(400, 'invalid pty-token request');

    const row = this.deps.db
      .select()
      .from(machineTable)
      .where(and(eq(machineTable.id, machineId), eq(machineTable.teamId, teamId)))
      .get();
    if (!row || row.retiredAt !== null) throw notFound(`machine ${machineId}`);

    this.sweep();
    if (!row.online || !this.deps.machineHub.isConnected(row.id)) {
      throw new HttpError(409, 'machine is offline');
    }
    if (this.channels.size >= MAX_CHANNELS) {
      throw new HttpError(429, 'too many manual shell channels');
    }

    const now = typeof opts?.now === 'number' && Number.isFinite(opts.now) ? opts.now : Date.now();
    const rawTtl = opts?.ttlMs;
    const ttlMs = Math.min(
      Math.max(
        Math.trunc(
          typeof rawTtl === 'number' && Number.isFinite(rawTtl)
            ? rawTtl
            : MANUAL_SHELL_TOKEN_TTL_MS,
        ),
        50,
      ),
      300_000,
    );
    const rawWarmIdle = parsed.data.warmIdleMs;
    const warmIdleMs = Math.min(
      Math.max(
        Math.trunc(
          typeof rawWarmIdle === 'number' && Number.isFinite(rawWarmIdle)
            ? rawWarmIdle
            : DEFAULT_MANUAL_SHELL_WARM_IDLE_MS,
        ),
        MIN_MANUAL_SHELL_WARM_IDLE_MS,
      ),
      MAX_MANUAL_SHELL_WARM_IDLE_MS,
    );
    const sessionKey = (parsed.data.sessionKey?.trim() || 'default').slice(0, 256);

    const request: ManualShellRequest = manualShellRequestSchema.parse({
      id: randomBytes(32).toString('hex'),
      machineId: row.id,
      sessionKey,
      ...(parsed.data.cwd !== undefined && parsed.data.cwd.trim() !== ''
        ? { cwd: parsed.data.cwd.trim() }
        : {}),
      ...(parsed.data.cols !== undefined ? { cols: parsed.data.cols } : {}),
      ...(parsed.data.rows !== undefined ? { rows: parsed.data.rows } : {}),
      warmIdleMs,
      expiresAt: now + ttlMs,
    });

    const channel: ShellChannel = {
      request,
      teamId,
      userId,
      viewerUsed: false,
      machineUsed: false,
      pendingToViewer: [],
      pendingToMachine: [],
      openedAt: now,
      revoked: false,
      unbindDevice: () => {},
    };
    this.channels.set(request.id, channel);
    channel.unbindDevice = deviceStreamsOf(this.deps.db).bind(deviceId, () =>
      this.revoke(channel, 'device_revoked'),
    );

    if (
      !this.deps.machineHub.sendToMachine(row.id, { type: 'machine.pty.open', channel: request })
    ) {
      this.revoke(channel, 'machine_not_connected');
      throw new HttpError(409, 'machine is offline');
    }

    const token = Buffer.from(
      this.deps.secretBox.seal(JSON.stringify({ purpose: CAP_PURPOSE, channel: request })),
    ).toString('base64url');
    const wsPath = `/api/machines/${encodeURIComponent(row.id)}/pty/${request.id}`;
    return {
      token,
      channelId: request.id,
      sessionKey: request.sessionKey,
      wsPath,
      wsProtocols: [`${CAP_PROTOCOL_PREFIX}${token}`],
      expiresAt: request.expiresAt,
      warmIdleMs: request.warmIdleMs,
    };
  }

  closeSession(teamId: string, machineId: string, sessionKey: string): void {
    const row = this.deps.db
      .select()
      .from(machineTable)
      .where(and(eq(machineTable.id, machineId), eq(machineTable.teamId, teamId)))
      .get();
    if (!row || row.retiredAt !== null) throw notFound(`machine ${machineId}`);

    for (const channel of [...this.channels.values()]) {
      if (channel.request.machineId === machineId && channel.request.sessionKey === sessionKey) {
        if (channel.machine?.readyState === 1) {
          try {
            channel.machine.send(JSON.stringify({ type: 'close' }));
          } catch (err) {
            console.warn('[manual-shell-gateway] failed to send close frame', {
              machineId,
              sessionKey,
              err: err instanceof Error ? err.message : String(err),
            });
          }
        }
        this.revoke(channel, CLIENT_ERROR_CODES.sessionClosed);
      }
    }
    this.deps.machineHub.sendToMachine(row.id, { type: 'machine.pty.close', sessionKey });
  }

  sweep(): void {
    const now = Date.now();
    for (const channel of [...this.channels.values()]) {
      if (this.closed || !this.deps.machineHub.isConnected(channel.request.machineId)) {
        this.revoke(channel, 'machine_disconnected');
        continue;
      }
      if (!channel.viewer || !channel.machine) {
        if (
          !Number.isFinite(channel.request.expiresAt) ||
          !Number.isFinite(channel.openedAt) ||
          channel.request.expiresAt <= now ||
          now - channel.openedAt >= PAIR_TIMEOUT_MS
        ) {
          this.revoke(channel, 'handshake_expired');
        }
      }
    }
  }

  attach(server: UpgradeServer): void {
    if (this.servers.has(server)) return;
    const upgrade = (request: IncomingMessage, socket: Duplex, head: Buffer): void => {
      let url: URL;
      try {
        url = new URL(request.url ?? '/', 'http://pty.invalid');
      } catch {
        socket.destroy();
        return;
      }
      const parsedPath = parseUpgradePath(url.pathname);
      if (parsedPath === null) return;
      claimUpgrade(request);

      const channel = this.channels.get(parsedPath.channelId);
      if (parsedPath.side === 'viewer') {
        const hasOrigin =
          typeof request.headers.origin === 'string' && request.headers.origin !== '';
        if (hasOrigin && !isSameOriginRequest(request, this.deps.trustedProxies)) {
          socket.end('HTTP/1.1 403 Forbidden\r\nConnection: close\r\nContent-Length: 0\r\n\r\n');
          return;
        }
        const protocols = (request.headers['sec-websocket-protocol'] ?? '')
          .split(',')
          .map((v) => v.trim())
          .filter((v) => v !== '');
        const caps = protocols.filter((v) => v.startsWith(CAP_PROTOCOL_PREFIX));
        const queryToken = url.searchParams.get('token');
        const candidateToken =
          caps.length === 1
            ? (caps[0]?.slice(CAP_PROTOCOL_PREFIX.length) ?? null)
            : caps.length === 0
              ? queryToken
              : null;
        if (!hasOrigin && !candidateToken) {
          socket.end('HTTP/1.1 403 Forbidden\r\nConnection: close\r\nContent-Length: 0\r\n\r\n');
          return;
        }
        const ok =
          channel !== undefined &&
          !channel.revoked &&
          !channel.viewerUsed &&
          channel.request.machineId === parsedPath.machineId &&
          channel.request.expiresAt > Date.now() &&
          this.deps.machineHub.isConnected(channel.request.machineId) &&
          this.verifyViewerToken(candidateToken, channel);
        if (!ok || !channel) {
          socket.end('HTTP/1.1 401 Unauthorized\r\nConnection: close\r\nContent-Length: 0\r\n\r\n');
          return;
        }
        channel.viewerUsed = true;
        this.completeUpgrade('viewer', channel, request, socket, head);
        return;
      }

      const bearer = /^Bearer\s+(.+)$/i.exec(request.headers.authorization ?? '')?.[1];
      const owner = bearer
        ? findMachineByBearer(this.deps.db, this.deps.secretBox, bearer)
        : undefined;
      const ok =
        url.search === '' &&
        channel !== undefined &&
        !channel.revoked &&
        !channel.machineUsed &&
        owner?.id === channel.request.machineId &&
        owner.teamId === channel.teamId;
      if (!ok || !channel) {
        socket.end('HTTP/1.1 401 Unauthorized\r\nConnection: close\r\nContent-Length: 0\r\n\r\n');
        return;
      }
      channel.machineUsed = true;
      if (owner?.tokenHash) channel.machineTokenHash = owner.tokenHash;
      this.completeUpgrade('machine', channel, request, socket, head);
    };
    server.on('upgrade', upgrade);
    this.servers.set(server, upgrade);
  }

  private completeUpgrade(
    side: 'viewer' | 'machine',
    channel: ShellChannel,
    request: IncomingMessage,
    socket: Duplex,
    head: Buffer,
  ): void {
    try {
      this.sockets.handleUpgrade(request, socket, head, (ws) => {
        if (channel.revoked || this.closed) {
          ws.terminate();
          return;
        }
        if (side === 'viewer') {
          channel.viewer = ws;
        } else {
          channel.machine = ws;
        }

        ws.on('message', (raw, isBinary) => {
          const payload = normalizeRawData(raw, isBinary);
          const peer = side === 'viewer' ? channel.machine : channel.viewer;
          if (peer && peer.readyState === 1) {
            try {
              peer.send(payload, { binary: isBinary });
            } catch (err) {
              console.warn('[manual-shell-gateway] failed to relay frame', {
                channelId: channel.request.id,
                side,
                err: err instanceof Error ? err.message : String(err),
              });
            }
          } else {
            const queue = side === 'viewer' ? channel.pendingToMachine : channel.pendingToViewer;
            if (queue.length < MAX_QUEUED_FRAMES) {
              queue.push({ data: payload, isBinary });
            }
          }
        });

        ws.once('close', () => {
          this.revoke(channel, `${side}_closed`);
        });
        ws.once('error', () => {
          this.revoke(channel, `${side}_error`);
        });

        this.flushPending(channel);
      });
    } catch {
      this.revoke(channel, 'upgrade_failed');
      socket.destroy();
    }
  }

  private flushPending(channel: ShellChannel): void {
    if (channel.viewer && channel.viewer.readyState === 1) {
      while (channel.pendingToViewer.length > 0) {
        const frame = channel.pendingToViewer.shift();
        if (frame) {
          try {
            channel.viewer.send(frame.data, { binary: frame.isBinary });
          } catch (err) {
            console.warn('[manual-shell-gateway] failed to flush frame to viewer', {
              channelId: channel.request.id,
              err: err instanceof Error ? err.message : String(err),
            });
          }
        }
      }
    }
    if (channel.machine && channel.machine.readyState === 1) {
      while (channel.pendingToMachine.length > 0) {
        const frame = channel.pendingToMachine.shift();
        if (frame) {
          try {
            channel.machine.send(frame.data, { binary: frame.isBinary });
          } catch (err) {
            console.warn('[manual-shell-gateway] failed to flush frame to machine', {
              channelId: channel.request.id,
              err: err instanceof Error ? err.message : String(err),
            });
          }
        }
      }
    }
  }

  private verifyViewerToken(token: string | null, channel: ShellChannel): boolean {
    if (!token || token.length > 8192 || !/^[a-zA-Z0-9_-]+$/.test(token)) return false;
    try {
      const encoded = Buffer.from(token, 'base64url');
      if (encoded.toString('base64url') !== token) return false;
      const envelope = encoded.toString('utf8');
      const plaintext = this.deps.secretBox.open(envelope);
      const parsed = viewerCapabilitySchema.safeParse(JSON.parse(plaintext));
      return (
        parsed.success && JSON.stringify(parsed.data.channel) === JSON.stringify(channel.request)
      );
    } catch {
      return false;
    }
  }

  private revoke(channel: ShellChannel, reason: string): void {
    if (channel.revoked) return;
    channel.revoked = true;
    this.channels.delete(channel.request.id);
    channel.unbindDevice();
    if (channel.viewer) {
      try {
        if (channel.viewer.readyState === 1) channel.viewer.close(1000, reason);
        else channel.viewer.terminate();
      } catch (err) {
        console.warn('[manual-shell-gateway] failed to close viewer socket', {
          channelId: channel.request.id,
          err: err instanceof Error ? err.message : String(err),
        });
      }
    }
    if (channel.machine) {
      try {
        if (channel.machine.readyState === 1) channel.machine.close(4000, 'viewer_detached');
        else channel.machine.terminate();
      } catch (err) {
        console.warn('[manual-shell-gateway] failed to close machine socket', {
          channelId: channel.request.id,
          err: err instanceof Error ? err.message : String(err),
        });
      }
    }
  }

  close(): void {
    if (this.closed) return;
    this.closed = true;
    clearInterval(this.timer);
    this.offDisconnect();
    for (const channel of [...this.channels.values()]) {
      this.revoke(channel, 'server_shutdown');
    }
    for (const [server, listener] of this.servers) {
      server.off('upgrade', listener);
    }
    this.servers.clear();
    this.sockets.close();
  }
}
