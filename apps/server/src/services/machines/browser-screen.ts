import { randomBytes } from 'node:crypto';
import type { IncomingMessage } from 'node:http';
import type { Duplex } from 'node:stream';
import {
  AGENT_BROWSER_RUNNER_OUTDATED,
  COMPUTER_SCREEN_CAP_TTL_MS,
  COMPUTER_SCREEN_MAX_FRAME_BYTES,
  type ComputerScreenRequest,
  computerScreenRequestSchema,
  type LanDirectEndpoint,
  lanDirectEndpointSchema,
  needsControlLease,
  type OpenComputerScreen,
  openComputerScreenSchema,
  WS_SUBPROTOCOL_PREFIXES,
} from '@cairn/shared';
import { and, eq, isNotNull, lte } from 'drizzle-orm';
import { createWebSocketStream, type WebSocket, WebSocketServer } from 'ws';
import { z } from 'zod';
import type { Db } from '../../db/client.js';
import { computer, machine as machineTable } from '../../db/schema.js';
import { HttpError } from '../../lib/errors.js';
import { nowMs } from '../../lib/ids.js';
import { isSameOriginRequest } from '../../lib/request-origin.js';
import { claimUpgrade } from '../../lib/upgrade-claims.js';
import type { AppContext } from '../../system/context.js';
import { canStreamAgentBrowser } from './agent-browser-computer.js';
import { canStreamDesktop, desktopUnavailableMessage } from './desktop-computer.js';
import { findMachineByBearer } from './machine-credential.js';
import { deviceStreamsOf } from './paired-devices.js';
import { screenUpgradePath } from './screen-upgrade-paths.js';

export { AGENT_BROWSER_RUNNER_OUTDATED };

const MAX_CHANNELS = 128;
const MAX_COMPUTER_CHANNELS = 8;
const PAIR_TIMEOUT_MS = 15_000;
const CONTROL_LEASE_TTL_MS = 60_000;
const CHANNEL_SWEEP_INTERVAL_MS = 250;
const MAX_TIMEOUT_MS = 2_147_483_647;
const CAP_PROTOCOL_PREFIX = WS_SUBPROTOCOL_PREFIXES.screen;
const CAP_PURPOSE = 'cairn-computer-screen-v1';
const viewerCapabilitySchema = z
  .object({ purpose: z.literal(CAP_PURPOSE), channel: computerScreenRequestSchema })
  .strict();

type ComputerRow = typeof computer.$inferSelect;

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

type ScreenDependencies = Pick<AppContext, 'db' | 'machineHub' | 'secretBox' | 'trustedProxies'>;

interface Channel {
  request: ComputerScreenRequest;
  machineId: string;
  teamId: string;
  userId: string;
  viewerUsed: boolean;
  machineUsed: boolean;
  machineTokenHash?: string;
  viewer?: WebSocket;
  machine?: WebSocket;
  viewerStream?: Duplex;
  machineStream?: Duplex;
  openedAt: number;
  streams: Duplex[];
  unbindDevice: () => void;
}

function teamBrowserComputer(
  db: Pick<Db, 'select'>,
  teamId: string,
  computerId: string,
): ComputerRow {
  const row = db
    .select({ row: computer })
    .from(computer)
    .innerJoin(machineTable, eq(machineTable.id, computer.machineId))
    .where(
      and(
        eq(computer.id, computerId),
        eq(computer.teamId, teamId),
        eq(machineTable.teamId, teamId),
      ),
    )
    .get()?.row;
  if (!row) {
    throw new HttpError(404, 'browser not found');
  }
  return row;
}

function hasControlLease(row: ComputerRow, leaseId: string | undefined, now = nowMs()): boolean {
  return (
    leaseId !== undefined &&
    row.controlHolder === 'user' &&
    row.controlLeaseId === leaseId &&
    row.controlLeaseExpiresAt !== null &&
    row.controlLeaseExpiresAt > now
  );
}

const gateways = new WeakMap<ScreenDependencies['machineHub'], BrowserScreenGateway>();

export function browserScreensOf(deps: ScreenDependencies): BrowserScreenGateway {
  let gateway = gateways.get(deps.machineHub);
  if (!gateway) {
    gateway = new BrowserScreenGateway(deps);
    gateways.set(deps.machineHub, gateway);
  }
  return gateway;
}

