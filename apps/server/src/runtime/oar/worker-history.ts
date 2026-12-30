import { redactSecrets, type StreamRecord, type StreamRecordKind } from '@cairn/shared';
import { and, eq } from 'drizzle-orm';
import { session } from '../../db/schema.js';
import type { Db } from '../../db/types.js';
import { HttpError } from '../../lib/errors.js';
import type { OarStreamStore } from './oar-stream-store.js';

export const WORKER_HISTORY_TRUST = 'untrusted-history' as const;

const SEARCH_DEFAULT_LIMIT = 10;
const SEARCH_MAX_LIMIT = 50;
const SNIPPET_RADIUS = 100;
const READ_MAX_SEQS = 20;
const READ_DEFAULT_CHARS = 8_000;
const READ_MAX_CHARS = 20_000;
const READ_CALL_BUDGET_CHARS = 40_000;
const TOOL_ARGS_PREVIEW_CHARS = 1_200;

const SEARCHABLE_KINDS: ReadonlySet<StreamRecordKind> = new Set([
  'user',
  'assistant',
  'tool',
  'question',
  'approval',
  'error',
  'lifecycle',
  'thinking',
]);

const BROWSE_EXCLUDED_KINDS: ReadonlySet<StreamRecordKind> = new Set([
  'usage',
  'checkpoint',
  'raw',
]);

export interface WorkerHistoryScope {
  teamId: string;
  sessionId: string;
  machineId?: string;
}

export interface WorkerHistoryHit {
  seq: number;
  runEpoch: number;
  kind: StreamRecordKind;
  at: number;
  snippet: string;
  preCompaction?: true;
}

export interface WorkerHistorySearchResult {
  trust: typeof WORKER_HISTORY_TRUST;
  sessionId: string;
  hits: WorkerHistoryHit[];
  truncated: boolean;
  nextBeforeSeq: number | null;
}

export interface WorkerHistoryEntry {
  seq: number;
  runEpoch: number;
  kind: StreamRecordKind;
  at: number;
  content: string;
  totalChars: number;
  nextOffset: number | null;
  preCompaction?: true;
}

export interface WorkerHistoryReadResult {
  trust: typeof WORKER_HISTORY_TRUST;
  sessionId: string;
  entries: WorkerHistoryEntry[];
  nextBeforeSeq?: number | null;
}

function foldSearchText(value: string): string {
  return value.normalize('NFKC').toLowerCase();
}

function snippetAround(text: string, folded: string, foldedTerms: readonly string[]): string {
  let first = text.length;
  let termLen = 0;
  for (const term of foldedTerms) {
    const idx = folded.indexOf(term);
    if (idx !== -1 && idx < first) {
      first = idx;
      termLen = term.length;
    }
  }
  if (first >= text.length) return text.slice(0, SNIPPET_RADIUS * 2);
  const start = Math.max(0, first - SNIPPET_RADIUS);
  const end = Math.min(text.length, first + termLen + SNIPPET_RADIUS);
  const prefix = start > 0 ? '…' : '';
  const suffix = end < text.length ? '…' : '';
  return `${prefix}${text.slice(start, end)}${suffix}`;
}

function stringifyPayloadValue(value: unknown): string {
  if (typeof value === 'string') return value;
  if (value === null || value === undefined) return '';
  if (typeof value === 'number' || typeof value === 'boolean') return String(value);
  try {
    return JSON.stringify(value);
  } catch {
    return String(value);
  }
}

function extractRawPayloadText(record: StreamRecord): string {
  const payload = record.payload;
  if (typeof payload === 'string') return payload;
  if (payload === null || payload === undefined) return '';
  if (Array.isArray(payload)) {
    return payload
      .map((item) =>
        typeof item === 'string'
          ? item
          : item !== null && typeof item === 'object' && 'text' in item
            ? stringifyPayloadValue((item as { text?: unknown }).text)
            : stringifyPayloadValue(item),
      )
      .filter((part) => part !== '')
      .join('\n');
  }
  if (typeof payload === 'object') {
    const obj = payload as Record<string, unknown>;
    if (record.kind === 'tool') {
      const toolName =
        typeof obj.name === 'string'
          ? obj.name
          : typeof obj.toolName === 'string'
            ? obj.toolName
            : typeof obj.tool === 'string'
              ? obj.tool
              : '';
      const rawArgs = obj.arguments ?? obj.input ?? obj.args;
      const argsPreview =
        rawArgs !== undefined
          ? stringifyPayloadValue(rawArgs).slice(0, TOOL_ARGS_PREVIEW_CHARS)
          : '';
      const rawResult = obj.result ?? obj.output ?? obj.error ?? obj.text ?? obj.content;
      const resultText = rawResult !== undefined ? stringifyPayloadValue(rawResult) : '';
      const header = toolName
        ? argsPreview
          ? `tool ${toolName} ${argsPreview}`
          : `tool ${toolName}`
        : argsPreview;
      if (header && resultText) return `${header}\nresult: ${resultText}`;
      if (header) return header;
      if (resultText) return resultText;
    }
    const parts: string[] = [];
    for (const key of ['text', 'content', 'message', 'summary', 'reason', 'detail', 'caption']) {
      if (key in obj && obj[key] !== undefined && obj[key] !== null) {
        const piece = stringifyPayloadValue(obj[key]).trim();
        if (piece !== '') parts.push(piece);
      }
    }
    if (parts.length > 0) return parts.join('\n');
  }
  return stringifyPayloadValue(payload);
}

