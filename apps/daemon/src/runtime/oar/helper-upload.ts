import { appendFileSync, existsSync, readdirSync, readFileSync, rmSync, statSync } from 'node:fs';
import { join } from 'node:path';
import type { Session, TurnOutcome } from '@cairn/oar-runtime';
import { mapOarRawEvent } from '@cairn/oar-runtime';
import {
  isTerminalOarAppendError,
  OarStreamRecordPump,
  responseErrorCodeOf,
} from '@cairn/oar-runtime/record-pump';
import {
  CLIENT_ERROR_CODES,
  sleep as defaultSleep,
  type HarnessRuntime,
  type HelperWorkspaceMode,
  type MachineOarHelperRegisterBody,
  type MachineOarHelperWaitSlotResponse,
  machineApiPath,
  type OarSessionStatus,
  type StreamAppendRequest,
  type StreamAppendResponse,
  type StreamCreateSessionResponse,
  type StreamRecordInput,
} from '@cairn/shared';
import { ensurePrivateDir, writePrivateFile } from '../../private-fs.js';
import { COMPACT_SLACK_LINES, ORPHAN_SPOOL_MAX_AGE_MS } from './lifecycle-store.js';

const RETRY_BASE_MS = 200;
const RETRY_CAP_MS = 5_000;
const WAIT_SLOT_TIMEOUT_MS = 20_000;
const BACKFILL_BATCH_SIZE = 100;
const SPOOL_PREFIX = 'helper-';
const SPOOL_SUFFIX = '.jsonl';
const CLOSED_BY_SERVER: readonly string[] = [
  CLIENT_ERROR_CODES.sessionClosed,
  CLIENT_ERROR_CODES.sessionNotFound,
  CLIENT_ERROR_CODES.staleRunEpoch,
];

export interface HelperUploadTransport {
  post<T>(path: string, body: unknown): Promise<T>;
}

export type UploadableSession = Pick<Session, 'id' | 'rawEvents' | 'events' | 'status'>;

export interface HelperSpoolRecord extends StreamRecordInput {
  readonly sessionId: string;
  readonly runEpoch: number;
}

export interface HelperSpoolEntry {
  readonly sessionId: string;
  readonly runEpoch: number;
  readonly records: readonly StreamRecordInput[];
}

export interface HelperSpoolStore {
  readonly directory: string;
  append(sessionId: string, runEpoch: number, records: readonly StreamRecordInput[]): void;
  trim(sessionId: string, runEpoch: number, remaining: readonly StreamRecordInput[]): void;
  discard(sessionId: string): void;
  listPending(): readonly HelperSpoolEntry[];
}

export interface HelperRegistrationResult {
  readonly sessionId: string;
  readonly queued: boolean;
}

export interface HelperUploadOptions {
  readonly transport: HelperUploadTransport;
  readonly parentSessionId: string;
  readonly parentRunEpoch: number;
  readonly helperKey: string;
  readonly runtime: string;
  readonly workspaceMode: HelperWorkspaceMode;
  readonly session: UploadableSession;
  readonly sessionId?: string | undefined;
  readonly spool?: HelperSpoolStore | undefined;
  readonly onClosedByServer: () => void;
  readonly onError?: ((error: unknown) => void) | undefined;
  readonly sleep?: (ms: number) => Promise<unknown>;
}

export interface HelperUpload {
  end(): void;
  settled(): Promise<void>;
}

function spoolPath(directory: string, sessionId: string): string {
  return join(directory, `${SPOOL_PREFIX}${encodeURIComponent(sessionId)}${SPOOL_SUFFIX}`);
}

function encodeSpoolLines(
  sessionId: string,
  runEpoch: number,
  records: readonly StreamRecordInput[],
): string {
  return records
    .map((record) => `${JSON.stringify({ ...record, sessionId, runEpoch })}\n`)
    .join('');
}

function isSpoolRecord(value: unknown): value is HelperSpoolRecord {
  if (typeof value !== 'object' || value === null) return false;
  const r = value as Record<string, unknown>;
  return (
    typeof r.sessionId === 'string' &&
    r.sessionId.length > 0 &&
    Number.isInteger(r.runEpoch) &&
    Number.isInteger(r.oarSeq) &&
    typeof r.at === 'number' &&
    typeof r.kind === 'string'
  );
}

