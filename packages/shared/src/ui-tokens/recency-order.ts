export type TimestampLike = string | number | Date | null | undefined;

export interface RecencyTodoLike {
  id: string;
  lastRunAt?: TimestampLike;
  phaseAt?: TimestampLike;
  archivedAt?: TimestampLike;
  seqNum?: number | null;
  orderIndex?: number | null;
}

const NUMERIC_STRING_RE = /^-?\d+(?:\.\d+)?$/;

export function parseRecencyTimestampMs(value: TimestampLike): number {
  if (value === null || value === undefined || value === '') return 0;
  if (typeof value === 'number') return Number.isFinite(value) ? value : 0;
  if (value instanceof Date) {
    const ms = value.getTime();
    return Number.isFinite(ms) ? ms : 0;
  }
  const trimmed = value.trim();
  if (!trimmed) return 0;
  if (NUMERIC_STRING_RE.test(trimmed)) {
    const numeric = Number(trimmed);
    return Number.isFinite(numeric) ? numeric : 0;
  }
  const parsed = Date.parse(trimmed);
  return Number.isFinite(parsed) ? parsed : 0;
}

export function todoRecencyMs(todo: RecencyTodoLike): number {
  return (
    parseRecencyTimestampMs(todo.lastRunAt) ||
    parseRecencyTimestampMs(todo.phaseAt) ||
    parseRecencyTimestampMs(todo.archivedAt) ||
    0
  );
}

export function compareTodoRecencyDesc(a: RecencyTodoLike, b: RecencyTodoLike): number {
  const byRecency = todoRecencyMs(b) - todoRecencyMs(a);
  if (byRecency !== 0) return byRecency;
  const byPhase = parseRecencyTimestampMs(b.phaseAt) - parseRecencyTimestampMs(a.phaseAt);
  if (byPhase !== 0) return byPhase;
  const bySeq = (b.seqNum ?? 0) - (a.seqNum ?? 0);
  if (bySeq !== 0) return bySeq;
  return a.id.localeCompare(b.id);
}

export function sortTodosByRecencyDesc<T extends RecencyTodoLike>(items: readonly T[]): T[] {
  return [...items].sort(compareTodoRecencyDesc);
}

export function sortArchivedTodosDesc<T extends RecencyTodoLike>(items: readonly T[]): T[] {
  return [...items].sort((a, b) => {
    const byArchived =
      parseRecencyTimestampMs(b.archivedAt) - parseRecencyTimestampMs(a.archivedAt);
    if (byArchived !== 0) return byArchived;
    return compareTodoRecencyDesc(a, b);
  });
}

export function sortTodosForQueue<T extends RecencyTodoLike>(items: readonly T[]): T[] {
  return [...items].sort((a, b) => {
    const byOrder = (a.orderIndex ?? 0) - (b.orderIndex ?? 0);
    if (byOrder !== 0) return byOrder;
    const bySeq = (a.seqNum ?? 0) - (b.seqNum ?? 0);
    if (bySeq !== 0) return bySeq;
    return a.id.localeCompare(b.id);
  });
}

export function sortByTimestampDesc<T>(
  items: readonly T[],
  getTs: (item: T) => TimestampLike,
  getFallbackId?: (item: T) => string,
): T[] {
  return [...items].sort((a, b) => {
    const diff = parseRecencyTimestampMs(getTs(b)) - parseRecencyTimestampMs(getTs(a));
    if (diff !== 0) return diff;
    if (getFallbackId) return getFallbackId(a).localeCompare(getFallbackId(b));
    return 0;
  });
}