function redactedRecordText(record: StreamRecord): string {
  const raw = extractRawPayloadText(record);
  if (raw === '') return '';
  return String(redactSecrets(raw).value);
}

function isCompactionRecord(record: StreamRecord): boolean {
  if (record.kind !== 'lifecycle') return false;
  const payload = record.payload;
  if (payload === null || typeof payload !== 'object') return false;
  const obj = payload as Record<string, unknown>;
  for (const key of ['event', 'type', 'action', 'kind', 'phase']) {
    const val = obj[key];
    if (typeof val === 'string' && val.toLowerCase().includes('compact')) return true;
  }
  return false;
}

function compactionBoundary(
  records: readonly StreamRecord[],
  currentRunEpoch: number,
): {
  boundarySeq: number | null;
  currentRunEpoch: number;
} {
  let boundarySeq: number | null = null;
  for (let i = records.length - 1; i >= 0; i -= 1) {
    const rec = records[i];
    if (rec !== undefined && isCompactionRecord(rec)) {
      boundarySeq = rec.globalSeq;
      break;
    }
  }
  return { boundarySeq, currentRunEpoch };
}

function isPreCompaction(
  record: StreamRecord,
  boundary: { boundarySeq: number | null; currentRunEpoch: number },
): boolean {
  if (boundary.boundarySeq !== null && record.globalSeq < boundary.boundarySeq) return true;
  return record.runEpoch < boundary.currentRunEpoch;
}

function requireOwnedWorkerSession(db: Db, scope: WorkerHistoryScope) {
  const conditions = [
    eq(session.id, scope.sessionId),
    eq(session.kind, 'worker'),
    eq(session.teamId, scope.teamId),
  ];
  if (scope.machineId !== undefined) {
    conditions.push(eq(session.machineId, scope.machineId));
  }
  const row = db
    .select()
    .from(session)
    .where(and(...conditions))
    .get();
  if (row === undefined) {
    throw new HttpError(404, `OAR session ${scope.sessionId} not found`);
  }
  return row;
}

function pagingInt(
  value: number | undefined,
  name: string,
  fallback: number,
  [min, max]: [number, number],
): number {
  if (value === undefined) return fallback;
  if (!Number.isInteger(value) || value < min || value > max) {
    throw new HttpError(400, `invalid params.${name}: expected an integer from ${min} to ${max}`);
  }
  return value;
}

export function searchWorkerHistory(
  db: Db,
  store: OarStreamStore,
  scope: WorkerHistoryScope,
  input: {
    query: string;
    limit?: number;
    beforeSeq?: number;
    kinds?: readonly StreamRecordKind[];
  },
): WorkerHistorySearchResult {
  const terms = input.query.trim().split(/\s+/).filter(Boolean);
  if (terms.length === 0) {
    throw new HttpError(400, 'invalid params.query: expected non-empty search query');
  }
  const limit = pagingInt(input.limit, 'limit', SEARCH_DEFAULT_LIMIT, [1, SEARCH_MAX_LIMIT]);
  const beforeSeq =
    input.beforeSeq !== undefined
      ? pagingInt(input.beforeSeq, 'beforeSeq', 1, [1, Number.MAX_SAFE_INTEGER])
      : undefined;
  const row = requireOwnedWorkerSession(db, scope);
  const records = store.readAll(row.id);
  const boundary = compactionBoundary(records, row.runEpoch);
  const allowedKinds =
    input.kinds !== undefined && input.kinds.length > 0 ? new Set(input.kinds) : SEARCHABLE_KINDS;
  const foldedTerms = terms.map(foldSearchText);
  const hits: WorkerHistoryHit[] = [];

  for (let i = records.length - 1; i >= 0; i -= 1) {
    const rec = records[i];
    if (rec === undefined) continue;
    if (beforeSeq !== undefined && rec.globalSeq >= beforeSeq) continue;
    if (!allowedKinds.has(rec.kind)) continue;
    const text = redactedRecordText(rec);
    if (text === '') continue;
    const folded = foldSearchText(text);
    if (!foldedTerms.every((term) => folded.includes(term))) continue;
    if (hits.length === limit) {
      return {
        trust: WORKER_HISTORY_TRUST,
        sessionId: row.id,
        hits,
        truncated: true,
        nextBeforeSeq: hits.at(-1)?.seq ?? null,
      };
    }
    hits.push({
      seq: rec.globalSeq,
      runEpoch: rec.runEpoch,
      kind: rec.kind,
      at: rec.at,
      snippet: snippetAround(text, folded, foldedTerms),
      ...(isPreCompaction(rec, boundary) ? { preCompaction: true as const } : {}),
    });
  }

  return {
    trust: WORKER_HISTORY_TRUST,
    sessionId: row.id,
    hits,
    truncated: false,
    nextBeforeSeq: null,
  };
}