function sweepOrphanHelperSpools(directory: string, now: number): void {
  let names: string[];
  try {
    names = readdirSync(directory);
  } catch {
    return;
  }
  for (const name of names) {
    if (!name.startsWith(SPOOL_PREFIX) || !name.endsWith(SPOOL_SUFFIX)) continue;
    const path = join(directory, name);
    try {
      if (now - statSync(path).mtimeMs > ORPHAN_SPOOL_MAX_AGE_MS) rmSync(path, { force: true });
    } catch (err) {
      console.warn('[helper-upload] failed to clean orphan spool file', {
        path,
        err: err instanceof Error ? err.message : String(err),
      });
    }
  }
}

function readSpoolFile(path: string): {
  records: HelperSpoolRecord[];
  complete: boolean;
  lines: number;
} {
  if (!existsSync(path)) return { records: [], complete: true, lines: 0 };
  try {
    const raw = readFileSync(path, 'utf8');
    const records: HelperSpoolRecord[] = [];
    let lines = 0;
    let corruptedLines = 0;
    for (const line of raw.split('\n')) {
      if (line === '') continue;
      lines += 1;
      try {
        const parsed: unknown = JSON.parse(line);
        if (isSpoolRecord(parsed)) records.push(parsed);
      } catch {
        corruptedLines += 1;
      }
    }
    if (corruptedLines > 0) {
      console.warn(
        `[cairn-daemon] helper-upload: skipped ${corruptedLines} corrupted spool line(s) in ${path}`,
      );
    }
    return { records, complete: raw.length === 0 || raw.endsWith('\n'), lines };
  } catch (error) {
    console.warn(
      `[cairn-daemon] helper-upload: failed to read spool ${path}: ${error instanceof Error ? error.message : String(error)}`,
    );
    return { records: [], complete: false, lines: 0 };
  }
}

export function createHelperSpoolStore(homeDir: string): HelperSpoolStore {
  const directory = join(homeDir, 'oar', 'helper-spool');
  sweepOrphanHelperSpools(directory, Date.now());
  const spoolLines = new Map<string, number>();
  let directoryReady = false;
  const ensureDirOnce = (): void => {
    if (directoryReady) return;
    ensurePrivateDir(directory);
    directoryReady = true;
  };
  const rewrite = (
    sessionId: string,
    runEpoch: number,
    records: readonly StreamRecordInput[],
  ): void => {
    ensureDirOnce();
    writePrivateFile(
      spoolPath(directory, sessionId),
      encodeSpoolLines(sessionId, runEpoch, records),
    );
    spoolLines.set(sessionId, records.length);
  };
  return {
    directory,
    append(sessionId, runEpoch, records) {
      if (records.length === 0) return;
      ensureDirOnce();
      const path = spoolPath(directory, sessionId);
      if (!spoolLines.has(sessionId)) {
        const existing = readSpoolFile(path);
        if (!existing.complete) {
          const prior = existing.records.map(({ sessionId: _s, runEpoch: _e, ...rest }) => rest);
          return rewrite(sessionId, runEpoch, [...prior, ...records]);
        }
        spoolLines.set(sessionId, existing.lines);
      }
      appendFileSync(path, encodeSpoolLines(sessionId, runEpoch, records), { mode: 0o600 });
      spoolLines.set(sessionId, (spoolLines.get(sessionId) ?? 0) + records.length);
    },
    trim(sessionId, runEpoch, remaining) {
      if (remaining.length === 0) {
        rmSync(spoolPath(directory, sessionId), { force: true });
        spoolLines.set(sessionId, 0);
        return;
      }
      const lines = spoolLines.get(sessionId);
      if (lines === undefined || lines > remaining.length * 2 + COMPACT_SLACK_LINES) {
        rewrite(sessionId, runEpoch, remaining);
      }
    },
    discard(sessionId) {
      rmSync(spoolPath(directory, sessionId), { force: true });
      spoolLines.delete(sessionId);
    },
    listPending() {
      let names: string[];
      try {
        names = readdirSync(directory);
      } catch {
        return [];
      }
      const entries: HelperSpoolEntry[] = [];
      for (const name of names) {
        if (!name.startsWith(SPOOL_PREFIX) || !name.endsWith(SPOOL_SUFFIX)) continue;
        const { records } = readSpoolFile(join(directory, name));
        if (records.length === 0) {
          rmSync(join(directory, name), { force: true });
          continue;
        }
        const byEpoch = new Map<string, Map<number, StreamRecordInput>>();
        for (const item of records) {
          const key = `${item.sessionId}\0${item.runEpoch}`;
          let seqMap = byEpoch.get(key);
          if (!seqMap) {
            seqMap = new Map();
            byEpoch.set(key, seqMap);
          }
          if (!seqMap.has(item.oarSeq)) {
            const { sessionId: _s, runEpoch: _e, ...rest } = item;
            seqMap.set(item.oarSeq, rest);
          }
        }
        for (const [key, seqMap] of byEpoch) {
          const split = key.lastIndexOf('\0');
          const sessionId = key.slice(0, split);
          const runEpoch = Number.parseInt(key.slice(split + 1), 10);
          const ordered = [...seqMap.entries()]
            .sort((a, b) => a[0] - b[0])
            .map(([, record]) => record);
          if (ordered.length > 0) {
            entries.push({ sessionId, runEpoch, records: ordered });
          }
        }
      }
      return entries;
    },
  };
}

