import { createHash } from 'node:crypto';
import {
  chmodSync,
  closeSync,
  existsSync,
  fdatasyncSync,
  fstatSync,
  fsyncSync,
  mkdirSync,
  openSync,
  readFileSync,
  readSync,
  type Stats,
  statSync,
  truncateSync,
  writeFileSync,
} from 'node:fs';
import { open as openFile, stat as statFile } from 'node:fs/promises';
import { join } from 'node:path';
import {
  createStreamViewCheckpointAccumulator,
  DEFAULT_CHECKPOINT_EVERY_RECORDS,
  EMPTY_STREAM_SUMMARY,
  foldStreamSummary,
  foldStreamViewCheckpointRecord,
  formatGitReceiptLine,
  gitReceiptOfStreamPayload,
  gitReceiptSchema,
  type OarSessionKind,
  type OarSessionStatus,
  oarWorkerShipSpecSchema,
  oarWorkerWorkspaceSchema,
  type RecordStream,
  type RunUsage,
  redactSecrets,
  STREAM_RECORD_FORMAT_VERSION,
  type StreamAppendRequest,
  type StreamAppendResponse,
  type StreamCreateSessionRequest,
  type StreamFileRecord,
  type StreamReadRequest,
  type StreamReadResponse,
  type StreamRecord,
  type StreamServerEvent,
  type StreamSummary,
  type StreamViewCheckpoint,
  type StreamViewCheckpointAccumulator,
  type StreamViewCheckpointState,
  type StreamWriteCheckpointRequest,
  snapshotStreamViewCheckpointState,
  streamAppendRequestSchema,
  streamAppendResponseSchema,
  streamFileRecordSchema,
  streamReadRequestSchema,
  streamWriteCheckpointRequestSchema,
  topModelSchema,
  workspaceFileInstanceSchema,
} from '@cairn/shared';
import { and, desc, eq } from 'drizzle-orm';
import { z } from 'zod';
import { session, streamCheckpoint } from '../../db/schema.js';
import type { Db } from '../../db/types.js';
import { HttpError } from '../../lib/errors.js';
import { newRecordId, nowMs } from '../../lib/ids.js';
import { upsertTokenUsageWithCost } from '../providers/token-usage-cost.js';
import {
  invalidateOarStreamTail,
  recordOarStreamTailAppend,
  seedOarStreamTail,
} from './oar-stream-tail-cache.js';
import { extractRecordUsage } from './run-timeline-shared.js';

type SessionRow = typeof session.$inferSelect;

type WorkerTokenCounts = Pick<RunUsage, 'input' | 'output' | 'cacheRead' | 'cacheWrite'>;

interface WorkerUsageScopeState {
  model: string | null;
  cumulative: WorkerTokenCounts | null;
}

interface WorkerUsageFoldState {
  scopes: Record<string, WorkerUsageScopeState>;
}

interface StreamPosition {
  cursors: Record<string, number>;
  fingerprints: Map<string, string>;
  maxGlobalSeq: number;
  /**
   * Highest global seq this process has fdatasync'd. Zero after a cold load: anything read
   * from the file may still live only in the page cache, so a duplicate replay must sync again.
   */
  syncedGlobalSeq: number;
  fileFingerprint: StreamFileFingerprint | null;
  workerUsage: WorkerUsageFoldState;
  viewFold: StreamViewCheckpointAccumulator;
}

interface StreamFileFingerprint {
  dev: number;
  ino: number;
  fileSize: number;
  mtimeMs: number;
  ctimeMs: number;
}

interface CachedStreamEntry {
  fingerprint: StreamFileFingerprint;
  validBytes: number;
  records: StreamFileRecord[];
}

const DEFAULT_MAX_CACHED_SESSIONS = 64;
const DEFAULT_MAX_CACHED_RECORDS = 100_000;
const FIRST_LINE_PROBE_CHUNK_BYTES = 8_192;
const FIRST_LINE_PROBE_MAX_BYTES = 4 * 1024 * 1024;

function fingerprintOf(st: Stats): StreamFileFingerprint {
  return {
    dev: st.dev,
    ino: st.ino,
    fileSize: st.size,
    mtimeMs: st.mtimeMs,
    ctimeMs: st.ctimeMs,
  };
}

function statFingerprint(path: string): StreamFileFingerprint | null {
  try {
    return fingerprintOf(statSync(path));
  } catch (err) {
    if ((err as NodeJS.ErrnoException | undefined)?.code === 'ENOENT') return null;
    throw err;
  }
}

function sameFileIdentity(left: StreamFileFingerprint, right: StreamFileFingerprint): boolean {
  return (
    left.dev === right.dev &&
    left.ino === right.ino &&
    left.fileSize === right.fileSize &&
    left.mtimeMs === right.mtimeMs &&
    left.ctimeMs === right.ctimeMs
  );
}

function parseStreamBytes(
  sessionId: string,
  bytes: Buffer,
  startGlobalSeq: number,
): { records: StreamFileRecord[]; consumedBytes: number; hasTornTail: boolean } {
  let valid = bytes;
  let hasTornTail = false;
  if (bytes.length > 0 && bytes[bytes.length - 1] !== 10) {
    const cut = bytes.lastIndexOf(10) + 1;
    valid = bytes.subarray(0, cut);
    hasTornTail = true;
  }
  const consumedBytes = valid.length;
  if (consumedBytes === 0) return { records: [], consumedBytes: 0, hasTornTail };
  const text = valid.toString('utf8');
  if (startGlobalSeq === 1 && text.trim() === '')
    return { records: [], consumedBytes, hasTornTail };
  const records: StreamFileRecord[] = [];
  let expectedGlobalSeq = startGlobalSeq;
  const lines = text.split('\n');
  for (const [index, line] of lines.entries()) {
    if (line === '' && index === lines.length - 1) continue;
    const record = streamFileRecordSchema.parse(JSON.parse(line));
    if (record.sessionId !== sessionId) {
      throw new Error(`corrupt stream ${sessionId}: foreign session record ${record.sessionId}`);
    }
    if (record.globalSeq !== expectedGlobalSeq) {
      throw new Error(
        `corrupt stream ${sessionId}: expected globalSeq ${expectedGlobalSeq}, got ${record.globalSeq}`,
      );
    }
    records.push(record);
    expectedGlobalSeq += 1;
  }
  return { records, consumedBytes, hasTornTail };
}

async function parseStreamBytesAsync(
  sessionId: string,
  bytes: Buffer,
  startGlobalSeq: number,
  yieldEvery = 128,
) {
  if (bytes.length === 0)
    return { records: [] as StreamFileRecord[], consumedBytes: 0, hasTornTail: false };
  const lastNewline = bytes.lastIndexOf(0x0a);
  const consumedBytes = lastNewline === -1 ? 0 : lastNewline + 1;
  const hasTornTail = consumedBytes < bytes.length;
  if (consumedBytes === 0)
    return { records: [] as StreamFileRecord[], consumedBytes: 0, hasTornTail };
  const text = bytes.subarray(0, consumedBytes).toString('utf8');
  if (startGlobalSeq === 1 && text.trim() === '')
    return { records: [] as StreamFileRecord[], consumedBytes, hasTornTail };
  const records: StreamFileRecord[] = [];
  let expectedGlobalSeq = startGlobalSeq;
  const lines = text.split('\n');
  for (let i = 0; i < lines.length; i += 1) {
    const line = lines[i] ?? '';
    if (line === '' && i === lines.length - 1) continue;
    const record = streamFileRecordSchema.parse(JSON.parse(line));
    if (record.sessionId !== sessionId)
      throw new Error(`corrupt stream ${sessionId}: foreign session record ${record.sessionId}`);
    if (record.globalSeq !== expectedGlobalSeq)
      throw new Error(
        `corrupt stream ${sessionId}: expected globalSeq ${expectedGlobalSeq}, got ${record.globalSeq}`,
      );
    records.push(record);
    expectedGlobalSeq += 1;
    if (records.length % yieldEvery === 0) await new Promise<void>((r) => setImmediate(r));
  }
  return { records, consumedBytes, hasTornTail };
}