export class BrowserScreenGateway {
  private readonly channels = new Map<string, Channel>();
  private readonly servers = new Map<
    UpgradeServer,
    (request: IncomingMessage, socket: Duplex, head: Buffer) => void
  >();
  private readonly sockets = new WebSocketServer({
    noServer: true,
    perMessageDeflate: false,
    maxPayload: COMPUTER_SCREEN_MAX_FRAME_BYTES,
    handleProtocols: (protocols) => (protocols.has('binary') ? 'binary' : false),
  });
  private readonly leaseExpiries = new Map<string, number>();
  private channelTimer: NodeJS.Timeout | null = null;
  private leaseTimer: NodeJS.Timeout | null = null;
  private leaseTimerTargetAt: number | null = null;
  private readonly offDisconnect: () => void;
  private closed = false;

  constructor(private readonly deps: ScreenDependencies) {
    this.offDisconnect = deps.machineHub.onDisconnect((machineId) => {
      const rows = deps.db
        .select({ id: computer.id })
        .from(computer)
        .where(eq(computer.machineId, machineId))
        .all();
      for (const row of rows) this.invalidateComputer(row.id);
    });
    this.loadExistingLeases();
  }

  recover(): void {
    for (const row of this.deps.db.select({ id: computer.id }).from(computer).all()) {
      this.invalidateComputer(row.id);
    }
  }

  acquireControl(teamId: string, _userId: string, computerId: string) {
    const row = teamBrowserComputer(this.deps.db, teamId, computerId);
    if (!this.deps.machineHub.isConnected(row.machineId)) {
      throw new HttpError(409, 'the browser host is not connected');
    }
    const now = nowMs();
    const leaseId = randomBytes(16).toString('hex');
    const expiresAt = now + CONTROL_LEASE_TTL_MS;
    this.deps.db
      .update(computer)
      .set({
        controlHolder: 'user',
        controlLeaseId: leaseId,
        controlLeaseExpiresAt: expiresAt,
        controlFence: row.controlFence + 1,
        handoffReason: null,
        handoffStepId: null,
        handoffRequestedAt: null,
        updatedAt: now,
      })
      .where(eq(computer.id, row.id))
      .run();
    this.leaseExpiries.set(row.id, expiresAt);
    this.scheduleLeaseExpiry();
    return { leaseId, expiresAt, controlFence: row.controlFence + 1 };
  }

  renewControl(teamId: string, _userId: string, computerId: string, leaseId: string) {
    const row = teamBrowserComputer(this.deps.db, teamId, computerId);
    if (!this.deps.machineHub.isConnected(row.machineId)) {
      throw new HttpError(409, 'the browser host is not connected');
    }
    const now = nowMs();
    if (!hasControlLease(row, leaseId, now)) {
      throw new HttpError(409, 'control lease expired or lost');
    }
    const expiresAt = now + CONTROL_LEASE_TTL_MS;
    this.deps.db
      .update(computer)
      .set({ controlLeaseExpiresAt: expiresAt, updatedAt: now })
      .where(eq(computer.id, row.id))
      .run();
    this.leaseExpiries.set(row.id, expiresAt);
    this.scheduleLeaseExpiry();
    return { leaseId, expiresAt, controlFence: row.controlFence };
  }

  releaseControl(teamId: string, _userId: string, computerId: string, leaseId: string): void {
    const row = teamBrowserComputer(this.deps.db, teamId, computerId);
    if (row.controlLeaseId === leaseId) {
      this.deps.db
        .update(computer)
        .set({
          controlHolder: 'none',
          controlLeaseId: null,
          controlLeaseExpiresAt: null,
          controlFence: row.controlFence + 1,
          updatedAt: nowMs(),
        })
        .where(eq(computer.id, row.id))
        .run();
      this.leaseExpiries.delete(row.id);
      this.scheduleLeaseExpiry();
    }
    for (const channel of [...this.channels.values()]) {
      if (channel.request.computerId === computerId && needsControlLease(channel.request.kind)) {
        this.revoke(channel, 'control released');
      }
    }
  }