export async function registerHelperWithServer(
  transport: HelperUploadTransport,
  options: {
    readonly parentSessionId: string;
    readonly parentRunEpoch: number;
    readonly helperKey: string;
    readonly runtime: string;
    readonly workspaceMode: HelperWorkspaceMode;
    readonly onError?: ((error: unknown) => void) | undefined;
  },
): Promise<HelperRegistrationResult | undefined> {
  const body: MachineOarHelperRegisterBody = {
    parentRunEpoch: options.parentRunEpoch,
    helperKey: options.helperKey,
    runtime: options.runtime as HarnessRuntime,
    workspaceMode: options.workspaceMode,
  };
  try {
    const created = await transport.post<StreamCreateSessionResponse>(
      machineApiPath.oarSessionHelpers(options.parentSessionId),
      body,
    );
    return {
      sessionId: created.session.id,
      queued: created.session.queuedAt !== null && created.session.queuedAt !== undefined,
    };
  } catch (error) {
    options.onError?.(error);
    return undefined;
  }
}

export async function waitForHelperSlotOnServer(
  transport: HelperUploadTransport,
  sessionId: string,
  signal: AbortSignal,
  options?: {
    readonly timeoutMs?: number;
    readonly sleep?: (ms: number) => Promise<unknown>;
    readonly onError?: ((error: unknown) => void) | undefined;
  },
): Promise<'admitted' | 'cancelled'> {
  const sleep = options?.sleep ?? defaultSleep;
  const timeoutMs = options?.timeoutMs ?? WAIT_SLOT_TIMEOUT_MS;
  let backoff = RETRY_BASE_MS;
  while (!signal.aborted) {
    try {
      const response = await transport.post<MachineOarHelperWaitSlotResponse>(
        machineApiPath.oarSessionWaitSlot(sessionId),
        { timeoutMs },
      );
      backoff = RETRY_BASE_MS;
      if (response.status === 'admitted') return 'admitted';
      if (response.status === 'cancelled') return 'cancelled';
    } catch (error) {
      if (signal.aborted) return 'cancelled';
      const code = responseErrorCodeOf(error);
      if (code !== undefined && CLOSED_BY_SERVER.includes(code)) return 'cancelled';
      if (isTerminalOarAppendError(error)) {
        options?.onError?.(error);
        return 'cancelled';
      }
      await sleep(backoff);
      backoff = Math.min(backoff * 2, RETRY_CAP_MS);
    }
  }
  return 'cancelled';
}

