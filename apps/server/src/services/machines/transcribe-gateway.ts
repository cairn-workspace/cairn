import { randomBytes } from 'node:crypto';
import type { IncomingMessage } from 'node:http';
import type { Duplex } from 'node:stream';
import {
  TRANSCRIBE_CHANNELS,
  TRANSCRIBE_MAX_AUDIO_BYTES,
  TRANSCRIBE_MAX_FRAME_BYTES,
  TRANSCRIBE_MAX_HINT_LENGTH,
  TRANSCRIBE_MAX_HINTS,
  TRANSCRIBE_SAMPLE_RATE,
  TRANSCRIBE_SESSION_TIMEOUT_MS,
  TRANSCRIBE_TOKEN_TTL_MS,
  type TranscribeChannelRequest,
  type TranscribeErrorCode,
  type TranscribeSessionResponse,
  type TranscriptionResponse,
  transcribeChannelRequestSchema,
  transcribeRunnerFrameSchema,
  WS_SUBPROTOCOL_PREFIXES,
} from '@cairn/shared';
import { and, eq, isNull } from 'drizzle-orm';
import { type WebSocket, WebSocketServer } from 'ws';
import { z } from 'zod';
import type { Db } from '../../db/client.js';
import { machine as machineTable, project as projectTable } from '../../db/schema.js';
import { isSameOriginRequest } from '../../lib/request-origin.js';
import type { KeySecretBox } from '../../lib/secret-box.js';
import { claimUpgrade } from '../../lib/upgrade-claims.js';
import { findMachineByBearer } from './machine-credential.js';
import type { MachineWakeHub } from './machine-wake-hub.js';
import { deviceStreamsOf } from './paired-devices.js';
import { normalizeRawData } from './websocket-data.js';

function warnTranscribeWsError(context: string, err: unknown): void {
  const detail = err instanceof Error ? err.message : String(err);
  console.warn(`[transcribe-gateway] ${context}: ${detail}`);
}

const CAP_PROTOCOL_PREFIX = WS_SUBPROTOCOL_PREFIXES.transcribe;
const CAP_PURPOSE = 'cairn-transcribe-v1';
const PAIR_TIMEOUT_MS = 15_000;
const MAX_CHANNELS = 32;
const MAX_QUEUED_FRAMES = 256;
const CHUNK_BYTES = 32 * 1024;

const clientCapabilitySchema = z
  .object({
    purpose: z.literal(CAP_PURPOSE),
    teamId: z.string().min(1),
    channel: transcribeChannelRequestSchema,
  })
  .strict();

const CLIENT_PATH_RE = /^\/api\/teams\/([^/]+)\/transcriptions\/ws\/([a-f0-9]{64})$/;
const MACHINE_PATH_RE = /^\/api\/machine\/transcribe\/([a-f0-9]{64})$/;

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

export class TranscribeGatewayError extends Error {
  constructor(
    readonly status: number,
    readonly code: TranscribeErrorCode,
    message: string,
    readonly fallback: 'system-speech' | 'none' = 'none',
  ) {
    super(message);
    this.name = 'TranscribeGatewayError';
  }
}

export interface TranscribeRunnerCandidate {
  readonly id: string;
  readonly name: string;
  readonly displayName: string;
  readonly streaming: boolean;
  readonly kind: string;
  readonly loadAvg1: number;
}

export function collectVocabularyHints(
  db: Db,
  teamId: string,
  taught: readonly string[] = [],
): string[] {
  const seen = new Set<string>();
  const hints: string[] = [];
  const add = (value: string | null | undefined) => {
    if (typeof value !== 'string') return;
    const trimmed = value.trim();
    if (trimmed === '' || trimmed.length > TRANSCRIBE_MAX_HINT_LENGTH) return;
    const key = trimmed.toLowerCase();
    if (seen.has(key) || hints.length >= TRANSCRIBE_MAX_HINTS) return;
    seen.add(key);
    hints.push(trimmed);
  };

  for (const word of taught) add(word);

  const projects = db
    .select({
      name: projectTable.name,
      repoName: projectTable.repoName,
      githubRepo: projectTable.githubRepo,
    })
    .from(projectTable)
    .where(and(eq(projectTable.teamId, teamId), isNull(projectTable.archivedAt)))
    .all();
  for (const row of projects) {
    add(row.name);
    add(row.repoName);
    add(row.githubRepo);
    const repoTail = row.githubRepo?.split('/').pop();
    add(repoTail);
  }

  const machines = db
    .select({
      name: machineTable.name,
      capabilities: machineTable.capabilities,
    })
    .from(machineTable)
    .where(and(eq(machineTable.teamId, teamId), isNull(machineTable.retiredAt)))
    .all();
  for (const row of machines) {
    add(row.name);
    add(row.capabilities?.computerName);
    add(row.capabilities?.hostname);
    for (const agent of row.capabilities?.acp?.agents ?? []) {
      add(agent.name);
      add(agent.id);
    }
    for (const rt of row.capabilities?.runtimes ?? []) {
      add(rt.runtime);
    }
  }

  return hints;
}