  open(
    teamId: string,
    userId: string,
    computerId: string,
    input: OpenComputerScreen,
    deviceId: string | null = null,
  ) {
    if (this.closed) throw new HttpError(503, 'browser screen gateway is closed');
    if (deviceStreamsOf(this.deps.db).isRevoked(deviceId)) {
      throw new HttpError(401, 'this device was revoked');
    }
    const parsed = openComputerScreenSchema.safeParse(input);
    if (!parsed.success) throw new HttpError(400, 'invalid screen request');
    const { kind, leaseId } = parsed.data;
    if (kind === 'terminal') throw new HttpError(400, 'invalid screen request');
    const row = teamBrowserComputer(this.deps.db, teamId, computerId);
    if (kind === 'acts' && row.kind !== 'desktop') {
      throw new HttpError(400, 'a browser view already carries its acts');
    }
    this.sweep();
    if (!this.deps.machineHub.isConnected(row.machineId)) {
      throw new HttpError(409, 'the browser host is not connected');
    }
    if (needsControlLease(kind) && !hasControlLease(row, leaseId)) {
      throw new HttpError(409, 'a live control lease is required');
    }
    if (row.kind === 'browser' && !canStreamAgentBrowser(this.deps.db, row.machineId)) {
      throw new HttpError(409, AGENT_BROWSER_RUNNER_OUTDATED);
    }
    if (row.kind === 'desktop' && !canStreamDesktop(this.machineCapabilities(row.machineId))) {
      throw new HttpError(409, desktopUnavailableMessage(this.machineCapabilities(row.machineId)));
    }
    if (
      this.channels.size >= MAX_CHANNELS ||
      [...this.channels.values()].filter((channel) => channel.request.computerId === computerId)
        .length >= MAX_COMPUTER_CHANNELS
    ) {
      throw new HttpError(429, 'too many browser screen channels');
    }
    const now = Date.now();
    const advertisedLan =
      row.kind === 'desktop' && kind !== 'acts'
        ? this.machineCapabilities(row.machineId)?.desktop?.lanDirect
        : undefined;
    const directToken =
      advertisedLan !== undefined && advertisedLan.hosts.length > 0 && advertisedLan.port > 0
        ? randomBytes(32).toString('hex')
        : undefined;
    const request: ComputerScreenRequest = computerScreenRequestSchema.parse({
      id: randomBytes(32).toString('hex'),
      computerId,
      scopeKey: row.scopeKey,
      kind,
      surface: row.kind === 'desktop' ? 'desktop' : 'browser',
      generation: row.screenGeneration,
      controlLeaseId: needsControlLease(kind) ? (leaseId ?? null) : null,
      controlFence: row.controlFence,
      expiresAt: now + COMPUTER_SCREEN_CAP_TTL_MS,
      ...(directToken !== undefined ? { directToken } : {}),
    });
    const channel: Channel = {
      request,
      machineId: row.machineId,
      teamId,
      userId,
      viewerUsed: false,
      machineUsed: false,
      openedAt: now,
      streams: [],
      unbindDevice: () => {},
    };
    this.channels.set(request.id, channel);
    channel.unbindDevice = deviceStreamsOf(this.deps.db).bind(deviceId, () =>
      this.revoke(channel, 'device revoked'),
    );
    if (!this.deps.machineHub.pushComputerScreen(row.machineId, request)) {
      this.revoke(channel, 'machine not connected');
      throw new HttpError(409, 'the browser host is not connected');
    }
    this.syncChannelTimer();
    const token = Buffer.from(
      this.deps.secretBox.seal(JSON.stringify({ purpose: CAP_PURPOSE, channel: request })),
    ).toString('base64url');
    const lanDirect: LanDirectEndpoint | undefined =
      advertisedLan !== undefined && directToken !== undefined
        ? lanDirectEndpointSchema.parse({
            protocol: advertisedLan.protocol,
            hosts: advertisedLan.hosts,
            port: advertisedLan.port,
            path: `/cairn-lan-screen/${request.id}`,
            token: directToken,
            expiresAt: request.expiresAt,
            generation: request.generation,
          })
        : undefined;
    return {
      path: `/api/computer-screen/${request.id}`,
      wsProtocols: ['binary', `${CAP_PROTOCOL_PREFIX}${token}`],
      kind,
      expiresAt: request.expiresAt,
      generation: request.generation,
      ...(lanDirect !== undefined ? { lanDirect } : {}),
    };
  }

  invalidateComputer(computerId: string): void {
    const row = this.deps.db.select().from(computer).where(eq(computer.id, computerId)).get();
    if (!row) {
      this.leaseExpiries.delete(computerId);
      this.scheduleLeaseExpiry();
      return;
    }
    this.deps.db
      .update(computer)
      .set({
        screenGeneration: row.screenGeneration + 1,
        controlHolder: 'none',
        controlLeaseId: null,
        controlLeaseExpiresAt: null,
        controlFence: row.controlFence + 1,
        updatedAt: Date.now(),
      })
      .where(eq(computer.id, computerId))
      .run();
    this.leaseExpiries.delete(computerId);
    this.scheduleLeaseExpiry();
    for (const channel of [...this.channels.values()]) {
      if (channel.request.computerId === computerId) this.revoke(channel, 'browser screen reset');
    }
  }