async function readFullSnapshotAsync(
  path: string,
): Promise<{ fingerprint: StreamFileFingerprint; bytes: Buffer } | null> {
  let fh: Awaited<ReturnType<typeof openFile>>;
  try {
    fh = await openFile(path, 'r');
  } catch (err) {
    if ((err as NodeJS.ErrnoException | undefined)?.code === 'ENOENT') return null;
    throw err;
  }
  try {
    const st = await fh.stat();
    return { fingerprint: fingerprintOf(st), bytes: await fh.readFile() };
  } finally {
    await fh.close();
  }
}

function readExactFromFd(fd: number, startOffset: number, length: number): Buffer {
  if (length <= 0) return Buffer.alloc(0);
  const buffer = Buffer.allocUnsafe(length);
  let copied = 0;
  while (copied < length) {
    const read = readSync(fd, buffer, copied, length - copied, startOffset + copied);
    if (read === 0) break;
    copied += read;
  }
  return copied === length ? buffer : buffer.subarray(0, copied);
}

function readBytesRangeVerified(
  path: string,
  expected: Pick<StreamFileFingerprint, 'dev' | 'ino'>,
  startOffset: number,
  endOffset: number,
): Buffer {
  const length = endOffset - startOffset;
  if (length <= 0) return Buffer.alloc(0);
  const fd = openSync(path, 'r');
  try {
    const st = fstatSync(fd);
    if (st.dev !== expected.dev || st.ino !== expected.ino || st.size < endOffset) {
      throw new Error('stream file changed during incremental read');
    }
    const bytes = readExactFromFd(fd, startOffset, length);
    if (bytes.length !== length) {
      throw new Error('stream file truncated during incremental read');
    }
    return bytes;
  } finally {
    closeSync(fd);
  }
}

function readFullSnapshot(
  path: string,
): { fingerprint: StreamFileFingerprint; bytes: Buffer } | null {
  let fd: number;
  try {
    fd = openSync(path, 'r');
  } catch (err) {
    if ((err as NodeJS.ErrnoException | undefined)?.code === 'ENOENT') return null;
    throw err;
  }
  try {
    const st = fstatSync(fd);
    return {
      fingerprint: fingerprintOf(st),
      bytes: readExactFromFd(fd, 0, st.size),
    };
  } finally {
    closeSync(fd);
  }
}

function probeFirstDurableRecord(
  path: string,
  sessionId: string,
): 'durable' | 'empty_or_torn' | 'cap_exceeded' {
  const fd = openSync(path, 'r');
  try {
    const chunks: Buffer[] = [];
    let total = 0;
    let offset = 0;
    while (total < FIRST_LINE_PROBE_MAX_BYTES) {
      const chunkSize = Math.min(FIRST_LINE_PROBE_CHUNK_BYTES, FIRST_LINE_PROBE_MAX_BYTES - total);
      const buf = Buffer.allocUnsafe(chunkSize);
      const read = readSync(fd, buf, 0, chunkSize, offset);
      if (read === 0) return 'empty_or_torn';
      const slice = read === chunkSize ? buf : buf.subarray(0, read);
      const newlineAt = slice.indexOf(10);
      if (newlineAt >= 0) {
        chunks.push(slice.subarray(0, newlineAt));
        const firstLine = Buffer.concat(chunks).toString('utf8');
        if (firstLine.trim() === '') return 'empty_or_torn';
        const record = streamFileRecordSchema.parse(JSON.parse(firstLine));
        return record.sessionId === sessionId && record.globalSeq === 1
          ? 'durable'
          : 'empty_or_torn';
      }
      chunks.push(slice);
      total += read;
      offset += read;
    }
    return 'cap_exceeded';
  } finally {
    closeSync(fd);
  }
}

export class StreamSequenceGapError extends Error {
  constructor(
    message: string,
    readonly expectedSeq: number,
    readonly actualSeq: number,
  ) {
    super(message);
    this.name = 'StreamSequenceGapError';
  }
}

export class StreamSequenceConflictError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'StreamSequenceConflictError';
  }
}