export async function reportHelperStatusOnServer(
  transport: HelperUploadTransport,
  options: {
    readonly sessionId: string;
    readonly runEpoch: number;
    readonly status: OarSessionStatus;
    readonly maxAttempts?: number;
    readonly sleep?: (ms: number) => Promise<unknown>;
    readonly onError?: ((error: unknown) => void) | undefined;
  },
): Promise<void> {
  const sleep = options.sleep ?? defaultSleep;
  const maxAttempts = Math.max(1, options.maxAttempts ?? 4);
  let backoff = RETRY_BASE_MS;
  for (let attempt = 0; attempt < maxAttempts; attempt += 1) {
    try {
      await transport.post(machineApiPath.oarSessionStatus(options.sessionId), {
        sessionId: options.sessionId,
        status: options.status,
        runEpoch: options.runEpoch,
      });
      return;
    } catch (error) {
      if (isTerminalOarAppendError(error)) {
        const code = responseErrorCodeOf(error);
        if (code === undefined || !CLOSED_BY_SERVER.includes(code)) {
          options.onError?.(error);
        }
        return;
      }
      if (attempt + 1 >= maxAttempts) {
        options.onError?.(error);
        return;
      }
      await sleep(backoff);
      backoff = Math.min(backoff * 2, RETRY_CAP_MS);
    }
  }
}

export async function backfillHelperSpools(options: {
  readonly store: HelperSpoolStore;
  readonly transport: HelperUploadTransport;
  readonly signal?: AbortSignal | undefined;
  readonly sleep?: (ms: number) => Promise<unknown>;
  readonly onError?: ((error: unknown) => void) | undefined;
}): Promise<number> {
  const sleep = options.sleep ?? defaultSleep;
  const pending = options.store.listPending();
  let backfilled = 0;
  for (const entry of pending) {
    if (options.signal?.aborted) break;
    let offset = 0;
    let abandoned = false;
    while (offset < entry.records.length && !options.signal?.aborted) {
      const batch = entry.records.slice(offset, offset + BACKFILL_BATCH_SIZE);
      let backoff = RETRY_BASE_MS;
      let sent = false;
      while (!sent && !options.signal?.aborted) {
        try {
          await options.transport.post<StreamAppendResponse>(
            machineApiPath.oarSessionAppend(entry.sessionId),
            {
              sessionId: entry.sessionId,
              runEpoch: entry.runEpoch,
              records: batch,
              backfill: true,
            },
          );
          sent = true;
          offset += batch.length;
        } catch (error) {
          if (isTerminalOarAppendError(error)) {
            options.onError?.(error);
            options.store.discard(entry.sessionId);
            abandoned = true;
            break;
          }
          await sleep(backoff);
          backoff = Math.min(backoff * 2, RETRY_CAP_MS);
        }
      }
      if (abandoned) break;
    }
    if (abandoned || options.signal?.aborted) continue;
    try {
      await options.transport.post(machineApiPath.oarSessionStatus(entry.sessionId), {
        sessionId: entry.sessionId,
        status: 'interrupted' as OarSessionStatus,
        runEpoch: entry.runEpoch,
      });
    } catch (error) {
      console.warn(
        `[cairn-daemon] helper-upload: failed to post interrupted backfill status for session ${entry.sessionId}: ${error instanceof Error ? error.message : String(error)}`,
      );
    }
    options.store.discard(entry.sessionId);
    backfilled += 1;
  }
  return backfilled;
}

function endedStatus(outcome: TurnOutcome['kind'] | undefined): OarSessionStatus {
  if (outcome === 'completed') return 'completed';
  return outcome === 'failed' ? 'failed' : 'interrupted';
}