  sweep(): void {
    this.sweepChannels();
    const now = Date.now();
    const expired = this.deps.db
      .select()
      .from(computer)
      .where(
        and(
          eq(computer.controlHolder, 'user'),
          isNotNull(computer.controlLeaseExpiresAt),
          lte(computer.controlLeaseExpiresAt, now),
        ),
      )
      .all();
    for (const row of expired) {
      this.deps.db
        .update(computer)
        .set({
          controlHolder: 'none',
          controlLeaseId: null,
          controlLeaseExpiresAt: null,
          controlFence: row.controlFence + 1,
          updatedAt: now,
        })
        .where(and(eq(computer.id, row.id), eq(computer.controlFence, row.controlFence)))
        .run();
      this.leaseExpiries.delete(row.id);
    }
    if (expired.length > 0 && this.channels.size > 0) {
      this.sweepChannels();
    }
    this.scheduleLeaseExpiry();
    this.syncChannelTimer();
  }

  attach(server: UpgradeServer): void {
    if (this.servers.has(server)) return;
    const upgrade = (request: IncomingMessage, socket: Duplex, head: Buffer): void => {
      let url: URL;
      try {
        url = new URL(request.url ?? '/', 'http://screen.invalid');
      } catch {
        socket.destroy();
        return;
      }
      const path = screenUpgradePath(url.pathname);
      if (path === null || path.gateway !== 'computer') return;
      claimUpgrade(request);
      const viewer = path.side === 'viewer';
      const channel = this.channels.get(path.channelId);
      let authorized =
        url.search === '' && channel !== undefined && this.invalidReason(channel) === undefined;
      if (authorized && channel) {
        if (viewer) {
          const protocols = (request.headers['sec-websocket-protocol'] ?? '')
            .split(',')
            .map((value) => value.trim());
          const caps = protocols.filter((value) => value.startsWith(CAP_PROTOCOL_PREFIX));
          const origin = request.headers.origin;
          const originAllowed =
            origin === undefined ||
            origin === '' ||
            origin === 'null' ||
            isSameOriginRequest(request, this.deps.trustedProxies);
          authorized =
            !channel.viewerUsed &&
            originAllowed &&
            caps.length === 1 &&
            this.viewerToken(caps[0]?.slice(CAP_PROTOCOL_PREFIX.length) ?? null, channel);
        } else {
          const token = /^Bearer\s+(.+)$/i.exec(request.headers.authorization ?? '')?.[1];
          const owner = token
            ? findMachineByBearer(this.deps.db, this.deps.secretBox, token)
            : undefined;
          authorized =
            !channel.machineUsed &&
            owner?.id === channel.machineId &&
            owner.teamId === channel.teamId;
          if (authorized && owner?.tokenHash) channel.machineTokenHash = owner.tokenHash;
        }
      }
      if (!authorized || !channel) {
        socket.end('HTTP/1.1 401 Unauthorized\r\nConnection: close\r\nContent-Length: 0\r\n\r\n');
        return;
      }
      if (viewer) channel.viewerUsed = true;
      else channel.machineUsed = true;
      try {
        this.sockets.handleUpgrade(request, socket, head, (websocket) => {
          const invalid = this.invalidReason(channel);
          if (invalid) {
            websocket.terminate();
            this.revoke(channel, invalid);
            return;
          }
          const side = viewer ? 'viewer' : 'machine';
          const stream = createWebSocketStream(websocket);
          channel.streams.push(stream);
          stream.once('error', (error) =>
            this.revoke(channel, `${side} stream failed (${error.message})`),
          );
          if (viewer) {
            channel.viewer = websocket;
            channel.viewerStream = stream;
          } else {
            channel.machine = websocket;
            channel.machineStream = stream;
          }
          websocket.once('close', (code, reason) =>
            this.revoke(
              channel,
              `${side} closed (code ${code}${reason.length > 0 ? `, ${reason.toString()}` : ''})`,
            ),
          );
          websocket.once('error', (error) =>
            this.revoke(channel, `${side} websocket failed (${error.message})`),
          );
          this.pair(channel);
        });
      } catch {
        this.revoke(channel, 'upgrade failed');
        socket.destroy();
      }
    };
    server.on('upgrade', upgrade);
    this.servers.set(server, upgrade);
  }

