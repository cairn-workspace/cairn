import { linkSync, mkdirSync, readFileSync, unlinkSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import {
  generateStaticKeypair,
  NoiseHttpTunnelServer,
  type NoiseKeypair,
  NoiseNKResponder,
} from '@cairn/shared/node';

function toBase64Url(bytes: Uint8Array): string {
  return Buffer.from(bytes).toString('base64url');
}

function fromBase64Url(encoded: string): Uint8Array {
  return new Uint8Array(Buffer.from(encoded, 'base64url'));
}

const KEY_FILE_MODE = 0o600;
const KEY_BYTES = 32;
const DEFAULT_RECONNECT_DELAY_MS = 1_500;
const MAX_RECONNECT_DELAY_MS = 30_000;

export interface RelaySocketLike {
  readonly readyState: number;
  send(data: Uint8Array): void;
  close(code?: number, reason?: string): void;
  onMessage(listener: (data: Uint8Array) => void): void;
  onClose(listener: (code: number, reason: string) => void): void;
}

export interface E2eeRelayBridgeOptions {
  relayUrl?: string;
  roomId: string;
  keyPair: NoiseKeypair;
  handler: (request: Request) => Promise<Response>;
  connectSocket?: (url: string) => RelaySocketLike;
  reconnectDelayMs?: number;
  onRehandshake?: (reason: string) => void;
  onClose?: (code: number, reason: string) => void;
}

export interface E2eeRelayBridge {
  readonly roomId: string;
  readonly relayUrl?: string;
  readonly responderPublicKey: string;
  start(): void;
  stop(): void;
  isConnected(): boolean;
  revokeActiveSessions(reason?: string): void;
}

export function relayKeyPathOf(dataDir: string): string {
  return join(dataDir, 'relay-noise-key.json');
}

export function relayRoomIdOf(environmentId: string): string {
  const sanitized = environmentId.replace(/[^A-Za-z0-9_-]/g, '');
  const base = sanitized.length >= 4 ? sanitized : `${sanitized}0000`.slice(0, 4);
  return `cairn_${base}`.slice(0, 128);
}

function readValidKeyPair(path: string): NoiseKeypair | null {
  let raw: string;
  try {
    raw = readFileSync(path, 'utf8');
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return null;
    throw error;
  }
  try {
    const parsed = JSON.parse(raw) as { publicKey?: unknown; privateKey?: unknown };
    if (typeof parsed.publicKey !== 'string' || typeof parsed.privateKey !== 'string') return null;
    const publicKey = fromBase64Url(parsed.publicKey);
    const privateKey = fromBase64Url(parsed.privateKey);
    if (publicKey.length !== KEY_BYTES || privateKey.length !== KEY_BYTES) return null;
    return { publicKey, privateKey };
  } catch {
    return null;
  }
}

export function loadOrCreateRelayKeyPair(path: string): NoiseKeypair {
  const existing = readValidKeyPair(path);
  if (existing !== null) return existing;
  mkdirSync(dirname(path), { recursive: true });
  const candidate = generateStaticKeypair();
  const encoded = `${JSON.stringify({
    publicKey: toBase64Url(candidate.publicKey),
    privateKey: toBase64Url(candidate.privateKey),
  })}\n`;
  const temp = `${path}.${process.pid}.${Date.now().toString(36)}.tmp`;
  writeFileSync(temp, encoded, { mode: KEY_FILE_MODE });
  try {
    try {
      linkSync(temp, path);
      return candidate;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error;
    }
    const winner = readValidKeyPair(path);
    if (winner !== null) return winner;
    unlinkSync(path);
    linkSync(temp, path);
    return candidate;
  } finally {
    try {
      unlinkSync(temp);
    } catch {}
  }
}

function defaultConnectSocket(url: string): RelaySocketLike {
  const ws = new WebSocket(url);
  ws.binaryType = 'arraybuffer';
  return {
    get readyState() {
      return ws.readyState;
    },
    send(data: Uint8Array) {
      ws.send(data);
    },
    close(code?: number, reason?: string) {
      ws.close(code, reason);
    },
    onMessage(listener: (data: Uint8Array) => void) {
      ws.addEventListener('message', (event) => {
        const payload = event.data;
        if (payload instanceof ArrayBuffer) {
          listener(new Uint8Array(payload));
        } else if (ArrayBuffer.isView(payload)) {
          listener(new Uint8Array(payload.buffer, payload.byteOffset, payload.byteLength));
        } else if (typeof payload === 'string') {
          listener(fromBase64Url(payload));
        }
      });
    },
    onClose(listener: (code: number, reason: string) => void) {
      ws.addEventListener('close', (event) => {
        listener(event.code, event.reason);
      });
    },
  };
}

export function createE2eeRelayBridge(options: E2eeRelayBridgeOptions): E2eeRelayBridge {
  const responderPublicKey = toBase64Url(options.keyPair.publicKey);
  const connectSocket = options.connectSocket ?? defaultConnectSocket;
  const baseDelayMs = options.reconnectDelayMs ?? DEFAULT_RECONNECT_DELAY_MS;
  let socket: RelaySocketLike | null = null;
  let responder: NoiseNKResponder | null = null;
  let tunnel: NoiseHttpTunnelServer | null = null;
  let stopped = true;
  let reconnectTimer: ReturnType<typeof setTimeout> | null = null;
  let reconnectAttempt = 0;

  const clearReconnectTimer = () => {
    if (reconnectTimer !== null) {
      clearTimeout(reconnectTimer);
      reconnectTimer = null;
    }
  };

  const resetHandshake = () => {
    tunnel = null;
    responder = new NoiseNKResponder(options.keyPair);
  };

  const scheduleReconnect = () => {
    if (stopped || options.relayUrl === undefined) return;
    clearReconnectTimer();
    const delay = Math.min(baseDelayMs * 2 ** reconnectAttempt, MAX_RECONNECT_DELAY_MS);
    reconnectAttempt += 1;
    reconnectTimer = setTimeout(() => {
      reconnectTimer = null;
      connect();
    }, delay);
    reconnectTimer.unref?.();
  };

  const connect = () => {
    if (stopped || options.relayUrl === undefined) return;
    const base = options.relayUrl.replace(/\/+$/, '');
    const url = `${base}/rooms/${encodeURIComponent(options.roomId)}?role=host`;
    const activeSocket = connectSocket(url);
    socket = activeSocket;
    resetHandshake();

    activeSocket.onMessage((frame) => {
      if (socket !== activeSocket || stopped) return;
      if (tunnel === null) {
        try {
          const activeResponder = responder ?? new NoiseNKResponder(options.keyPair);
          activeResponder.readMessage1(frame);
          const message = activeResponder.writeMessage2();
          const session = activeResponder.split();
          activeSocket.send(message);
          reconnectAttempt = 0;
          tunnel = new NoiseHttpTunnelServer(
            session,
            (wire) => {
              if (socket === activeSocket && activeSocket.readyState === 1) {
                activeSocket.send(wire);
              }
            },
            options.handler,
            {
              onRehandshakeRequired: (reason) => {
                resetHandshake();
                options.onRehandshake?.(reason);
              },
              onRevoked: () => {
                resetHandshake();
              },
            },
          );
        } catch {
          resetHandshake();
        }
        return;
      }

      try {
        tunnel.onFrame(frame);
      } catch {
        resetHandshake();
        options.onRehandshake?.('decrypt_error');
      }
    });

    activeSocket.onClose((code, reason) => {
      if (socket !== activeSocket) return;
      socket = null;
      tunnel = null;
      responder = null;
      options.onClose?.(code, reason);
      if (!stopped) {
        scheduleReconnect();
      }
    });
  };

  return {
    roomId: options.roomId,
    ...(options.relayUrl !== undefined ? { relayUrl: options.relayUrl } : {}),
    responderPublicKey,
    start() {
      if (options.relayUrl === undefined || !stopped) return;
      stopped = false;
      reconnectAttempt = 0;
      connect();
    },
    stop() {
      stopped = true;
      clearReconnectTimer();
      const activeSocket = socket;
      socket = null;
      tunnel = null;
      responder = null;
      try {
        activeSocket?.close(1000, 'bridge_stopped');
      } catch {}
    },
    isConnected() {
      return socket !== null && socket.readyState === 1;
    },
    revokeActiveSessions(reason = 'device_revoked') {
      const activeTunnel = tunnel;
      const activeSocket = socket;
      tunnel = null;
      responder = null;
      if (activeTunnel !== null) {
        activeTunnel.revoke(reason);
      }
      if (activeSocket !== null) {
        try {
          activeSocket.close(1008, reason);
        } catch {}
      }
    },
  };
}
