import { type BigIntStats, closeSync, fstatSync, openSync, readSync, statSync } from 'node:fs';
import { resolve } from 'node:path';
import {
  isQuotaOrRateLimitError,
  type OarStructuredError,
  quotaResetsAtOf,
  type StreamFileRecord,
  streamFileRecordSchema,
} from '@cairn/shared';

export const STREAM_TAIL_BYTES = 256 * 1024;
export const STREAM_TAIL_RECORDS = 200;
export const TAIL_CACHE_RACILY_CLEAN_MS = 20;
export const TAIL_CACHE_MAX_ENTRIES = 512;

export type OarWaitSignal =
  | { kind: 'question' | 'approval'; requestId: string | null }
  | { kind: 'rate-limited'; retryAt: number | null };

export interface OarStreamTailSummary {
  readonly records: readonly StreamFileRecord[];
  readonly lastStreamAt: number | null;
  readonly wait: OarWaitSignal | null;
  readonly failureError: OarStructuredError | null;
}

interface CachedTailEntry {
  readonly sessionId: string;
  readonly dev: bigint;
  readonly ino: bigint;
  readonly size: bigint;
  readonly mtimeNs: bigint;
  readonly ctimeNs: bigint;
  readonly safeToReuse: boolean;
  readonly summary: OarStreamTailSummary;
}

type Payload = Record<string, unknown>;
type FailureRecord = Pick<StreamFileRecord, 'kind' | 'payload'>;

const EMPTY_SUMMARY: OarStreamTailSummary = {
  records: [],
  lastStreamAt: null,
  wait: null,
  failureError: null,
};

const tailCache = new Map<string, CachedTailEntry>();

let cacheHits = 0;
let cacheMisses = 0;
let cacheAppendUpdates = 0;

function payloadOf(record: Pick<StreamFileRecord, 'payload'>): Payload {
  return typeof record.payload === 'object' &&
    record.payload !== null &&
    !Array.isArray(record.payload)
    ? (record.payload as Payload)
    : {};
}

function textOf(payload: Payload, key: string): string | null {
  const value = payload[key];
  return typeof value === 'string' && value !== '' ? value : null;
}

export function oarWaitSignalOf(records: readonly StreamFileRecord[]): OarWaitSignal | null {
  const answered = new Set<string>();
  for (let index = records.length - 1; index >= 0; index -= 1) {
    const record = records[index];
    if (record === undefined) continue;
    const payload = payloadOf(record);
    const requestId = textOf(payload, 'requestId');
    if (record.kind === 'lifecycle' && payload.event === 'app_answered' && requestId !== null) {
      answered.add(requestId);
      continue;
    }
    if (
      (record.kind === 'question' || record.kind === 'approval') &&
      (requestId === null || !answered.has(requestId))
    ) {
      return { kind: record.kind, requestId };
    }
    if (record.kind === 'lifecycle') {
      const outcome = textOf(payload, 'outcome') ?? textOf(payload, 'state');
      if (outcome === 'waiting_approval') return { kind: 'approval', requestId };
      if (outcome === 'rate_limited') {
        return { kind: 'rate-limited', retryAt: quotaResetsAtOf(payload) };
      }
      if (outcome === 'completed' || outcome === 'failed' || outcome === 'aborted') return null;
    }
    if (record.kind === 'error' && isQuotaOrRateLimitError(payload)) {
      return { kind: 'rate-limited', retryAt: quotaResetsAtOf(payload) };
    }
  }
  return null;
}

export function formatSessionStalledReason(payload: Payload): string {
  const silentForMs = payload.silentForMs;
  const seconds =
    typeof silentForMs === 'number' && Number.isFinite(silentForMs) && silentForMs > 0
      ? Math.max(1, Math.round(silentForMs / 1000))
      : null;
  const lastRecordKind = textOf(payload, 'lastRecordKind');
  const base =
    seconds !== null ? `session stalled after ${seconds}s of silence` : 'session stalled';
  return lastRecordKind !== null ? `${base} (last record: ${lastRecordKind})` : base;
}