  close(): void {
    if (this.closed) return;
    this.closed = true;
    this.clearChannelTimer();
    this.clearLeaseTimer();
    this.leaseExpiries.clear();
    this.offDisconnect();
    for (const channel of [...this.channels.values()]) this.revoke(channel, 'server shutting down');
    for (const row of this.deps.db
      .select()
      .from(computer)
      .where(eq(computer.controlHolder, 'user'))
      .all()) {
      this.invalidateComputer(row.id);
    }
    for (const [server, listener] of this.servers) server.off('upgrade', listener);
    this.servers.clear();
    this.sockets.close();
  }

  private loadExistingLeases(): void {
    const rows = this.deps.db
      .select({ id: computer.id, expiresAt: computer.controlLeaseExpiresAt })
      .from(computer)
      .where(and(eq(computer.controlHolder, 'user'), isNotNull(computer.controlLeaseExpiresAt)))
      .all();
    for (const row of rows) {
      if (row.expiresAt !== null) this.leaseExpiries.set(row.id, row.expiresAt);
    }
    this.scheduleLeaseExpiry();
  }

  private clearChannelTimer(): void {
    if (this.channelTimer === null) return;
    clearInterval(this.channelTimer);
    this.channelTimer = null;
  }

  private syncChannelTimer(): void {
    if (this.closed || this.channels.size === 0) {
      this.clearChannelTimer();
      return;
    }
    if (this.channelTimer !== null) return;
    this.channelTimer = setInterval(() => this.sweepChannels(), CHANNEL_SWEEP_INTERVAL_MS);
    this.channelTimer.unref();
  }

  private clearLeaseTimer(): void {
    if (this.leaseTimer === null) return;
    clearTimeout(this.leaseTimer);
    this.leaseTimer = null;
    this.leaseTimerTargetAt = null;
  }

  private scheduleLeaseExpiry(): void {
    if (this.closed || this.leaseExpiries.size === 0) {
      this.clearLeaseTimer();
      return;
    }
    let earliest = Number.POSITIVE_INFINITY;
    for (const expiresAt of this.leaseExpiries.values()) {
      if (expiresAt < earliest) earliest = expiresAt;
    }
    if (!Number.isFinite(earliest)) {
      this.clearLeaseTimer();
      return;
    }
    if (this.leaseTimer !== null && this.leaseTimerTargetAt === earliest) return;
    this.clearLeaseTimer();
    const now = Date.now();
    const delay = earliest <= now ? 0 : Math.min(earliest - now, MAX_TIMEOUT_MS);
    this.leaseTimerTargetAt = earliest;
    this.leaseTimer = setTimeout(() => {
      this.leaseTimer = null;
      this.leaseTimerTargetAt = null;
      this.expireDueLeases();
    }, delay);
    this.leaseTimer.unref();
  }

  private sweepChannels(): void {
    for (const channel of [...this.channels.values()]) {
      const invalid = this.invalidReason(channel);
      if (invalid) this.revoke(channel, invalid);
      else if (
        (!channel.machine || !channel.viewer) &&
        Date.now() - channel.openedAt >= PAIR_TIMEOUT_MS
      ) {
        this.revoke(channel, `${channel.machine ? 'viewer' : 'machine'} never connected`);
      }
    }
    this.syncChannelTimer();
  }

  private expireDueLeases(): void {
    if (this.closed) return;
    const now = Date.now();
    let expiredAny = false;
    for (const [computerId, trackedExpiresAt] of [...this.leaseExpiries.entries()]) {
      if (trackedExpiresAt > now) continue;
      const row = this.deps.db.select().from(computer).where(eq(computer.id, computerId)).get();
      if (row === undefined || row.controlHolder !== 'user' || row.controlLeaseExpiresAt === null) {
        this.leaseExpiries.delete(computerId);
        continue;
      }
      if (row.controlLeaseExpiresAt > now) {
        this.leaseExpiries.set(computerId, row.controlLeaseExpiresAt);
        continue;
      }
      this.deps.db
        .update(computer)
        .set({
          controlHolder: 'none',
          controlLeaseId: null,
          controlLeaseExpiresAt: null,
          controlFence: row.controlFence + 1,
          updatedAt: now,
        })
        .where(and(eq(computer.id, row.id), eq(computer.controlFence, row.controlFence)))
        .run();
      this.leaseExpiries.delete(computerId);
      expiredAny = true;
    }
    if (expiredAny && this.channels.size > 0) {
      this.sweepChannels();
    }
    this.scheduleLeaseExpiry();
  }

