import type { WorkStep } from "./work-trace-types";

interface TimelineRow {
  key: string;
  steps?: WorkStep[];
}

function sameData(a: unknown, b: unknown): boolean {
  if (Object.is(a, b)) return true;
  if (typeof a !== "object" || typeof b !== "object" || a === null || b === null) return false;
  if (Array.isArray(a) !== Array.isArray(b)) return false;
  const left = a as Record<string, unknown>;
  const right = b as Record<string, unknown>;
  const keys = Object.keys(left);
  return keys.length === Object.keys(right).length && keys.every((key) => key in right && sameData(left[key], right[key]));
}

function keepUnchanged<T extends { key: string }>(before: T[], after: T[], keep: (was: T, now: T) => T): T[] {
  const byKey = new Map(before.map((entry) => [entry.key, entry]));
  const merged = after.map((entry) => {
    const was = byKey.get(entry.key);
    return was ? keep(was, entry) : entry;
  });
  return merged.length === before.length && merged.every((entry, i) => entry === before[i]) ? before : merged;
}

const keepStep = (was: WorkStep, now: WorkStep): WorkStep => (sameData(was, now) ? was : now);

/**
 * A projection builds new objects for the whole conversation each time. This hands back the earlier
 * object for every row and step whose content is the same, so the view updates only what changed.
 * Callers treat the rows as read-only.
 */
export function createTimelineReuse<T extends TimelineRow>(): (rows: T[]) => T[] {
  let shown: T[] = [];
  return (rows) => {
    shown = keepUnchanged(shown, rows, (was, now) => {
      const next = was.steps && now.steps ? { ...now, steps: keepUnchanged(was.steps, now.steps, keepStep) } : now;
      return sameData(was, next) ? was : next;
    });
    return shown;
  };
}