function oarFailureErrorOf(records: readonly FailureRecord[]): OarStructuredError | null {
  let stalledFallback: OarStructuredError | null = null;
  let canFallbackToStall = true;
  for (let index = records.length - 1; index >= 0; index -= 1) {
    const record = records[index];
    if (record === undefined) continue;
    if (record.kind === 'error') {
      const payload = payloadOf(record);
      const message =
        textOf(payload, 'message') ??
        textOf(payload, 'reason') ??
        textOf(payload, 'error') ??
        textOf(payload, 'text');
      if (message === null || message.trim() === '') continue;
      const code =
        textOf(payload, 'code') ??
        textOf(payload, 'failure') ??
        textOf(payload, 'event') ??
        'worker_failed';
      const detail = textOf(payload, 'detail');
      return {
        code: code.trim(),
        message: message.trim(),
        ...(detail !== null && detail.trim() !== '' ? { detail: detail.trim() } : {}),
      };
    }
    if (!canFallbackToStall) continue;
    if (record.kind === 'user') {
      canFallbackToStall = false;
      continue;
    }
    if (record.kind === 'lifecycle') {
      const payload = payloadOf(record);
      const event = textOf(payload, 'event');
      if (event === 'turn_ended') {
        const outcome = textOf(payload, 'outcome') ?? textOf(payload, 'state');
        if (outcome === 'completed') {
          canFallbackToStall = false;
        }
        continue;
      }
      if (event === 'session_stalled' && stalledFallback === null) {
        stalledFallback = {
          code: 'session_stalled',
          message: formatSessionStalledReason(payload),
        };
      }
    }
  }
  return stalledFallback;
}

export function oarFailureReasonOf(records: readonly FailureRecord[]): string | null {
  const err = oarFailureErrorOf(records);
  return err ? err.message : null;
}

function buildTailSummary(records: readonly StreamFileRecord[]): OarStreamTailSummary {
  const tail =
    records.length > STREAM_TAIL_RECORDS ? records.slice(-STREAM_TAIL_RECORDS) : [...records];
  const last = tail.at(-1);
  return {
    records: tail,
    lastStreamAt: last?.at ?? null,
    wait: oarWaitSignalOf(tail),
    failureError: oarFailureErrorOf(tail),
  };
}

function isTailStatSafeToReuse(st: BigIntStats, now: number): boolean {
  const latestNs = st.mtimeNs > st.ctimeNs ? st.mtimeNs : st.ctimeNs;
  const latestMs = Number(latestNs / 1_000_000n);
  return now - latestMs >= TAIL_CACHE_RACILY_CLEAN_MS;
}

function statMatches(entry: CachedTailEntry, sessionId: string, st: BigIntStats): boolean {
  return (
    entry.sessionId === sessionId &&
    entry.dev === st.dev &&
    entry.ino === st.ino &&
    entry.size === st.size &&
    entry.mtimeNs === st.mtimeNs &&
    entry.ctimeNs === st.ctimeNs
  );
}

function touchEntry(key: string, entry: CachedTailEntry): void {
  tailCache.delete(key);
  tailCache.set(key, entry);
}

function storeEntry(key: string, entry: CachedTailEntry): void {
  tailCache.delete(key);
  while (tailCache.size >= TAIL_CACHE_MAX_ENTRIES) {
    const oldest = tailCache.keys().next().value;
    if (oldest === undefined) break;
    tailCache.delete(oldest);
  }
  tailCache.set(key, entry);
}

function readStatBigInt(key: string): BigIntStats | null {
  try {
    return statSync(key, { bigint: true });
  } catch {
    return null;
  }
}

function oarStreamTailCacheStats(): {
  entries: number;
  hits: number;
  misses: number;
  appendUpdates: number;
} {
  return {
    entries: tailCache.size,
    hits: cacheHits,
    misses: cacheMisses,
    appendUpdates: cacheAppendUpdates,
  };
}