export function uploadHelperSession(options: HelperUploadOptions): HelperUpload {
  const { session, transport, parentRunEpoch: runEpoch, spool } = options;
  const sleep = options.sleep ?? defaultSleep;
  let sessionId: string | undefined = options.sessionId;
  let closed = false;
  let ended = false;
  let turnOpen = true;
  let nextOarSeq = 0;
  let lastOutcome: TurnOutcome['kind'] | undefined;

  const refused = (error: unknown): void => {
    if (closed) return;
    closed = true;
    if (sessionId !== undefined) spool?.discard(sessionId);
    const code = responseErrorCodeOf(error);
    if (code !== undefined && CLOSED_BY_SERVER.includes(code)) options.onClosedByServer();
    else options.onError?.(error);
  };

  const registered = async (): Promise<string> => {
    if (sessionId !== undefined) return sessionId;
    const body: MachineOarHelperRegisterBody = {
      parentRunEpoch: runEpoch,
      helperKey: options.helperKey,
      runtime: options.runtime as HarnessRuntime,
      runtimeSessionId: session.id,
      workspaceMode: options.workspaceMode,
    };
    const created = await transport.post<StreamCreateSessionResponse>(
      machineApiPath.oarSessionHelpers(options.parentSessionId),
      body,
    );
    sessionId = created.session.id;
    return sessionId;
  };

  const pump = new OarStreamRecordPump({
    sessionId: sessionId ?? session.id,
    runEpoch,
    append: async (request: StreamAppendRequest): Promise<StreamAppendResponse> => {
      const id = await registered();
      const response = await transport.post<StreamAppendResponse>(
        machineApiPath.oarSessionAppend(id),
        {
          ...request,
          sessionId: id,
        },
      );
      if (spool !== undefined) {
        const ackedMax = request.records[request.records.length - 1]?.oarSeq ?? -1;
        const remaining = pump.unackedRecords.filter((item) => item.oarSeq > ackedMax);
        spool.trim(id, runEpoch, remaining);
      }
      return response;
    },
    onTerminalFailure: refused,
  });

  const sendStatus = async (status: OarSessionStatus): Promise<void> => {
    let backoff = RETRY_BASE_MS;
    while (!closed) {
      try {
        const id = await registered();
        await transport.post(machineApiPath.oarSessionStatus(id), {
          sessionId: id,
          status,
          runEpoch,
        });
        if (
          status === 'completed' ||
          status === 'failed' ||
          status === 'interrupted' ||
          status === 'disposed'
        ) {
          spool?.discard(id);
        }
        return;
      } catch (error) {
        if (isTerminalOarAppendError(error)) return refused(error);
        await sleep(backoff);
        backoff = Math.min(backoff * 2, RETRY_CAP_MS);
      }
    }
  };

  let reports: Promise<void> = Promise.resolve();
  const report = (status: OarSessionStatus): void => {
    reports = reports.then(async () => {
      if (closed) return;
      try {
        await pump.waitForIdle();
      } catch {
        return;
      }
      await sendStatus(status);
    });
  };

  const end = (status: OarSessionStatus): void => {
    if (ended) return;
    ended = true;
    stopRecords();
    stopEvents();
    report(status);
  };

  const stopRecords = session.rawEvents(
    (record) => {
      try {
        const parts = mapOarRawEvent(record);
        if (parts.length === 0) return;
        const stamped = parts.map((part) => ({ ...part, oarSeq: nextOarSeq++ }));
        if (sessionId !== undefined) spool?.append(sessionId, runEpoch, stamped);
        pump.enqueueStamped(stamped);
      } catch (error) {
        pump.fail(error);
      }
    },
    { sessionId: session.id, afterSeq: -1 },
  );
  const stopEvents = session.events(
    (event) => {
      if (ended || event.sessionId !== session.id || event.agentPath.length > 0) return;
      if (event.kind === 'turn_ended') {
        turnOpen = false;
        lastOutcome = event.outcome.kind;
        report(lastOutcome === 'failed' ? 'needs_attention' : 'warm_idle');
      } else if (event.kind === 'exited' && turnOpen) {
        lastOutcome = 'failed';
        turnOpen = false;
        report('needs_attention');
      } else if (!turnOpen && session.status().value.kind === 'running') {
        turnOpen = true;
        report('active');
      }
    },
    { cursor: { sessionId: session.id, afterSeq: -1 } },
  );

  return {
    end: () => end(turnOpen ? 'interrupted' : endedStatus(lastOutcome)),
    settled: () => reports,
  };
}