  private invalidReason(channel: Channel): string | undefined {
    if (this.closed) return 'server shutting down';
    if (!this.channels.has(channel.request.id)) return 'channel closed';
    if (channel.request.expiresAt <= Date.now()) return 'channel expired';
    if (!this.deps.machineHub.isConnected(channel.machineId)) return 'machine disconnected';
    if (channel.machineTokenHash !== undefined) {
      const owner = this.deps.db
        .select()
        .from(machineTable)
        .where(eq(machineTable.id, channel.machineId))
        .get();
      if (!owner || owner.teamId !== channel.teamId || owner.tokenHash !== channel.machineTokenHash)
        return 'machine credentials changed';
    }
    const row = this.deps.db
      .select()
      .from(computer)
      .where(and(eq(computer.id, channel.request.computerId), eq(computer.teamId, channel.teamId)))
      .get();
    if (
      row === undefined ||
      row.teamId !== channel.teamId ||
      row.machineId !== channel.machineId ||
      row.scopeKey !== channel.request.scopeKey
    ) {
      return 'computer moved or removed';
    }
    if (row.screenGeneration !== channel.request.generation) return 'computer screen reset';
    if (
      needsControlLease(channel.request.kind) &&
      (row.controlFence !== channel.request.controlFence ||
        !hasControlLease(row, channel.request.controlLeaseId ?? undefined))
    ) {
      return 'control lease lost';
    }
    return undefined;
  }

  /** A desktop takeover ends with its viewer: the lease never outlives the control channel. */
  private releaseDesktopTakeover(channel: Channel): void {
    const { computerId, controlLeaseId, kind } = channel.request;
    if (kind !== 'control' || controlLeaseId === null) return;
    const row = this.deps.db.select().from(computer).where(eq(computer.id, computerId)).get();
    if (row?.kind !== 'desktop' || row.controlLeaseId !== controlLeaseId) return;
    this.deps.db
      .update(computer)
      .set({
        controlHolder: 'none',
        controlLeaseId: null,
        controlLeaseExpiresAt: null,
        controlFence: row.controlFence + 1,
        updatedAt: nowMs(),
      })
      .where(eq(computer.id, computerId))
      .run();
    this.leaseExpiries.delete(computerId);
    this.scheduleLeaseExpiry();
  }

  private machineCapabilities(machineId: string) {
    return this.deps.db.select().from(machineTable).where(eq(machineTable.id, machineId)).get()
      ?.capabilities;
  }

  private viewerToken(token: string | null, channel: Channel): boolean {
    if (!token || token.length > 8192 || !/^[a-zA-Z0-9_-]+$/.test(token)) return false;
    try {
      const encoded = Buffer.from(token, 'base64url');
      if (encoded.toString('base64url') !== token) return false;
      const envelope = encoded.toString();
      const body = envelope.slice(envelope.indexOf(':') + 1);
      if (
        !/^[A-Za-z0-9+/]+={0,2}$/.test(body) ||
        Buffer.from(body, 'base64').toString('base64') !== body
      ) {
        return false;
      }
      const plaintext = this.deps.secretBox.open(envelope);
      const parsed = viewerCapabilitySchema.safeParse(JSON.parse(plaintext));
      return (
        parsed.success && JSON.stringify(parsed.data.channel) === JSON.stringify(channel.request)
      );
    } catch {
      return false;
    }
  }

  private pair(channel: Channel): void {
    if (!channel.viewerStream || !channel.machineStream) return;
    channel.viewerStream.pipe(channel.machineStream).pipe(channel.viewerStream);
  }

  private revoke(channel: Channel, reason: string): void {
    if (!this.channels.delete(channel.request.id)) return;
    this.syncChannelTimer();
    console.info('browser screen closed', {
      channel: channel.request.id.slice(0, 8),
      computerId: channel.request.computerId,
      kind: channel.request.kind,
      reason,
      openMs: Date.now() - channel.openedAt,
    });
    channel.unbindDevice();
    this.releaseDesktopTakeover(channel);
    for (const stream of channel.streams) stream.destroy();
    channel.viewer?.terminate();
    channel.machine?.terminate();
  }
}
