import { randomBytes } from 'node:crypto';
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname } from 'node:path';
import { stripTrailingSlashes } from '../../tools/text.js';

export const MAX_SYSTEM_IDLE_SEC = 10_000_000;
export const CLIENT_ID_FILENAME = 'desktop-client-id';

const DEFAULT_THROTTLE_MS = 1_000;
const DEFAULT_IDLE_BUCKET_SEC = 15;

export interface PresenceTransitionInput {
  mainWindowOpen: boolean;
  focused: boolean;
  locked: boolean;
  sleeping: boolean;
  systemIdleSec: number;
  activeThreadId: string | null;
  canNotify: boolean;
  automation?: boolean;
}

export interface ServerPresencePostPayload {
  clientId: string;
  kind: 'desktop';
  focused: boolean;
  activeThreadId: string | null;
  screenLocked: boolean;
  systemIdleSec: number;
  canNotify: boolean;
  seq: number;
  automation?: boolean;
}

export interface ServerPresenceDeletePayload {
  clientId: string;
  seq: number;
}

export interface PresenceTransport {
  post(teamId: string, payload: ServerPresencePostPayload): Promise<void>;
  clear(teamId: string, payload: ServerPresenceDeletePayload): Promise<void>;
}

export interface FetchPresenceTransportOptions {
  baseUrl: string;
  getAuthHeaders?: () => Record<string, string>;
  fetchImpl?: typeof fetch;
}

export interface PresenceReporterOptions {
  clientId: string;
  teamId: string;
  transport: PresenceTransport;
  throttleMs?: number;
  idleBucketSec?: number;
  now?: () => number;
  setTimer?: (cb: () => void, ms: number) => number;
  clearTimer?: (id: number) => void;
}

export interface PresenceReporter {
  report(input: PresenceTransitionInput): Promise<void>;
  flush(): Promise<void>;
  clear(): Promise<void>;
  dispose(): void;
}

export function generateDesktopClientId(platform: NodeJS.Platform = process.platform): string {
  const prefix = platform === 'darwin' ? 'nsh-mac' : 'nsh-desktop';
  return `${prefix}-${randomBytes(8).toString('hex')}`;
}

export function loadOrCreateDesktopClientId(
  filePath: string,
  platform: NodeJS.Platform = process.platform,
): string {
  try {
    const raw = readFileSync(filePath, 'utf8').trim();
    if (raw.length > 0 && raw.length <= 128) return raw;
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code !== 'ENOENT') {
      console.warn(
        `[cairn-presence] failed to read desktop client id: ${err instanceof Error ? err.message : String(err)}`,
      );
    }
  }
  const generated = generateDesktopClientId(platform);
  try {
    mkdirSync(dirname(filePath), { recursive: true });
    writeFileSync(filePath, `${generated}\n`, { encoding: 'utf8', mode: 0o600 });
  } catch (err) {
    console.warn(
      `[cairn-presence] failed to persist desktop client id: ${err instanceof Error ? err.message : String(err)}`,
    );
  }
  return generated;
}

export function createFetchPresenceTransport(
  options: FetchPresenceTransportOptions,
): PresenceTransport {
  const base = stripTrailingSlashes(options.baseUrl);
  const fetchImpl = options.fetchImpl ?? fetch;
  const endpointFor = (teamId: string) =>
    `${base}/api/teams/${encodeURIComponent(teamId)}/presence`;

  const send = async (method: 'POST' | 'DELETE', teamId: string, body: unknown): Promise<void> => {
    const headers: Record<string, string> = {
      'content-type': 'application/json',
      ...(options.getAuthHeaders?.() ?? {}),
    };
    const response = await fetchImpl(endpointFor(teamId), {
      method,
      headers,
      body: JSON.stringify(body),
    });
    if (!response.ok) {
      throw new Error(`Presence ${method} failed with HTTP ${response.status}`);
    }
  };

  return {
    post: (teamId, payload) => send('POST', teamId, payload),
    clear: (teamId, payload) => send('DELETE', teamId, payload),
  };
}