function machineDisplayNameOf(row: {
  name: string;
  capabilities?: { computerName?: string; hostname?: string } | null;
}): string {
  const computer = row.capabilities?.computerName?.trim();
  if (computer) return computer;
  const trimmed = row.name.trim();
  if (trimmed) return trimmed;
  return row.capabilities?.hostname?.trim() || 'Runner';
}

export function selectCapableRunner(
  db: Db,
  machineHub: MachineWakeHub,
  teamId: string,
  preferredMachineId?: string,
  model?: string,
): TranscribeRunnerCandidate | null {
  const rows = db
    .select()
    .from(machineTable)
    .where(and(eq(machineTable.teamId, teamId), isNull(machineTable.retiredAt)))
    .all();

  const candidates: TranscribeRunnerCandidate[] = [];
  for (const row of rows) {
    if (!row.online || !machineHub.isConnected(row.id)) continue;
    const cap = row.capabilities?.transcribe;
    if (cap?.supported !== true || cap.available === false) continue;
    if (
      model !== undefined &&
      cap.models?.some((entry) => entry.id === model && entry.state === 'ready') !== true
    ) {
      continue;
    }
    candidates.push({
      id: row.id,
      name: row.name,
      displayName: machineDisplayNameOf(row),
      streaming: cap.streaming === true,
      kind: row.kind,
      loadAvg1: row.capabilities?.hardware?.loadAvg1 ?? 0,
    });
  }
  if (candidates.length === 0) return null;
  if (preferredMachineId !== undefined) {
    const preferred = candidates.find((c) => c.id === preferredMachineId);
    if (preferred) return preferred;
  }
  candidates.sort((a, b) => {
    if (a.streaming !== b.streaming) return a.streaming ? -1 : 1;
    if ((a.kind === 'local') !== (b.kind === 'local')) return a.kind === 'local' ? -1 : 1;
    return a.loadAvg1 - b.loadAvg1;
  });
  return candidates[0] ?? null;
}

interface QueuedFrame {
  readonly data: Buffer | string;
  readonly isBinary: boolean;
}

interface TranscribeChannel {
  readonly request: TranscribeChannelRequest;
  readonly teamId: string;
  readonly machineName: string;
  readonly openedAt: number;
  clientUsed: boolean;
  machineUsed: boolean;
  client?: WebSocket;
  machine?: WebSocket;
  internalSink?: {
    onRunnerReady: () => void;
    onRunnerFrame: (frame: string) => void;
    onRunnerClose: () => void;
  };
  readonly pendingToClient: QueuedFrame[];
  readonly pendingToMachine: QueuedFrame[];
  bytesFromClient: number;
  revoked: boolean;
  unbindDevice: () => void;
}

