import type { StreamRecord } from './stream.js';

/** A record that stands for `globalSeq..lastSeq`: one run of streamed words instead of one record per few words. */
export type FoldedRecord<R> = R & { lastSeq?: number };

type Foldable = Pick<StreamRecord, 'sessionId' | 'runEpoch' | 'globalSeq' | 'kind'> & {
  payload?: unknown;
  lastSeq?: number;
};

const payloadOf = (record: Foldable): Record<string, unknown> =>
  (record.payload ?? {}) as Record<string, unknown>;

function wordsOf(record: Foldable): string | null {
  if (record.kind !== 'thinking' && record.kind !== 'assistant') return null;
  const payload = payloadOf(record);
  if (payload.final === true || payload.settled === true) return null;
  if (typeof payload.text === 'string') return payload.text;
  const content = payload.content as { text?: unknown } | null | undefined;
  return typeof content === 'object' && content !== null && typeof content.text === 'string'
    ? content.text
    : null;
}

/** Everything in a record but its words and its number. Every harness names its frames in its own way, so no name is listed here. */
function frameOf(record: Foldable): string {
  const { text, content, sourceSeq: _, ...frame } = payloadOf(record);
  const held = typeof text === 'string' ? content : { ...(content as object), text: null };
  return JSON.stringify([frame, held ?? null]);
}

export const lastSeqOf = (record: { globalSeq: number; lastSeq?: number }): number =>
  record.lastSeq ?? record.globalSeq;

/** Whether `next` goes on with the words of `record`. */
export function continuesRecord(record: Foldable, next: Foldable): boolean {
  return (
    record.kind === next.kind &&
    record.runEpoch === next.runEpoch &&
    record.sessionId === next.sessionId &&
    next.globalSeq === lastSeqOf(record) + 1 &&
    wordsOf(record) !== null &&
    wordsOf(next) !== null &&
    frameOf(record) === frameOf(next)
  );
}

function withText<R extends Foldable>(record: R, text: string, lastSeq: number): R {
  const payload = payloadOf(record);
  return {
    ...record,
    lastSeq,
    payload:
      typeof payload.text === 'string'
        ? { ...payload, text }
        : { ...payload, content: { ...(payload.content as object), text } },
  };
}

/** Joins each run of streamed words into its first record. Nothing else changes, and folding twice changes nothing. */
export function foldRecords<R extends Foldable>(records: readonly R[]): R[] {
  const out: R[] = [];
  let run: { first: R; last: R; words: string[] } | null = null;
  const close = () => {
    if (run === null) return;
    const { first, last, words } = run;
    out.push(words.length === 1 ? first : withText(first, words.join(''), lastSeqOf(last)));
  };
  for (const record of records) {
    const text = wordsOf(record) ?? '';
    if (run !== null && continuesRecord(run.last, record)) {
      run.last = record;
      run.words.push(text);
      continue;
    }
    close();
    run = { first: record, last: record, words: [text] };
  }
  close();
  return out;
}

export const FOLDED_PAGE = { mostRecords: 1_500, turnsAtFirst: 3, mostRaw: 60_000 } as const;

/**
 * Where a page that ends before `end` starts: after at least `limit` folded records, at the message that opened a turn,
 * so a page never begins in the middle of an answer. A turn longer than `mostRecords` is cut between two records.
 */
export function foldedPageStart(
  records: readonly Foldable[],
  end: number,
  limit: number,
  turns: number,
): number {
  let folded = 0;
  let asked = 0;
  for (let i = end - 1; i >= 0; i -= 1) {
    const record = records[i];
    const before = records[i - 1];
    if (record === undefined || (before !== undefined && continuesRecord(before, record))) continue;
    folded += 1;
    if (record.kind === 'user') {
      asked += 1;
      if (folded >= limit && asked >= turns) return i;
    }
    if (folded >= FOLDED_PAGE.mostRecords || end - i >= FOLDED_PAGE.mostRaw) return i;
  }
  return 0;
}