function clampIdleSec(value: number, bucketSec: number): number {
  const finite = Number.isFinite(value) && value >= 0 ? Math.floor(value) : 0;
  const bounded = Math.min(MAX_SYSTEM_IDLE_SEC, finite);
  if (bucketSec <= 1) return bounded;
  return Math.floor(bounded / bucketSec) * bucketSec;
}

function presenceFingerprint(payload: Omit<ServerPresencePostPayload, 'seq'>): string {
  return JSON.stringify([
    payload.clientId,
    payload.kind,
    payload.focused,
    payload.activeThreadId,
    payload.screenLocked,
    payload.systemIdleSec,
    payload.canNotify,
    payload.automation === true,
  ]);
}

export function createPresenceReporter(options: PresenceReporterOptions): PresenceReporter {
  const throttleMs = Math.max(0, options.throttleMs ?? DEFAULT_THROTTLE_MS);
  const idleBucketSec = Math.max(1, options.idleBucketSec ?? DEFAULT_IDLE_BUCKET_SEC);
  const now = options.now ?? (() => Date.now());
  const setTimer = options.setTimer ?? ((cb, ms) => Number(setTimeout(cb, ms)));
  const clearTimer = options.clearTimer ?? ((id) => clearTimeout(id));

  let seq = 0;
  let lastSentAt = -Infinity;
  let lastFingerprint: string | null = null;
  let pending: Omit<ServerPresencePostPayload, 'seq'> | null = null;
  let timerId: number | null = null;
  let disposed = false;

  const nextSeq = (): number => {
    const currentNow = Math.max(1, Math.floor(now()));
    seq = Math.max(seq + 1, currentNow);
    return seq;
  };

  const cancelTimer = (): void => {
    if (timerId !== null) {
      clearTimer(timerId);
      timerId = null;
    }
  };

  const deliver = async (body: Omit<ServerPresencePostPayload, 'seq'>): Promise<void> => {
    const fp = presenceFingerprint(body);
    if (fp === lastFingerprint) return;
    lastFingerprint = fp;
    lastSentAt = now();
    await options.transport.post(options.teamId, { ...body, seq: nextSeq() });
  };

  const flush = async (): Promise<void> => {
    cancelTimer();
    const next = pending;
    pending = null;
    if (next === null || disposed) return;
    await deliver(next);
  };

  const report = async (input: PresenceTransitionInput): Promise<void> => {
    if (disposed) return;
    const screenLocked = input.locked || input.sleeping;
    const focused = input.mainWindowOpen && input.focused && !screenLocked;
    const body: Omit<ServerPresencePostPayload, 'seq'> = {
      clientId: options.clientId,
      kind: 'desktop',
      focused,
      activeThreadId: input.activeThreadId,
      screenLocked,
      systemIdleSec: clampIdleSec(input.systemIdleSec, idleBucketSec),
      canNotify: input.canNotify,
      ...(input.automation === undefined ? {} : { automation: input.automation }),
    };

    const fp = presenceFingerprint(body);
    if (pending === null && fp === lastFingerprint) return;

    const elapsed = now() - lastSentAt;
    if (elapsed >= throttleMs) {
      cancelTimer();
      pending = null;
      await deliver(body);
      return;
    }

    pending = body;
    if (timerId === null) {
      const waitMs = Math.max(1, throttleMs - elapsed);
      timerId = setTimer(() => {
        timerId = null;
        void flush().catch(() => {});
      }, waitMs);
    }
  };

  const clear = async (): Promise<void> => {
    cancelTimer();
    pending = null;
    lastFingerprint = null;
    await options.transport.clear(options.teamId, {
      clientId: options.clientId,
      seq: nextSeq(),
    });
  };

  const dispose = (): void => {
    disposed = true;
    cancelTimer();
    pending = null;
  };

  return { report, flush, clear, dispose };
}
