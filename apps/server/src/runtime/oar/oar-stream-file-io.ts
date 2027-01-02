import { createHash } from 'node:crypto';
import {
  closeSync,
  existsSync,
  fstatSync,
  openSync,
  readFileSync,
  readSync,
  type Stats,
  statSync,
  truncateSync,
} from 'node:fs';
import { open as openFile } from 'node:fs/promises';
import { join } from 'node:path';
import {
  formatGitReceiptLine,
  gitReceiptOfStreamPayload,
  gitReceiptSchema,
  redactSecrets,
  type StreamFileRecord,
  streamFileRecordSchema,
  taskBranch,
} from '@cairn/shared';
import type {
  StreamFileFingerprint,
  WorkerTokenCounts,
  WorkerUsageFoldState,
  WorkerUsageScopeState,
} from './oar-stream-store-types.js';
import { invalidateOarStreamTail } from './oar-stream-tail-cache.js';
import { extractRecordUsage } from './run-timeline-shared.js';

export const DEFAULT_MAX_CACHED_SESSIONS = 64;
export const DEFAULT_MAX_CACHED_RECORDS = 100_000;
const FIRST_LINE_PROBE_CHUNK_BYTES = 8_192;
const FIRST_LINE_PROBE_MAX_BYTES = 4 * 1024 * 1024;

export function fingerprintOf(st: Stats): StreamFileFingerprint {
  return {
    dev: st.dev,
    ino: st.ino,
    fileSize: st.size,
    mtimeMs: st.mtimeMs,
    ctimeMs: st.ctimeMs,
  };
}

export function statFingerprint(path: string): StreamFileFingerprint | null {
  try {
    return fingerprintOf(statSync(path));
  } catch (err) {
    if ((err as NodeJS.ErrnoException | undefined)?.code === 'ENOENT') return null;
    throw err;
  }
}

export function sameFileIdentity(
  left: StreamFileFingerprint,
  right: StreamFileFingerprint,
): boolean {
  return (
    left.dev === right.dev &&
    left.ino === right.ino &&
    left.fileSize === right.fileSize &&
    left.mtimeMs === right.mtimeMs &&
    left.ctimeMs === right.ctimeMs
  );
}

export function parseStreamBytes(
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

export async function parseStreamBytesAsync(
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

export async function readFullSnapshotAsync(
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

export function readBytesRangeVerified(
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

export function readFullSnapshot(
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

export function probeFirstDurableRecord(
  path: string,
  sessionId: string,
  options?: { runnerOnly?: boolean },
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
        if (record.sessionId !== sessionId || record.globalSeq !== 1) return 'empty_or_torn';
        if (options?.runnerOnly && (record.serverOwned === true || record.runEpoch !== 1)) {
          return 'cap_exceeded';
        }
        return 'durable';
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

export function fingerprintFrame(input: { at: number; kind: string; payload: unknown }): string {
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
export function redactStreamRecordPayload(
  sessionId: string,
  payload: unknown,
  expectedBranch?: string | null,
): { value: unknown; count: number } {
  const redacted = redactSecrets(payload);
  const originalReceipt = gitReceiptOfStreamPayload(payload);
  const expected = expectedBranch || taskBranch(sessionId);
  if (
    originalReceipt === null ||
    originalReceipt.branch !== expected ||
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

export function consumeWorkerUsageRecord(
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