export function readWorkerHistory(
  db: Db,
  store: OarStreamStore,
  scope: WorkerHistoryScope,
  input: {
    seqs?: readonly number[];
    beforeSeq?: number;
    limit?: number;
    offset?: number;
    maxChars?: number;
  },
): WorkerHistoryReadResult {
  const offset = pagingInt(input.offset, 'offset', 0, [0, Number.MAX_SAFE_INTEGER]);
  const maxChars = pagingInt(input.maxChars, 'maxChars', READ_DEFAULT_CHARS, [1, READ_MAX_CHARS]);
  if (input.seqs !== undefined) {
    if (input.seqs.length === 0) {
      throw new HttpError(400, 'invalid params.seqs: expected at least one seq');
    }
    if (input.seqs.length > READ_MAX_SEQS) {
      throw new HttpError(400, `invalid params.seqs: at most ${READ_MAX_SEQS} seqs`);
    }
    for (const seq of input.seqs) {
      if (!Number.isInteger(seq) || seq <= 0) {
        throw new HttpError(400, 'invalid params.seqs: each seq must be a positive integer');
      }
    }
  } else if (input.beforeSeq === undefined) {
    throw new HttpError(400, 'invalid params.seqs: expected seqs or beforeSeq');
  }

  const row = requireOwnedWorkerSession(db, scope);
  const records = store.readAll(row.id);
  const boundary = compactionBoundary(records, row.runEpoch);
  let selected: StreamRecord[] = [];
  let nextBeforeSeq: number | null = null;

  if (input.seqs !== undefined) {
    const seqSet = new Set(input.seqs);
    selected = records.filter((rec) => seqSet.has(rec.globalSeq));
  } else {
    const limit = pagingInt(input.limit, 'limit', SEARCH_DEFAULT_LIMIT, [1, READ_MAX_SEQS]);
    const beforeSeq = pagingInt(input.beforeSeq, 'beforeSeq', 1, [1, Number.MAX_SAFE_INTEGER]);
    const candidates: StreamRecord[] = [];
    for (let i = records.length - 1; i >= 0; i -= 1) {
      const rec = records[i];
      if (rec === undefined) continue;
      if (rec.globalSeq >= beforeSeq) continue;
      if (BROWSE_EXCLUDED_KINDS.has(rec.kind)) continue;
      candidates.push(rec);
      if (candidates.length > limit) break;
    }
    const hasMore = candidates.length > limit;
    selected = candidates.slice(0, limit);
    const tail = hasMore ? selected.at(-1) : undefined;
    nextBeforeSeq = tail !== undefined ? tail.globalSeq : null;
  }

  let budget = READ_CALL_BUDGET_CHARS;
  const entries: WorkerHistoryEntry[] = selected.map((rec) => {
    const fullText = redactedRecordText(rec);
    const sliceLen = Math.min(maxChars, Math.max(0, budget));
    const content = fullText.slice(offset, offset + sliceLen);
    budget -= content.length;
    const end = offset + content.length;
    return {
      seq: rec.globalSeq,
      runEpoch: rec.runEpoch,
      kind: rec.kind,
      at: rec.at,
      content,
      totalChars: fullText.length,
      nextOffset: end < fullText.length ? end : null,
      ...(isPreCompaction(rec, boundary) ? { preCompaction: true as const } : {}),
    };
  });

  return {
    trust: WORKER_HISTORY_TRUST,
    sessionId: row.id,
    entries,
    ...(input.seqs === undefined ? { nextBeforeSeq } : {}),
  };
}