function readCachedOarStreamTailSummaryImpl(path: string, sessionId: string): OarStreamTailSummary {
  const key = resolve(path);
  const st = readStatBigInt(key);
  if (st === null || !st.isFile() || st.size <= 0n) {
    tailCache.delete(key);
    return EMPTY_SUMMARY;
  }
  const cached = tailCache.get(key);
  if (cached?.safeToReuse && statMatches(cached, sessionId, st)) {
    touchEntry(key, cached);
    cacheHits += 1;
    return cached.summary;
  }
  cacheMisses += 1;
  let fd: number | null = null;
  try {
    fd = openSync(key, 'r');
    const now = Date.now();
    const fdStat = fstatSync(fd, { bigint: true });
    if (!fdStat.isFile() || fdStat.size <= 0n) {
      tailCache.delete(key);
      return EMPTY_SUMMARY;
    }
    const sizeNum = Number(fdStat.size);
    const start = Math.max(0, sizeNum - STREAM_TAIL_BYTES);
    const length = sizeNum - start;
    if (length <= 0) {
      tailCache.delete(key);
      return EMPTY_SUMMARY;
    }
    const buffer = Buffer.alloc(length);
    let offset = 0;
    while (offset < length) {
      const bytesRead = readSync(fd, buffer, offset, length - offset, start + offset);
      if (bytesRead <= 0) break;
      offset += bytesRead;
    }
    let text = buffer.subarray(0, offset).toString('utf8');
    if (start > 0) {
      const newline = text.indexOf('\n');
      text = newline === -1 ? '' : text.slice(newline + 1);
    }
    const parsedRecords = text
      .split('\n')
      .flatMap((line): StreamFileRecord[] => {
        if (line.trim() === '') return [];
        try {
          const parsed = streamFileRecordSchema.safeParse(JSON.parse(line));
          return parsed.success && parsed.data.sessionId === sessionId ? [parsed.data] : [];
        } catch {
          return [];
        }
      })
      .slice(-STREAM_TAIL_RECORDS);
    const summary = buildTailSummary(parsedRecords);
    if (offset === length) {
      storeEntry(key, {
        sessionId,
        dev: fdStat.dev,
        ino: fdStat.ino,
        size: fdStat.size,
        mtimeNs: fdStat.mtimeNs,
        ctimeNs: fdStat.ctimeNs,
        safeToReuse: isTailStatSafeToReuse(fdStat, now),
        summary,
      });
    } else {
      tailCache.delete(key);
    }
    return summary;
  } catch {
    tailCache.delete(key);
    return EMPTY_SUMMARY;
  } finally {
    if (fd !== null) {
      try {
        closeSync(fd);
      } catch (err) {
        const detail = err instanceof Error ? err.message : String(err);
        console.warn(`[oar-stream-tail-cache] closeSync failed: ${detail}`);
      }
    }
  }
}

export const readCachedOarStreamTailSummary = Object.assign(readCachedOarStreamTailSummaryImpl, {
  stats: oarStreamTailCacheStats,
});

export function recordOarStreamTailAppend(
  path: string,
  sessionId: string,
  accepted: readonly StreamFileRecord[],
  writtenBytes: number,
  fullRecords?: readonly StreamFileRecord[],
): void {
  const key = resolve(path);
  const st = readStatBigInt(key);
  if (st === null || !st.isFile() || st.size <= 0n) {
    tailCache.delete(key);
    return;
  }
  let nextRecords: readonly StreamFileRecord[] | null = null;
  if (fullRecords !== undefined) {
    nextRecords = fullRecords;
  } else {
    const existing = tailCache.get(key);
    if (
      existing !== undefined &&
      existing.sessionId === sessionId &&
      existing.dev === st.dev &&
      existing.ino === st.ino &&
      existing.size + BigInt(writtenBytes) === st.size
    ) {
      nextRecords = [...existing.summary.records, ...accepted];
    } else if (accepted[0]?.globalSeq === 1 && st.size === BigInt(writtenBytes)) {
      nextRecords = accepted;
    }
  }
  if (nextRecords === null) {
    tailCache.delete(key);
    return;
  }
  storeEntry(key, {
    sessionId,
    dev: st.dev,
    ino: st.ino,
    size: st.size,
    mtimeNs: st.mtimeNs,
    ctimeNs: st.ctimeNs,
    safeToReuse: true,
    summary: buildTailSummary(nextRecords),
  });
  cacheAppendUpdates += 1;
}

export function seedOarStreamTail(
  path: string,
  sessionId: string,
  records: readonly StreamFileRecord[],
): void {
  const key = resolve(path);
  const st = readStatBigInt(key);
  if (st === null || !st.isFile() || st.size <= 0n) {
    tailCache.delete(key);
    return;
  }
  storeEntry(key, {
    sessionId,
    dev: st.dev,
    ino: st.ino,
    size: st.size,
    mtimeNs: st.mtimeNs,
    ctimeNs: st.ctimeNs,
    safeToReuse: isTailStatSafeToReuse(st, Date.now()),
    summary: buildTailSummary(records),
  });
}

export function invalidateOarStreamTail(path: string): void {
  tailCache.delete(resolve(path));
}

export function clearOarStreamTailCache(): void {
  tailCache.clear();
  cacheHits = 0;
  cacheMisses = 0;
  cacheAppendUpdates = 0;
}