function parseUpgradePath(
  pathname: string,
):
  | { side: 'client'; teamId: string; channelId: string }
  | { side: 'machine'; channelId: string }
  | null {
  const clientMatch = CLIENT_PATH_RE.exec(pathname);
  if (clientMatch) {
    try {
      return {
        side: 'client',
        teamId: decodeURIComponent(clientMatch[1] ?? ''),
        channelId: clientMatch[2] ?? '',
      };
    } catch {
      return null;
    }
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

export interface TranscribeGatewayDeps {
  readonly db: Db;
  readonly machineHub: MachineWakeHub;
  readonly secretBox: KeySecretBox;
  readonly trustedProxies?: ReadonlySet<string>;
  readonly log?: (line: string) => void;
}

export interface TranscribeGateway {
  openSession(input: {
    teamId: string;
    language?: string;
    preferredMachineId?: string;
    model?: string;
    vocabulary?: readonly string[];
    deviceId?: string | null;
    ttlMs?: number;
  }): TranscribeSessionResponse;
  transcribeOnce(input: {
    teamId: string;
    audio: Buffer;
    sampleRate?: number;
    channels?: number;
    language?: string;
    preferredMachineId?: string;
    model?: string;
    vocabulary?: readonly string[];
    timeoutMs?: number;
  }): Promise<TranscriptionResponse>;
  attach(server: UpgradeServer): void;
  close(): void;
}

const gateways = new WeakMap<MachineWakeHub, TranscribeGateway>();

export function transcribeGatewayOf(deps: TranscribeGatewayDeps): TranscribeGateway {
  let existing = gateways.get(deps.machineHub);
  if (!existing) {
    existing = createTranscribeGateway(deps);
    gateways.set(deps.machineHub, existing);
  }
  return existing;
}

export function createTranscribeGateway(deps: TranscribeGatewayDeps): TranscribeGateway {
  const channels = new Map<string, TranscribeChannel>();
  const servers = new Map<
    UpgradeServer,
    (request: IncomingMessage, socket: Duplex, head: Buffer) => void
  >();
  let closed = false;

  const sockets = new WebSocketServer({
    noServer: true,
    perMessageDeflate: false,
    maxPayload: TRANSCRIBE_MAX_FRAME_BYTES,
    handleProtocols: (protocols) => {
      for (const proto of protocols) {
        if (proto.startsWith(CAP_PROTOCOL_PREFIX)) return proto;
      }
      if (protocols.has('binary')) return 'binary';
      return false;
    },
  });

  const revoke = (channel: TranscribeChannel, reason: string) => {
    if (channel.revoked) return;
    channel.revoked = true;
    channels.delete(channel.request.id);
    channel.unbindDevice();
    channel.pendingToClient.length = 0;
    channel.pendingToMachine.length = 0;
    try {
      channel.client?.close(1000, reason);
    } catch (err) {
      warnTranscribeWsError('close client socket failed', err);
    }
    try {
      channel.machine?.close(1000, reason);
    } catch (err) {
      warnTranscribeWsError('close machine socket failed', err);
    }
    channel.internalSink?.onRunnerClose();
    channel.internalSink = undefined;
  };

  const sweep = () => {
    const now = Date.now();
    for (const channel of [...channels.values()]) {
      if (closed || !deps.machineHub.isConnected(channel.request.machineId)) {
        revoke(channel, 'runner_offline');
        continue;
      }
      const paired =
        channel.machine !== undefined &&
        (channel.client !== undefined || channel.internalSink !== undefined);
      if (
        !paired &&
        (channel.request.expiresAt <= now || now - channel.openedAt >= PAIR_TIMEOUT_MS)
      ) {
        revoke(channel, 'handshake_expired');
      }
    }
  };

  const timer = setInterval(sweep, 500);
  timer.unref();
  const offDisconnect = deps.machineHub.onDisconnect((machineId) => {
    for (const channel of [...channels.values()]) {
      if (channel.request.machineId === machineId) revoke(channel, 'runner_offline');
    }
  });

  const openInternalChannel = (input: {
    teamId: string;
    language?: string;
    preferredMachineId?: string;
    model?: string;
    vocabulary?: readonly string[];
    deviceId?: string | null;
    ttlMs?: number;
  }): { channel: TranscribeChannel; response: TranscribeSessionResponse } => {
    if (closed) {
      throw new TranscribeGatewayError(503, 'failed', 'Transcription gateway is closed');
    }
    const deviceId = input.deviceId ?? null;
    if (deviceStreamsOf(deps.db).isRevoked(deviceId)) {
      throw new TranscribeGatewayError(401, 'failed', 'Device was revoked');
    }
    sweep();
    const runner = selectCapableRunner(
      deps.db,
      deps.machineHub,
      input.teamId,
      input.preferredMachineId,
      input.model,
    );
    if (runner === null) {
      throw new TranscribeGatewayError(
        503,
        'no_capable_runner',
        'No online runner supports voice transcription',
        'system-speech',
      );
    }
    if (channels.size >= MAX_CHANNELS) {
      throw new TranscribeGatewayError(429, 'busy', 'Too many active transcription sessions');
    }

    const hints = collectVocabularyHints(deps.db, input.teamId, input.vocabulary);
    const now = Date.now();
    const ttlMs = Math.min(
      Math.max(Math.trunc(input.ttlMs ?? TRANSCRIBE_TOKEN_TTL_MS), 1_000),
      300_000,
    );
    const request: TranscribeChannelRequest = transcribeChannelRequestSchema.parse({
      id: randomBytes(32).toString('hex'),
      machineId: runner.id,
      sampleRate: TRANSCRIBE_SAMPLE_RATE,
      channels: TRANSCRIBE_CHANNELS,
      ...(input.language !== undefined && input.language.trim() !== ''
        ? { language: input.language.trim().slice(0, 32) }
        : {}),
      ...(input.model !== undefined ? { model: input.model } : {}),
      hints,
      expiresAt: now + ttlMs,
    });

    const channel: TranscribeChannel = {
      request,
      teamId: input.teamId,
      machineName: runner.displayName,
      openedAt: now,
      clientUsed: false,
      machineUsed: false,
      pendingToClient: [],
      pendingToMachine: [],
      bytesFromClient: 0,
      revoked: false,
      unbindDevice: () => {},
    };
    channels.set(request.id, channel);
    channel.unbindDevice = deviceStreamsOf(deps.db).bind(deviceId, () =>
      revoke(channel, 'device_revoked'),
    );

    if (
      !deps.machineHub.sendToMachine(runner.id, {
        type: 'machine.transcribe.open',
        channel: request,
      })
    ) {
      revoke(channel, 'runner_offline');
      throw new TranscribeGatewayError(
        503,
        'runner_offline',
        'Selected transcription runner went offline',
        'system-speech',
      );
    }

    const token = Buffer.from(
      deps.secretBox.seal(
        JSON.stringify({ purpose: CAP_PURPOSE, teamId: input.teamId, channel: request }),
      ),
    ).toString('base64url');
    return {
      channel,
      response: {
        channelId: request.id,
        machineId: runner.id,
        machineName: runner.displayName,
        wsPath: `/api/teams/${encodeURIComponent(input.teamId)}/transcriptions/ws/${request.id}`,
        wsProtocols: [`${CAP_PROTOCOL_PREFIX}${token}`],
        hintsCount: hints.length,
        expiresAt: request.expiresAt,
      },
    };
  };

  const flush = (socket: WebSocket | undefined, queue: QueuedFrame[]) => {
    if (socket?.readyState !== 1) return;
    while (queue.length > 0 && socket.readyState === 1) {
      const frame = queue.shift();
      if (!frame) break;
      try {
        socket.send(frame.data, { binary: frame.isBinary });
      } catch (err) {
        warnTranscribeWsError('flush queued frame failed', err);
      }
    }
  };

  const attachClientSocket = (channel: TranscribeChannel, ws: WebSocket) => {
    channel.client = ws;
    flush(ws, channel.pendingToClient);
    ws.on('message', (data, isBinary) => {
      if (channel.revoked) return;
      const payload = normalizeRawData(data, isBinary);
      if (isBinary) {
        const buf = payload as Buffer;
        channel.bytesFromClient += buf.byteLength;
        if (channel.bytesFromClient > TRANSCRIBE_MAX_AUDIO_BYTES) {
          try {
            ws.send(
              JSON.stringify({
                type: 'error',
                code: 'invalid_audio',
                message: 'Recording exceeds maximum audio size',
              }),
            );
          } catch (err) {
            warnTranscribeWsError('send invalid_audio error to client failed', err);
          }
          revoke(channel, 'invalid_audio');
          return;
        }
      }
      if (channel.machine?.readyState === 1) {
        try {
          channel.machine.send(payload, { binary: isBinary });
        } catch (err) {
          warnTranscribeWsError('forward client frame to machine failed', err);
        }
        return;
      }
      if (channel.pendingToMachine.length >= MAX_QUEUED_FRAMES) {
        revoke(channel, 'queue_overflow');
        return;
      }
      channel.pendingToMachine.push({ data: payload, isBinary });
    });
    ws.on('close', () => revoke(channel, 'client_closed'));
    ws.on('error', () => revoke(channel, 'client_error'));
  };

  const attachMachineSocket = (channel: TranscribeChannel, ws: WebSocket) => {
    channel.machine = ws;
    flush(ws, channel.pendingToMachine);
    channel.internalSink?.onRunnerReady();
    ws.on('message', (data, isBinary) => {
      if (channel.revoked) return;
      const payload = normalizeRawData(data, isBinary);
      if (!isBinary && channel.internalSink !== undefined) {
        channel.internalSink.onRunnerFrame(payload as string);
        return;
      }
      if (channel.client?.readyState === 1) {
        try {
          channel.client.send(payload, { binary: isBinary });
        } catch (err) {
          warnTranscribeWsError('forward machine frame to client failed', err);
        }
        return;
      }
      if (channel.pendingToClient.length >= MAX_QUEUED_FRAMES) {
        revoke(channel, 'queue_overflow');
        return;
      }
      channel.pendingToClient.push({ data: payload, isBinary });
    });
    ws.on('close', () => revoke(channel, 'runner_closed'));
    ws.on('error', () => revoke(channel, 'runner_error'));
  };

  const verifyClientToken = (token: string | null, teamId: string, channelId: string): boolean => {
    if (!token) return false;
    try {
      const raw = Buffer.from(token, 'base64url').toString('utf8');
      const parsed = clientCapabilitySchema.safeParse(JSON.parse(deps.secretBox.open(raw)));
      return (
        parsed.success &&
        parsed.data.teamId === teamId &&
        parsed.data.channel.id === channelId &&
        parsed.data.channel.expiresAt > Date.now()
      );
    } catch {
      return false;
    }
  };

  return {
    openSession(input) {
      return openInternalChannel(input).response;
    },
    async transcribeOnce(input) {
      const sampleRate = input.sampleRate ?? TRANSCRIBE_SAMPLE_RATE;
      const channelsCount = input.channels ?? TRANSCRIBE_CHANNELS;
      if (sampleRate !== TRANSCRIBE_SAMPLE_RATE || channelsCount !== TRANSCRIBE_CHANNELS) {
        throw new TranscribeGatewayError(400, 'invalid_audio', 'Expected 16 kHz mono PCM audio');
      }
      if (
        input.audio.byteLength === 0 ||
        input.audio.byteLength % 2 !== 0 ||
        input.audio.byteLength > TRANSCRIBE_MAX_AUDIO_BYTES
      ) {
        throw new TranscribeGatewayError(400, 'invalid_audio', 'Invalid PCM audio length');
      }

      const { channel, response } = openInternalChannel({
        teamId: input.teamId,
        ...(input.language !== undefined ? { language: input.language } : {}),
        ...(input.preferredMachineId !== undefined
          ? { preferredMachineId: input.preferredMachineId }
          : {}),
        ...(input.model !== undefined ? { model: input.model } : {}),
        ...(input.vocabulary !== undefined ? { vocabulary: input.vocabulary } : {}),
      });
      channel.clientUsed = true;

      const timeoutMs = input.timeoutMs ?? TRANSCRIBE_SESSION_TIMEOUT_MS;
      return new Promise<TranscriptionResponse>((resolve, reject) => {
        let settled = false;
        let sentAudio = false;
        const finish = (fn: () => void) => {
          if (settled) return;
          settled = true;
          clearTimeout(deadline);
          revoke(channel, 'done');
          fn();
        };
        const deadline = setTimeout(() => {
          finish(() =>
            reject(
              new TranscribeGatewayError(
                504,
                'timeout',
                'Voice transcription timed out',
                'system-speech',
              ),
            ),
          );
        }, timeoutMs);
        deadline.unref?.();

        const sendAudioAndCommit = () => {
          if (sentAudio || channel.revoked || channel.machine?.readyState !== 1) return;
          sentAudio = true;
          try {
            for (let offset = 0; offset < input.audio.byteLength; offset += CHUNK_BYTES) {
              const slice = input.audio.subarray(offset, offset + CHUNK_BYTES);
              channel.machine.send(slice, { binary: true });
            }
            channel.machine.send(JSON.stringify({ type: 'commit' }), { binary: false });
          } catch {
            finish(() =>
              reject(
                new TranscribeGatewayError(
                  502,
                  'runner_offline',
                  'Failed to send audio to transcription runner',
                  'system-speech',
                ),
              ),
            );
          }
        };

        channel.internalSink = {
          onRunnerReady: () => {
            sendAudioAndCommit();
          },
          onRunnerFrame: (raw) => {
            let decoded: unknown;
            try {
              decoded = JSON.parse(raw);
            } catch {
              return;
            }
            const parsed = transcribeRunnerFrameSchema.safeParse(decoded);
            if (!parsed.success) return;
            if (parsed.data.type === 'ready') {
              sendAudioAndCommit();
              return;
            }
            if (parsed.data.type === 'final') {
              const text = parsed.data.text;
              finish(() =>
                resolve({
                  text,
                  machineId: response.machineId,
                  machineName: response.machineName,
                  hintsUsed: response.hintsCount,
                }),
              );
              return;
            }
            if (parsed.data.type === 'error') {
              const { code, message } = parsed.data;
              const status = code === 'busy' ? 409 : code === 'invalid_audio' ? 400 : 503;
              const fallback =
                code === 'engine_unavailable' || code === 'runner_offline'
                  ? 'system-speech'
                  : 'none';
              finish(() => reject(new TranscribeGatewayError(status, code, message, fallback)));
            }
          },
          onRunnerClose: () => {
            if (!settled) {
              finish(() =>
                reject(
                  new TranscribeGatewayError(
                    502,
                    'runner_offline',
                    'Transcription runner disconnected',
                    'system-speech',
                  ),
                ),
              );
            }
          },
        };
      });
    },
    attach(server) {
      if (servers.has(server)) return;
      const upgrade = (request: IncomingMessage, socket: Duplex, head: Buffer) => {
        let url: URL;
        try {
          url = new URL(request.url ?? '/', 'http://transcribe.invalid');
        } catch {
          socket.destroy();
          return;
        }
        const parsedPath = parseUpgradePath(url.pathname);
        if (parsedPath === null) return;
        claimUpgrade(request);

        const channel = channels.get(parsedPath.channelId);
        if (!channel || channel.revoked) {
          socket.end('HTTP/1.1 404 Not Found\r\nConnection: close\r\nContent-Length: 0\r\n\r\n');
          return;
        }

        if (parsedPath.side === 'client') {
          const hasOrigin =
            typeof request.headers.origin === 'string' && request.headers.origin !== '';
          if (hasOrigin && !isSameOriginRequest(request, deps.trustedProxies)) {
            socket.end('HTTP/1.1 403 Forbidden\r\nConnection: close\r\nContent-Length: 0\r\n\r\n');
            return;
          }
          const protocols = (request.headers['sec-websocket-protocol'] ?? '')
            .split(',')
            .map((v) => v.trim())
            .filter((v) => v !== '');
          const caps = protocols.filter((v) => v.startsWith(CAP_PROTOCOL_PREFIX));
          const token =
            caps.length === 1
              ? (caps[0]?.slice(CAP_PROTOCOL_PREFIX.length) ?? null)
              : caps.length === 0
                ? url.searchParams.get('token')
                : null;
          if (
            channel.clientUsed ||
            channel.teamId !== parsedPath.teamId ||
            !verifyClientToken(token, parsedPath.teamId, parsedPath.channelId)
          ) {
            socket.end(
              'HTTP/1.1 401 Unauthorized\r\nConnection: close\r\nContent-Length: 0\r\n\r\n',
            );
            return;
          }
          channel.clientUsed = true;
          sockets.handleUpgrade(request, socket, head, (ws) => {
            attachClientSocket(channel, ws);
          });
          return;
        }

        const auth = request.headers.authorization;
        const token =
          typeof auth === 'string' && auth.startsWith('Bearer ')
            ? auth.slice('Bearer '.length).trim()
            : '';
        const machineRow = token ? findMachineByBearer(deps.db, deps.secretBox, token) : undefined;
        if (
          channel.machineUsed ||
          !machineRow ||
          machineRow.retiredAt !== null ||
          machineRow.id !== channel.request.machineId
        ) {
          socket.end('HTTP/1.1 401 Unauthorized\r\nConnection: close\r\nContent-Length: 0\r\n\r\n');
          return;
        }
        channel.machineUsed = true;
        sockets.handleUpgrade(request, socket, head, (ws) => {
          attachMachineSocket(channel, ws);
        });
      };
      server.on('upgrade', upgrade);
      servers.set(server, upgrade);
    },
    close() {
      if (closed) return;
      closed = true;
      clearInterval(timer);
      offDisconnect();
      for (const channel of [...channels.values()]) revoke(channel, 'server_shutdown');
      for (const [server, listener] of servers) server.off('upgrade', listener);
      servers.clear();
      sockets.close();
      deps.log?.('transcribe gateway closed');
    },
  };
}