function stableJson(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(stableJson).join(',')}]`;
  if (value !== null && typeof value === 'object') {
    const entries = Object.entries(value as Record<string, unknown>)
      .filter(([, child]) => child !== undefined)
      .sort(([left], [right]) => left.localeCompare(right));
    return `{${entries.map(([key, child]) => `${JSON.stringify(key)}:${stableJson(child)}`).join(',')}}`;
  }
  return JSON.stringify(value) ?? 'null';
}

function fingerprintFrame(input: { at: number; kind: string; payload: unknown }): string {
  return createHash('sha256')
    .update(stableJson({ at: input.at, kind: input.kind, payload: input.payload }))
    .digest('hex');
}

/**
 * Preserve the server-generated task-branch spelling inside git receipts. The
 * generic `sk-` secret rule otherwise matches the `sk-` inside `cairn/task-`.
 * Only the exact branch derived from this stream's server session id is
 * restored, and so are the changed file names; every other receipt field (detail)
 * still goes through normal redaction.
 */
function redactStreamRecordPayload(
  sessionId: string,
  payload: unknown,
): { value: unknown; count: number } {
  const redacted = redactSecrets(payload);
  const originalReceipt = gitReceiptOfStreamPayload(payload);
  if (
    originalReceipt === null ||
    originalReceipt.branch !== `cairn/task-${sessionId}` ||
    typeof redacted.value !== 'object' ||
    redacted.value === null ||
    Array.isArray(redacted.value)
  ) {
    return redacted;
  }
  const redactedPayload = redacted.value as Record<string, unknown>;
  const output = redactedPayload.output;
  if (typeof output !== 'object' || output === null || Array.isArray(output)) return redacted;
  (output as Record<string, unknown>).branch = originalReceipt.branch;
  // File names are repository paths, not secrets; a path such as docs/risk-assessment-... must
  // reach the owner exactly as git reported it.
  (output as Record<string, unknown>).files = [...originalReceipt.files];
  const receipt = gitReceiptSchema.safeParse(output);
  if (receipt.success) {
    redactedPayload.text = formatGitReceiptLine(receipt.data);
  }
  return redacted;
}

function lifecycleModelOf(record: StreamFileRecord): string | null {
  if (
    record.kind !== 'lifecycle' ||
    record.payload === null ||
    typeof record.payload !== 'object' ||
    Array.isArray(record.payload)
  ) {
    return null;
  }
  const payload = record.payload as Record<string, unknown>;
  if (payload.event !== 'model' || typeof payload.model !== 'string') return null;
  const model = payload.model.trim();
  return model === '' ? null : model;
}

function workerUsageScopeParts(record: StreamFileRecord): {
  runtimeSessionId: string;
  agentPath: string;
} {
  if (
    record.payload === null ||
    typeof record.payload !== 'object' ||
    Array.isArray(record.payload)
  ) {
    return { runtimeSessionId: '', agentPath: '' };
  }
  const payload = record.payload as Record<string, unknown>;
  return {
    runtimeSessionId: typeof payload.runtimeSessionId === 'string' ? payload.runtimeSessionId : '',
    agentPath: Array.isArray(payload.agentPath) ? payload.agentPath.join('/') : '',
  };
}

function workerUsageScopeKey(record: StreamFileRecord): string {
  const scope = workerUsageScopeParts(record);
  return `${record.runEpoch}:${scope.runtimeSessionId}:${scope.agentPath}`;
}

function workerUsageRootScopeKey(record: StreamFileRecord): string {
  const scope = workerUsageScopeParts(record);
  return `${record.runEpoch}:${scope.runtimeSessionId}:`;
}

function workerUsageScopeOf(state: WorkerUsageFoldState, key: string): WorkerUsageScopeState {
  const existing = state.scopes[key];
  if (existing !== undefined) return existing;
  const created = { model: null, cumulative: null };
  state.scopes[key] = created;
  return created;
}

function consumeWorkerUsageRecord(
  state: WorkerUsageFoldState,
  record: StreamFileRecord,
): { model: string | null; tokens: WorkerTokenCounts } | null {
  const usage = record.kind === 'usage' ? extractRecordUsage(record) : null;
  const scope = workerUsageScopeOf(state, workerUsageScopeKey(record));
  const observedModel = usage?.model ?? lifecycleModelOf(record);
  if (observedModel !== null) scope.model = observedModel;
  if (usage === null) return null;

  let delta: WorkerTokenCounts | null = null;
  if (usage.cumulative !== null) {
    const total = usage.cumulative;
    const previous = scope.cumulative ?? {
      input: 0,
      output: 0,
      cacheRead: 0,
      cacheWrite: 0,
    };
    delta = {
      input: total.input >= previous.input ? total.input - previous.input : total.input,
      output: total.output >= previous.output ? total.output - previous.output : total.output,
      cacheRead:
        total.cacheRead >= previous.cacheRead
          ? total.cacheRead - previous.cacheRead
          : total.cacheRead,
      cacheWrite:
        total.cacheWrite >= previous.cacheWrite
          ? total.cacheWrite - previous.cacheWrite
          : total.cacheWrite,
    };
    scope.cumulative = total;
  } else if (usage.perCall !== null) {
    delta = usage.perCall;
  }

  if (
    delta === null ||
    (delta.input === 0 && delta.output === 0 && delta.cacheRead === 0 && delta.cacheWrite === 0)
  ) {
    return null;
  }
  const rootModel = state.scopes[workerUsageRootScopeKey(record)]?.model ?? null;
  return { model: usage.model ?? scope.model ?? rootModel, tokens: delta };
}

export const OAR_OPENING_TIMEOUT_MS = 60_000;

export type OpeningSessionFailureReason = 'machine_disconnected' | 'opening_timeout';

export interface ReconcileOpeningSessionsInput {
  kind: OarSessionKind;
  isMachineConnected: (machineId: string) => boolean;
  teamId?: string;
  machineId?: string;
}

export interface ReconciledOpeningSession {
  sessionId: string;
  machineId: string | null;
  reason: OpeningSessionFailureReason;
}

export type CreateOarSessionInput = StreamCreateSessionRequest;
export type CreateOarSessionIfAbsentInput = CreateOarSessionInput & {
  dispatchClientMessageId?: string;
  parentChiefThreadId?: string | null;
  projectId?: string | null;
};
export type WriteStreamCheckpointInput = StreamWriteCheckpointRequest;
export type OarStreamAppendResult = StreamAppendResponse & {
  readonly acceptedRecords: readonly StreamFileRecord[];
};

export interface UpdateOarSessionStatusInput {
  sessionId: string;
  status: OarSessionStatus;
  runtimeSessionId?: string;
}

export interface ListOarSessionsInput {
  teamId: string;
  kind?: OarSessionKind;
  status?: OarSessionStatus;
  limit?: number;
}

/**
 * Dispatch-time facts the runtime never repeats on its own stream: the initial
 * prompt and the append-only context the worker was opened with. Stored next to
 * the session's JSONL as `<sessionId>.meta.json`; it is not a stream record, so
 * it never consumes an epoch-local `oarSeq`.
 */
export const oarSessionStreamMetadataSchema = z.object({
  prompt: z.string().optional(),
  workspace: oarWorkerWorkspaceSchema.optional(),
  workspaceFileInstance: workspaceFileInstanceSchema.optional(),
  projectId: z.string().nullable().optional(),
  model: z.string().optional(),
  modelChoice: topModelSchema.nullable().optional(),
  pendingModelSwitchEpoch: z.number().int().nonnegative().optional(),
  accountId: z.string().optional(),
  appendSystemPrompt: z
    .object({
      present: z.boolean(),
      chars: z.number().int().nonnegative(),
      sha256: z.string().nullable(),
      memoryIds: z.array(z.string()).optional(),
      memoriesOmitted: z.number().int().nonnegative().optional(),
    })
    .nullable()
    .optional(),
  projectInstructions: z
    .object({
      source: z.string(),
      present: z.boolean(),
      chars: z.number().int().nonnegative(),
      name: z.string().nullable().optional(),
    })
    .nullable()
    .optional(),
  grantedAttachmentIds: z.array(z.string()).optional(),
  announcedAttachmentIds: z.array(z.string()).optional(),
  ownerInputs: z
    .array(z.object({ text: z.string(), at: z.number().int().nonnegative() }))
    .optional(),
  parkedFollowupIds: z.array(z.string()).optional(),
  pendingShip: oarWorkerShipSpecSchema
    .extend({
      startedAt: z.number().int().nonnegative(),
    })
    .nullable()
    .optional(),
});
export type OarSessionStreamMetadata = z.infer<typeof oarSessionStreamMetadataSchema>;

export type OarSessionListener = (event: StreamServerEvent) => void;

export function oarStreamPath(streamsDir: string, sessionId: string): string {
  if (!/^[A-Za-z0-9][A-Za-z0-9-_]*$/.test(sessionId)) {
    throw new Error(`unsafe stream session id ${sessionId}`);
  }
  return join(streamsDir, `${sessionId}.jsonl`);
}

/**
 * Read one session's JSONL stream file without the store: no directory side
 * effects and no torn-tail healing, so inspectors and other read-only callers
 * share the store's record validation.
 */
export function readOarStreamFileRecords(
  streamsDir: string,
  sessionId: string,
  options?: { healTornTail?: boolean },
): StreamFileRecord[] {
  const path = oarStreamPath(streamsDir, sessionId);
  if (!existsSync(path)) return [];
  const bytes = readFileSync(path);
  const parsed = parseStreamBytes(sessionId, bytes, 1);
  // Reading is read-only: a torn final line is ignored in memory. Only the append path
  // heals the file so readers never rewrite stream data.
  if (parsed.hasTornTail && options?.healTornTail === true) {
    truncateSync(path, parsed.consumedBytes);
    invalidateOarStreamTail(path);
  }
  return parsed.records;
}

/**
 * The one admission check every Runner report goes through before the server writes
 * anything. `stopping` still accepts the current epoch's appends and the terminal status
 * that acknowledges the stop; `allowStopping` says which of the two a caller is.
 */
export function admitOarSessionWrite(
  row: Pick<SessionRow, 'kind' | 'status' | 'runEpoch'>,
  runEpoch: number,
  options: { allowStopping?: boolean; reportedStatus?: OarSessionStatus; backfill?: boolean } = {},
): void {
  const completedToWarmIdle = row.status === 'completed' && options.reportedStatus === 'warm_idle';
  const helperBackfill = options.backfill === true && row.kind === 'helper';
  if (
    !completedToWarmIdle &&
    !helperBackfill &&
    (row.status === 'completed' ||
      row.status === 'failed' ||
      row.status === 'disposed' ||
      (row.kind === 'helper' && row.status === 'interrupted') ||
      (row.status === 'stopping' && options.allowStopping !== true))
  ) {
    throw new HttpError(409, `OAR session is ${row.status}`, undefined, {
      code: 'session_closed',
    });
  }
  if (runEpoch < row.runEpoch) {
    throw new HttpError(
      409,
      `OAR session runEpoch ${runEpoch} is superseded by ${row.runEpoch}`,
      undefined,
      { code: 'stale_run_epoch' },
    );
  }
  if (runEpoch > row.runEpoch) {
    throw new HttpError(
      409,
      `OAR session runEpoch ${runEpoch} is ahead of ${row.runEpoch}`,
      undefined,
      { code: 'future_run_epoch' },
    );
  }
}

export class OarStreamStore implements RecordStream {
  private readonly positions = new Map<string, StreamPosition>();
  private readonly listeners = new Map<string, Set<OarSessionListener>>();
  private readonly readCache = new Map<string, CachedStreamEntry>();
  private readonly maxCachedSessions: number;
  private readonly maxCachedRecords: number;
  private totalCachedRecords = 0;
  private readonly stats = {
    hits: 0,
    coldReads: 0,
    incrementalReads: 0,
    evictions: 0,
  };

  constructor(
    private readonly deps: {
      db: Db;
      streamsDir: string;
      now?: () => number;
      newId?: () => string;
      openingTimeoutMs?: number;
      maxCachedSessions?: number;
      maxCachedRecords?: number;
    },
  ) {
    mkdirSync(deps.streamsDir, { recursive: true, mode: 0o700 });
    chmodSync(deps.streamsDir, 0o700);
    this.maxCachedSessions = deps.maxCachedSessions ?? DEFAULT_MAX_CACHED_SESSIONS;
    this.maxCachedRecords = deps.maxCachedRecords ?? DEFAULT_MAX_CACHED_RECORDS;
  }

  cacheStats(): {
    sessions: number;
    records: number;
    hits: number;
    coldReads: number;
    incrementalReads: number;
    evictions: number;
  } {
    return {
      sessions: this.readCache.size,
      records: this.totalCachedRecords,
      ...this.stats,
    };
  }

  subscribe(sessionId: string, listener: OarSessionListener): () => void {
    let listeners = this.listeners.get(sessionId);
    if (listeners === undefined) {
      listeners = new Set();
      this.listeners.set(sessionId, listeners);
    }
    listeners.add(listener);
    return () => {
      listeners?.delete(listener);
      if (listeners?.size === 0) this.listeners.delete(sessionId);
    };
  }

  private publish(sessionId: string, event: StreamServerEvent): void {
    for (const listener of this.listeners.get(sessionId) ?? []) listener(event);
  }

  async createSession(input: CreateOarSessionInput): Promise<SessionRow> {
    return (await this.createSessionIfAbsent(input)).session;
  }

  async createSessionIfAbsent(
    input: CreateOarSessionIfAbsentInput,
  ): Promise<{ session: SessionRow; created: boolean }> {
    if (input.dispatchClientMessageId !== undefined) {
      const existing = this.sessionByDispatchClientMessageId(
        input.teamId,
        input.kind,
        input.dispatchClientMessageId,
      );
      if (existing !== undefined) return { session: existing, created: false };
    }
    const checkpointEveryRecords = input.checkpointEveryRecords ?? DEFAULT_CHECKPOINT_EVERY_RECORDS;
    if (!Number.isInteger(checkpointEveryRecords) || checkpointEveryRecords <= 0) {
      throw new Error('checkpointEveryRecords must be a positive integer');
    }
    const now = this.now();
    const row: SessionRow = {
      id: this.newId(),
      teamId: input.teamId,
      kind: input.kind,
      runtime: input.runtime,
      runtimeSessionId: input.runtimeSessionId ?? null,
      machineId: input.machineId ?? null,
      projectId: input.projectId ?? null,
      parentChiefThreadId: input.parentChiefThreadId ?? null,
      parentSessionId: null,
      workspaceMode: null,
      sharedWrite: false,
      queuedAt: null,
      dispatchClientMessageId: input.dispatchClientMessageId ?? null,
      status: 'opening',
      runEpoch: 1,
      nextGlobalSeq: 1,
      epochCursors: {},
      checkpointEveryRecords,
      disposeAfterIdleMs: null,
      dispatchLossCount: 0,
      createdAt: now,
      updatedAt: now,
      closedAt: null,
      ship: null,
      mergeConflict: null,
    };
    const inserted = this.deps.db
      .insert(session)
      .values(row)
      .onConflictDoNothing({
        target: [session.teamId, session.kind, session.dispatchClientMessageId],
      })
      .run();
    if (inserted.changes > 0) return { session: row, created: true };
    if (input.dispatchClientMessageId !== undefined) {
      const existing = this.sessionByDispatchClientMessageId(
        input.teamId,
        input.kind,
        input.dispatchClientMessageId,
      );
      if (existing !== undefined) return { session: existing, created: false };
    }
    throw new Error(`OAR session insert conflict for ${row.id}`);
  }

  sessionByDispatchClientMessageId(
    teamId: string,
    kind: OarSessionKind,
    dispatchClientMessageId: string,
  ): SessionRow | undefined {
    return this.deps.db
      .select()
      .from(session)
      .where(
        and(
          eq(session.teamId, teamId),
          eq(session.kind, kind),
          eq(session.dispatchClientMessageId, dispatchClientMessageId),
        ),
      )
      .get();
  }

  async listSessions(input: ListOarSessionsInput): Promise<SessionRow[]> {
    const filters = [eq(session.teamId, input.teamId)];
    if (input.kind !== undefined) filters.push(eq(session.kind, input.kind));
    if (input.status !== undefined) filters.push(eq(session.status, input.status));
    return this.deps.db
      .select()
      .from(session)
      .where(and(...filters))
      .orderBy(desc(session.updatedAt), desc(session.id))
      .limit(input.limit ?? 100)
      .all();
  }

  reconcileOpeningSessions(input: ReconcileOpeningSessionsInput): ReconciledOpeningSession[] {
    const filters = [eq(session.kind, input.kind), eq(session.status, 'opening')];
    if (input.teamId !== undefined) filters.push(eq(session.teamId, input.teamId));
    if (input.machineId !== undefined) filters.push(eq(session.machineId, input.machineId));
    const now = this.now();
    const timeoutMs = this.deps.openingTimeoutMs ?? OAR_OPENING_TIMEOUT_MS;
    const reconciled: ReconciledOpeningSession[] = [];
    for (const row of this.deps.db
      .select()
      .from(session)
      .where(and(...filters))
      .all()) {
      // A SIGKILL between the stream append and the DB status update leaves the row `opening`
      // while the JSONL already proves the runner streamed. That task is active, not a
      // dead opening: failing it here would misclassify live work after a server restart.
      if (this.hasDurableRecords(row.id)) continue;
      // Cold boot / reconnect: a disconnected runner must not fail opening sessions on the
      // first list call. Offline grace + presence reconciliation own that judgment (s25/b02).
      const reason: OpeningSessionFailureReason | null =
        now - row.updatedAt >= timeoutMs ? 'opening_timeout' : null;
      if (reason === null) continue;
      const changed = this.deps.db
        .update(session)
        .set({
          status: 'failed',
          closedAt: row.closedAt ?? now,
          updatedAt: now,
        })
        .where(and(eq(session.id, row.id), eq(session.status, 'opening')))
        .run();
      if (changed.changes > 0) {
        const meta = this.readSessionMetadata(row.id);
        const message = 'worker did not open before timeout';
        void this.appendServerOwned(
          {
            sessionId: row.id,
            runEpoch: row.runEpoch,
            records: [
              {
                oarSeq: 0,
                at: now,
                kind: 'error',
                payload: {
                  code: 'opening_timeout',
                  event: 'opening_timeout',
                  outcome: 'failed',
                  failure: 'runtime_exited',
                  reason: message,
                  message,
                  ...(row.machineId !== null ? { detail: `machineId=${row.machineId}` } : {}),
                  ...(meta?.model ? { model: meta.model } : {}),
                },
              },
            ],
          },
          { assumeEmpty: true },
        ).catch(() => {});
        reconciled.push({ sessionId: row.id, machineId: row.machineId, reason });
      }
    }
    return reconciled;
  }

  /**
   * Server-side epoch allocation for in-process Coordinator sessions: persist the epoch the
   * next run will stream and open the row for it, so every report is admitted against the row
   * the server owns even when the previous run left it disposed.
   */
  setRunEpoch(sessionId: string, runEpoch: number): void {
    this.requireSession(sessionId);
    this.deps.db
      .update(session)
      .set({ runEpoch, status: 'active', closedAt: null, updatedAt: this.now() })
      .where(eq(session.id, sessionId))
      .run();
  }

  async updateSessionStatus(input: UpdateOarSessionStatusInput): Promise<SessionRow> {
    const row = this.requireSession(input.sessionId);
    const now = this.now();
    // A quota-parked worker always reports `failed` when its turn exits; keep `rate_limited`
    // so the session is not overwritten into a terminal failure.
    const nextStatus =
      row.status === 'rate_limited' && input.status === 'failed' ? 'rate_limited' : input.status;
    const terminal =
      nextStatus === 'completed' ||
      nextStatus === 'failed' ||
      nextStatus === 'disposed' ||
      (row.kind === 'helper' && nextStatus === 'interrupted');
    const settledTurn = nextStatus === 'warm_idle' || nextStatus === 'completed';
    this.deps.db
      .update(session)
      .set({
        status: nextStatus,
        runtimeSessionId: input.runtimeSessionId ?? row.runtimeSessionId,
        ...(settledTurn ? { dispatchLossCount: 0 } : {}),
        ...(terminal ? { queuedAt: null } : {}),
        closedAt: terminal
          ? (row.closedAt ?? now)
          : input.status === 'active'
            ? null
            : row.closedAt,
        updatedAt: now,
      })
      .where(eq(session.id, input.sessionId))
      .run();
    return this.requireSession(input.sessionId);
  }

  async append(rawInput: StreamAppendRequest): Promise<OarStreamAppendResult> {
    return this.appendInternalSync(rawInput, false);
  }

  /**
   * Appends a server-authored record (owner follow-up echo, follow-up waiting notice) to an
   * epoch the runner has already settled. Runner writes stay refused for closed sessions;
   * this path is the server's own, so only the epoch must still match the row — a record for
   * a superseded epoch would be invisible to the session.
   */
  async appendServerOwned(
    rawInput: StreamAppendRequest,
    options?: { assumeEmpty?: boolean },
  ): Promise<OarStreamAppendResult> {
    return this.appendInternalSync(rawInput, true, options);
  }

  appendServerOwnedSync(rawInput: StreamAppendRequest): OarStreamAppendResult {
    return this.appendInternalSync(rawInput, true);
  }

  appendServerOwnedSupersededSync(rawInput: StreamAppendRequest): OarStreamAppendResult {
    const input = streamAppendRequestSchema.parse(rawInput);
    const row = this.requireSession(input.sessionId);
    if (input.runEpoch >= row.runEpoch) {
      throw new HttpError(
        409,
        `OAR session runEpoch ${input.runEpoch} is not superseded by ${row.runEpoch}`,
        undefined,
        { code: 'epoch_not_superseded' },
      );
    }
    return this.appendInternalSync(rawInput, true, { allowSupersededEpoch: true });
  }

  private appendInternalSync(
    rawInput: StreamAppendRequest,
    serverOwned: boolean,
    options: { assumeEmpty?: boolean; allowSupersededEpoch?: boolean } = {},
  ): OarStreamAppendResult {
    const input = streamAppendRequestSchema.parse(rawInput);
    const row = this.requireSession(input.sessionId);
    if (serverOwned) {
      const superseded = options.allowSupersededEpoch === true && input.runEpoch < row.runEpoch;
      if (input.runEpoch !== row.runEpoch && !superseded) {
        throw new HttpError(
          409,
          `OAR session runEpoch ${input.runEpoch} does not match ${row.runEpoch}`,
          undefined,
          { code: input.runEpoch < row.runEpoch ? 'stale_run_epoch' : 'future_run_epoch' },
        );
      }
    } else {
      admitOarSessionWrite(row, input.runEpoch, {
        allowStopping: true,
        backfill: input.backfill === true,
      });
    }
    const position = this.positionFor(row, options);
    const key = String(input.runEpoch);
    let cursor = position.cursors[key] ?? -1;
    let nextGlobalSeq = position.maxGlobalSeq + 1;
    let duplicates = 0;
    const accepted: StreamFileRecord[] = [];
    const acceptedFingerprints: Array<[string, string]> = [];
    for (const record of input.records) {
      const redacted = redactStreamRecordPayload(input.sessionId, record.payload);
      const fingerprint = fingerprintFrame({
        at: record.at,
        kind: record.kind,
        payload: redacted.value,
      });
      const frameKey = `${input.runEpoch}:${record.oarSeq}`;
      if (record.oarSeq <= cursor) {
        if (position.fingerprints.get(frameKey) !== fingerprint) {
          throw new StreamSequenceConflictError(
            `stream sequence conflict for session ${input.sessionId} epoch ${input.runEpoch} seq ${record.oarSeq}`,
          );
        }
        duplicates += 1;
        continue;
      }
      if (record.oarSeq !== cursor + 1) {
        throw new StreamSequenceGapError(
          `stream sequence gap for session ${input.sessionId} epoch ${input.runEpoch}: expected ${cursor + 1}, got ${record.oarSeq}`,
          cursor + 1,
          record.oarSeq,
        );
      }
      accepted.push({
        v: STREAM_RECORD_FORMAT_VERSION,
        sessionId: input.sessionId,
        runEpoch: input.runEpoch,
        oarSeq: record.oarSeq,
        globalSeq: nextGlobalSeq,
        at: record.at,
        kind: record.kind,
        payload: redacted.value,
      });
      acceptedFingerprints.push([frameKey, fingerprint]);
      cursor = record.oarSeq;
      nextGlobalSeq += 1;
    }
    if (accepted.length > 0) {
      const path = oarStreamPath(this.deps.streamsDir, input.sessionId);
      const serialized = accepted.map((record) => `${JSON.stringify(record)}\n`).join('');
      const writtenBytes = Buffer.byteLength(serialized, 'utf8');
      // A lazy create leaves the new directory entry unsynced even after fdatasync, so the
      // directory itself must be durable before the first ack or a power loss drops the file.
      const created = !existsSync(path);
      // The runner advances its watermark the moment append returns, so the bytes must reach
      // the disk before this batch is acknowledged: an acked frame is never lost to power loss.
      const fd = openSync(path, 'a', 0o600);
      try {
        writeFileSync(fd, serialized, { encoding: 'utf8' });
        fdatasyncSync(fd);
      } finally {
        closeSync(fd);
      }
      if (created) this.syncStreamsDirectory();
      chmodSync(path, 0o600);
      position.fileFingerprint = this.recordAppended(input.sessionId, path, accepted, writtenBytes);
      for (const [frameKey, fingerprint] of acceptedFingerprints) {
        position.fingerprints.set(frameKey, fingerprint);
      }
      position.cursors[key] = cursor;
      const prevMaxGlobalSeq = position.maxGlobalSeq;
      position.maxGlobalSeq = accepted[accepted.length - 1]?.globalSeq ?? position.maxGlobalSeq;
      position.syncedGlobalSeq = position.maxGlobalSeq;
      if (row.kind === 'worker') {
        for (const record of accepted) {
          const folded = consumeWorkerUsageRecord(position.workerUsage, record);
          if (folded === null) continue;
          this.upsertWorkerTokenUsage(
            row.id,
            row.teamId,
            folded.model ?? row.runtime,
            folded.tokens,
          );
        }
      }
      const checkpointInterval = row.checkpointEveryRecords;
      const checkpointTargetSeq =
        checkpointInterval > 0
          ? Math.floor(position.maxGlobalSeq / checkpointInterval) * checkpointInterval
          : 0;
      const shouldCheckpoint = checkpointTargetSeq > prevMaxGlobalSeq;
      let autoCheckpointState: StreamViewCheckpointState | null = null;
      const autoViewKind = row.kind === 'coordinator' ? 'coordinator' : 'worker';
      for (const record of accepted) {
        foldStreamViewCheckpointRecord(position.viewFold, record);
        if (shouldCheckpoint && record.globalSeq === checkpointTargetSeq) {
          try {
            autoCheckpointState = snapshotStreamViewCheckpointState(
              position.viewFold,
              autoViewKind,
            );
          } catch {
            // Never abort folding or committed append updates on a checkpoint snapshot failure.
            autoCheckpointState = null;
          }
        }
      }
      this.deps.db
        .update(session)
        .set({
          nextGlobalSeq: position.maxGlobalSeq + 1,
          epochCursors: { ...position.cursors },
          status:
            !serverOwned &&
            input.backfill !== true &&
            (row.status === 'opening' || row.status === 'parked_offline')
              ? 'active'
              : row.status,
          updatedAt: this.now(),
        })
        .where(eq(session.id, input.sessionId))
        .run();
      this.publish(input.sessionId, {
        type: 'records',
        sessionId: input.sessionId,
        records: accepted,
      });
      if (autoCheckpointState !== null) {
        try {
          const autoCheckpoint = this.persistCheckpoint(row, {
            globalSeq: checkpointTargetSeq,
            viewKind: autoViewKind,
            state: autoCheckpointState,
          });
          this.publish(input.sessionId, {
            type: 'checkpoint',
            sessionId: input.sessionId,
            checkpoint: autoCheckpoint,
          });
        } catch {
          // Auto-checkpoint persistence is isolated from committed records and session state.
        }
      }
    } else if (duplicates > 0 && position.syncedGlobalSeq < position.maxGlobalSeq) {
      // A batch can be complete in the page cache yet still unsynced: the process died after
      // writeFileSync but before fdatasync, or fdatasync threw and the runner replayed it. The
      // duplicate check passes either way, so sync the file before acking these bytes.
      const fd = openSync(oarStreamPath(this.deps.streamsDir, input.sessionId), 'r');
      try {
        fdatasyncSync(fd);
      } finally {
        closeSync(fd);
      }
      position.syncedGlobalSeq = position.maxGlobalSeq;
    }
    return {
      ...streamAppendResponseSchema.parse({
        sessionId: input.sessionId,
        runEpoch: input.runEpoch,
        accepted: accepted.length,
        duplicates,
        lastGlobalSeq: position.maxGlobalSeq,
      }),
      acceptedRecords: accepted,
    };
  }

  private upsertWorkerTokenUsage(
    buildId: string,
    teamId: string,
    model: string,
    tokens: WorkerTokenCounts,
  ): void {
    upsertTokenUsageWithCost(this.deps.db, {
      buildId,
      teamId,
      model,
      delta: tokens,
    });
  }

  async read(rawInput: StreamReadRequest): Promise<StreamReadResponse> {
    const hasExplicitLimit =
      typeof rawInput === 'object' &&
      rawInput !== null &&
      'limit' in rawInput &&
      rawInput.limit !== undefined;
    const input = streamReadRequestSchema.parse(rawInput);
    this.requireSession(input.sessionId);
    const records = await this.readFileRecordsAsync(input.sessionId);
    let window: StreamRecord[];
    const afterSeq = input.afterSeq;
    const beforeSeq = input.beforeSeq;
    if (afterSeq !== undefined) {
      const start = Math.max(0, afterSeq);
      window = records.slice(start, start + input.limit);
    } else if (!hasExplicitLimit) {
      const end =
        beforeSeq !== undefined
          ? Math.max(0, Math.min(records.length, beforeSeq - 1))
          : records.length;
      const floor = Math.max(0, end - 5000);
      let userTurns = 0;
      let start = floor;
      for (let i = end - 1; i >= floor; i -= 1) {
        if (records[i]?.kind === 'user') {
          userTurns += 1;
          if (userTurns >= 25) {
            start = i;
            break;
          }
        }
      }
      window = records.slice(start, end);
    } else if (beforeSeq !== undefined) {
      const end = Math.max(0, Math.min(records.length, beforeSeq - 1));
      window = records.slice(Math.max(0, end - input.limit), end);
    } else {
      window = records.slice(-input.limit);
    }
    const projected: StreamRecord[] = window.map((record) => ({
      sessionId: record.sessionId,
      runEpoch: record.runEpoch,
      oarSeq: record.oarSeq,
      globalSeq: record.globalSeq,
      at: record.at,
      kind: record.kind,
      payload: record.payload,
    }));
    const first = projected[0];
    const nextBeforeSeq = first !== undefined && first.globalSeq > 1 ? first.globalSeq : null;
    const checkpoint = this.latestCheckpoint(input.sessionId, input.viewKind);
    return {
      sessionId: input.sessionId,
      records: projected,
      checkpoint,
      latestGlobalSeq: records.length,
      nextBeforeSeq,
    };
  }

  readRecord(sessionId: string, globalSeq: number): StreamRecord | null {
    this.requireSession(sessionId);
    if (!Number.isInteger(globalSeq) || globalSeq <= 0) return null;
    const records = this.readFileRecords(sessionId);
    const direct = records[globalSeq - 1];
    const match =
      direct?.globalSeq === globalSeq
        ? direct
        : records.find((record) => record.globalSeq === globalSeq);
    if (match === undefined) return null;
    return {
      sessionId: match.sessionId,
      runEpoch: match.runEpoch,
      oarSeq: match.oarSeq,
      globalSeq: match.globalSeq,
      at: match.at,
      kind: match.kind,
      payload: match.payload,
    };
  }

  summarize(sessionId: string): StreamSummary {
    this.requireSession(sessionId);
    return foldStreamSummary(EMPTY_STREAM_SUMMARY, this.readFileRecords(sessionId));
  }

  /** Synchronous full read for trace/list projections; reads never rewrite the file. */
  readAll(sessionId: string): StreamRecord[] {
    this.requireSession(sessionId);
    return this.readFileRecords(sessionId).map((record) => ({
      sessionId: record.sessionId,
      runEpoch: record.runEpoch,
      oarSeq: record.oarSeq,
      globalSeq: record.globalSeq,
      at: record.at,
      kind: record.kind,
      payload: record.payload,
    }));
  }

  writeSessionMetadata(sessionId: string, metadata: OarSessionStreamMetadata): void {
    this.requireSession(sessionId);
    const path = this.metadataPath(sessionId);
    writeFileSync(path, `${JSON.stringify(redactSecrets(metadata).value)}\n`, {
      encoding: 'utf8',
      mode: 0o600,
    });
    chmodSync(path, 0o600);
  }

  readSessionMetadata(sessionId: string): OarSessionStreamMetadata | null {
    const path = this.metadataPath(sessionId);
    if (!existsSync(path)) return null;
    try {
      const parsed = oarSessionStreamMetadataSchema.safeParse(
        JSON.parse(readFileSync(path, 'utf8')) as unknown,
      );
      return parsed.success ? parsed.data : null;
    } catch {
      return null;
    }
  }

  async writeCheckpoint(input: WriteStreamCheckpointInput): Promise<StreamViewCheckpoint> {
    const parsed = streamWriteCheckpointRequestSchema.parse(input);
    const row = this.requireSession(parsed.sessionId);
    admitOarSessionWrite(row, parsed.runEpoch);
    const latestGlobalSeq = this.readFileRecords(parsed.sessionId).length;
    if (parsed.globalSeq > latestGlobalSeq) {
      throw new Error(
        `checkpoint globalSeq ${parsed.globalSeq} is ahead of session ${parsed.sessionId} tail ${latestGlobalSeq}`,
      );
    }
    const checkpoint = this.persistCheckpoint(row, {
      globalSeq: parsed.globalSeq,
      viewKind: parsed.viewKind,
      state: parsed.state,
    });
    this.publish(checkpoint.sessionId, {
      type: 'checkpoint',
      sessionId: checkpoint.sessionId,
      checkpoint,
    });
    return checkpoint;
  }

  private persistCheckpoint(
    row: SessionRow,
    input: {
      globalSeq: number;
      viewKind: StreamViewCheckpoint['viewKind'];
      state: unknown;
    },
  ): StreamViewCheckpoint {
    const checkpoint: StreamViewCheckpoint = {
      sessionId: row.id,
      globalSeq: input.globalSeq,
      viewKind: input.viewKind,
      state: redactSecrets(input.state).value,
      createdAt: this.now(),
    };
    this.deps.db
      .insert(streamCheckpoint)
      .values({
        id: this.newId(),
        teamId: row.teamId,
        sessionId: checkpoint.sessionId,
        globalSeq: checkpoint.globalSeq,
        viewKind: checkpoint.viewKind,
        state: checkpoint.state,
        createdAt: checkpoint.createdAt,
      })
      .onConflictDoUpdate({
        target: [streamCheckpoint.sessionId, streamCheckpoint.viewKind, streamCheckpoint.globalSeq],
        set: {
          state: checkpoint.state,
          createdAt: checkpoint.createdAt,
        },
      })
      .run();
    return checkpoint;
  }

  private latestCheckpoint(
    sessionId: string,
    viewKind: StreamViewCheckpoint['viewKind'],
  ): StreamViewCheckpoint | null {
    const row = this.deps.db
      .select()
      .from(streamCheckpoint)
      .where(
        and(eq(streamCheckpoint.sessionId, sessionId), eq(streamCheckpoint.viewKind, viewKind)),
      )
      .orderBy(desc(streamCheckpoint.globalSeq))
      .limit(1)
      .all()[0];
    if (!row) return null;
    return {
      sessionId: row.sessionId,
      globalSeq: row.globalSeq,
      viewKind: row.viewKind,
      state: row.state,
      createdAt: row.createdAt,
    };
  }

  private requireSession(sessionId: string): SessionRow {
    const row = this.deps.db.select().from(session).where(eq(session.id, sessionId)).all()[0];
    if (!row) throw new Error(`unknown OAR session ${sessionId}`);
    return row;
  }

  /** True when the stream JSONL already carries a complete record for this session. */
  private hasDurableRecords(sessionId: string): boolean {
    const path = oarStreamPath(this.deps.streamsDir, sessionId);
    const fp = statFingerprint(path);
    if (fp === null || fp.fileSize === 0) return false;
    const cached = this.readCache.get(sessionId);
    if (
      cached !== undefined &&
      cached.records.length > 0 &&
      sameFileIdentity(cached.fingerprint, fp)
    ) {
      return true;
    }
    try {
      const probe = probeFirstDurableRecord(path, sessionId);
      if (probe === 'durable') return true;
      if (probe === 'empty_or_torn') return false;
      return readOarStreamFileRecords(this.deps.streamsDir, sessionId).length > 0;
    } catch {
      // A corrupt stream is not proof of a live opening; the usual failure path applies.
      return false;
    }
  }

  private positionFor(row: SessionRow, options?: { assumeEmpty?: boolean }): StreamPosition {
    const path = oarStreamPath(this.deps.streamsDir, row.id);
    const fp = statFingerprint(path);
    const cached = this.positions.get(row.id);
    if (cached) {
      const unchanged =
        cached.fileFingerprint === null
          ? fp === null
          : fp !== null && sameFileIdentity(cached.fileFingerprint, fp);
      if (unchanged) return cached;
      this.positions.delete(row.id);
    }
    if (options?.assumeEmpty) {
      if (fp !== null) {
        try {
          truncateSync(path, 0);
          invalidateOarStreamTail(path);
        } catch {
          // Best-effort clear of torn-only line 1 before appending server-owned error.
        }
      }
      const emptyPosition: StreamPosition = {
        cursors: {},
        fingerprints: new Map(),
        maxGlobalSeq: 0,
        syncedGlobalSeq: 0,
        fileFingerprint: statFingerprint(path),
        workerUsage: { scopes: {} },
        viewFold: createStreamViewCheckpointAccumulator(),
      };
      this.positions.set(row.id, emptyPosition);
      return emptyPosition;
    }
    const records = this.readFileRecords(row.id, { healTornTail: true });
    const position: StreamPosition = {
      cursors: {},
      fingerprints: new Map(),
      maxGlobalSeq: 0,
      syncedGlobalSeq: 0,
      fileFingerprint: statFingerprint(path),
      workerUsage: { scopes: {} },
      viewFold: createStreamViewCheckpointAccumulator(),
    };
    for (const record of records) {
      const key = String(record.runEpoch);
      const cursor = position.cursors[key] ?? -1;
      if (record.oarSeq !== cursor + 1) {
        throw new Error(
          `corrupt stream ${row.id}: epoch ${record.runEpoch} expected oarSeq ${cursor + 1}, got ${record.oarSeq}`,
        );
      }
      position.cursors[key] = record.oarSeq;
      position.fingerprints.set(
        `${record.runEpoch}:${record.oarSeq}`,
        fingerprintFrame({ at: record.at, kind: record.kind, payload: record.payload }),
      );
      position.maxGlobalSeq = record.globalSeq;
      if (row.kind === 'worker') consumeWorkerUsageRecord(position.workerUsage, record);
      foldStreamViewCheckpointRecord(position.viewFold, record);
    }
    this.positions.set(row.id, position);
    return position;
  }

  private readFileRecords(
    sessionId: string,
    options?: { healTornTail?: boolean },
  ): readonly StreamFileRecord[] {
    const path = oarStreamPath(this.deps.streamsDir, sessionId);
    const fp = statFingerprint(path);
    if (fp === null) {
      this.deleteCacheEntry(sessionId);
      invalidateOarStreamTail(path);
      return [];
    }
    const cached = this.readCache.get(sessionId);
    if (
      cached !== undefined &&
      sameFileIdentity(cached.fingerprint, fp) &&
      (options?.healTornTail !== true || cached.validBytes === fp.fileSize)
    ) {
      this.touchCacheEntry(sessionId, cached);
      this.stats.hits += 1;
      return cached.records;
    }
    if (options?.healTornTail === true) {
      return this.loadFullIntoCache(sessionId, path, true);
    }
    if (cached !== undefined) {
      if (
        cached.fingerprint.dev === fp.dev &&
        cached.fingerprint.ino === fp.ino &&
        fp.fileSize > cached.validBytes
      ) {
        try {
          const deltaBytes = readBytesRangeVerified(
            path,
            cached.fingerprint,
            cached.validBytes,
            fp.fileSize,
          );
          const parsed = parseStreamBytes(sessionId, deltaBytes, cached.records.length + 1);
          if (parsed.records.length > 0) {
            for (const record of parsed.records) cached.records.push(record);
            this.totalCachedRecords += parsed.records.length;
          }
          cached.validBytes += parsed.consumedBytes;
          cached.fingerprint = fp;
          this.touchCacheEntry(sessionId, cached);
          this.evictCacheOverBudget(sessionId);
          this.stats.incrementalReads += 1;
          seedOarStreamTail(path, sessionId, cached.records);
          return cached.records;
        } catch {
          // Fall through to a full reload: recovers from reused inodes / in-place rewrites,
          // and still throws if the underlying stream file is genuinely corrupt.
          this.deleteCacheEntry(sessionId);
        }
      } else {
        this.deleteCacheEntry(sessionId);
      }
    }
    return this.loadFullIntoCache(sessionId, path, false);
  }

  private async readFileRecordsAsync(sessionId: string): Promise<readonly StreamFileRecord[]> {
    const path = oarStreamPath(this.deps.streamsDir, sessionId);
    let fp: StreamFileFingerprint | null = null;
    try {
      fp = fingerprintOf(await statFile(path));
    } catch (err) {
      if ((err as NodeJS.ErrnoException | undefined)?.code !== 'ENOENT') throw err;
    }
    if (fp === null) {
      this.deleteCacheEntry(sessionId);
      invalidateOarStreamTail(path);
      return [];
    }
    const cached = this.readCache.get(sessionId);
    if (cached !== undefined && sameFileIdentity(cached.fingerprint, fp)) {
      this.touchCacheEntry(sessionId, cached);
      this.stats.hits += 1;
      return cached.records;
    }
    if (
      cached !== undefined &&
      cached.fingerprint.dev === fp.dev &&
      cached.fingerprint.ino === fp.ino &&
      fp.fileSize > cached.validBytes
    )
      return this.readFileRecords(sessionId);
    if (cached !== undefined) this.deleteCacheEntry(sessionId);
    const snapshot = await readFullSnapshotAsync(path);
    if (snapshot === null) {
      this.deleteCacheEntry(sessionId);
      invalidateOarStreamTail(path);
      return [];
    }
    const parsed = await parseStreamBytesAsync(sessionId, snapshot.bytes, 1);
    this.stats.coldReads += 1;
    const latest = this.readCache.get(sessionId);
    if (
      latest !== undefined &&
      latest !== cached &&
      latest.fingerprint.dev === snapshot.fingerprint.dev &&
      latest.fingerprint.ino === snapshot.fingerprint.ino &&
      latest.validBytes >= parsed.consumedBytes
    ) {
      this.touchCacheEntry(sessionId, latest);
      return latest.records;
    }
    if (snapshot.bytes.length === snapshot.fingerprint.fileSize) {
      this.storeCacheEntry(sessionId, {
        fingerprint: snapshot.fingerprint,
        validBytes: parsed.consumedBytes,
        records: parsed.records,
      });
      seedOarStreamTail(path, sessionId, parsed.records);
    } else {
      this.deleteCacheEntry(sessionId);
    }
    return parsed.records;
  }

  private loadFullIntoCache(
    sessionId: string,
    path: string,
    healTornTail: boolean,
  ): readonly StreamFileRecord[] {
    const snapshot = readFullSnapshot(path);
    if (snapshot === null) {
      this.deleteCacheEntry(sessionId);
      invalidateOarStreamTail(path);
      return [];
    }
    const parsed = parseStreamBytes(sessionId, snapshot.bytes, 1);
    let cacheFp: StreamFileFingerprint | null =
      snapshot.bytes.length === snapshot.fingerprint.fileSize ? snapshot.fingerprint : null;
    if (parsed.hasTornTail && healTornTail) {
      truncateSync(path, parsed.consumedBytes);
      invalidateOarStreamTail(path);
      const healed = statFingerprint(path);
      cacheFp = healed !== null && healed.fileSize === parsed.consumedBytes ? healed : null;
    }
    this.stats.coldReads += 1;
    if (cacheFp !== null) {
      this.storeCacheEntry(sessionId, {
        fingerprint: cacheFp,
        validBytes: parsed.consumedBytes,
        records: parsed.records,
      });
      seedOarStreamTail(path, sessionId, parsed.records);
    } else {
      this.deleteCacheEntry(sessionId);
    }
    return parsed.records;
  }

  /**
   * fdatasync covers a file's content and size, not the directory entry created by a lazy
   * open. Sync streamsDir once when a session file first appears so an acked first batch
   * survives power loss on filesystems that journal the entry separately.
   */
  private syncStreamsDirectory(): void {
    const fd = openSync(this.deps.streamsDir, 'r');
    try {
      fsyncSync(fd);
    } finally {
      closeSync(fd);
    }
  }

  private recordAppended(
    sessionId: string,
    path: string,
    accepted: readonly StreamFileRecord[],
    writtenBytes: number,
  ): StreamFileFingerprint | null {
    const fp = statFingerprint(path);
    if (fp === null) {
      this.deleteCacheEntry(sessionId);
      invalidateOarStreamTail(path);
      return null;
    }
    const existing = this.readCache.get(sessionId);
    const firstSeq = accepted[0]?.globalSeq;
    if (
      existing !== undefined &&
      firstSeq === existing.records.length + 1 &&
      fp.dev === existing.fingerprint.dev &&
      fp.ino === existing.fingerprint.ino &&
      fp.fileSize === existing.validBytes + writtenBytes
    ) {
      for (const record of accepted) existing.records.push(record);
      existing.fingerprint = fp;
      existing.validBytes = fp.fileSize;
      this.totalCachedRecords += accepted.length;
      this.touchCacheEntry(sessionId, existing);
      this.evictCacheOverBudget(sessionId);
      recordOarStreamTailAppend(path, sessionId, accepted, writtenBytes, existing.records);
      return fp;
    }
    if (existing === undefined && firstSeq === 1 && fp.fileSize === writtenBytes) {
      this.storeCacheEntry(sessionId, {
        fingerprint: fp,
        validBytes: fp.fileSize,
        records: [...accepted],
      });
      recordOarStreamTailAppend(path, sessionId, accepted, writtenBytes, accepted);
      return fp;
    }
    if (existing !== undefined) {
      this.deleteCacheEntry(sessionId);
    }
    recordOarStreamTailAppend(path, sessionId, accepted, writtenBytes);
    return fp;
  }

  private touchCacheEntry(sessionId: string, entry: CachedStreamEntry): void {
    this.readCache.delete(sessionId);
    this.readCache.set(sessionId, entry);
  }

  private deleteCacheEntry(sessionId: string): void {
    const existing = this.readCache.get(sessionId);
    if (existing === undefined) return;
    this.readCache.delete(sessionId);
    this.totalCachedRecords -= existing.records.length;
  }

  private storeCacheEntry(sessionId: string, entry: CachedStreamEntry): void {
    this.deleteCacheEntry(sessionId);
    if (
      this.maxCachedSessions <= 0 ||
      this.maxCachedRecords <= 0 ||
      entry.records.length > this.maxCachedRecords
    ) {
      return;
    }
    while (
      this.readCache.size >= this.maxCachedSessions ||
      this.totalCachedRecords + entry.records.length > this.maxCachedRecords
    ) {
      const oldest = this.readCache.keys().next().value;
      if (oldest === undefined) break;
      this.deleteCacheEntry(oldest);
      this.stats.evictions += 1;
    }
    this.readCache.set(sessionId, entry);
    this.totalCachedRecords += entry.records.length;
  }

  private evictCacheOverBudget(keepSessionId: string): void {
    const kept = this.readCache.get(keepSessionId);
    if (kept !== undefined && kept.records.length > this.maxCachedRecords) {
      this.deleteCacheEntry(keepSessionId);
      this.stats.evictions += 1;
      return;
    }
    while (
      this.readCache.size > this.maxCachedSessions ||
      this.totalCachedRecords > this.maxCachedRecords
    ) {
      let evicted = false;
      for (const candidate of this.readCache.keys()) {
        if (candidate === keepSessionId) continue;
        this.deleteCacheEntry(candidate);
        this.stats.evictions += 1;
        evicted = true;
        break;
      }
      if (!evicted) break;
    }
  }

  private metadataPath(sessionId: string): string {
    if (!/^[A-Za-z0-9][A-Za-z0-9-_]*$/.test(sessionId)) {
      throw new Error(`unsafe stream session id ${sessionId}`);
    }
    return join(this.deps.streamsDir, `${sessionId}.meta.json`);
  }

  private now(): number {
    return this.deps.now?.() ?? nowMs();
  }

  private newId(): string {
    return this.deps.newId?.() ?? newRecordId();
  }
}
