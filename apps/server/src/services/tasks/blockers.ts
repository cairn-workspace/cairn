import { isSessionStepKind, stepKindSchema } from '@cairn/shared';
import { and, inArray, isNull } from 'drizzle-orm';
import type { Db } from '../../db/client.js';
import { todo } from '../../db/schema.js';
import { HttpError } from '../../lib/errors.js';

export const BLOCKED_BY_HOLD = 'blocked-by';
const HOLD_MS = 100 * 365 * 24 * 60 * 60 * 1000;
export const BLOCKED_STEP_KINDS = stepKindSchema.options.filter(
  (kind) => isSessionStepKind(kind) || kind === 'merge' || kind === 'review',
);
const DEAD_ENDS = new Set(['failed', 'closed']);

type TodoRow = typeof todo.$inferSelect;

function blockersOf(db: Db, row: Pick<TodoRow, 'blockedBy'>): TodoRow[] {
  const ids = row.blockedBy ?? [];
  if (ids.length === 0) return [];
  return db
    .select()
    .from(todo)
    .where(and(inArray(todo.id, ids), isNull(todo.archivedAt)))
    .all();
}

function satisfied(_db: Db, blocker: TodoRow): boolean {
  return blocker.phase === 'done';
}

export function blockedNow(db: Db, row: Pick<TodoRow, 'blockedBy'>): boolean {
  const blockers = blockersOf(db, row);
  return (
    new Set(row.blockedBy ?? []).size !== blockers.length ||
    blockers.some((blocker) => !satisfied(db, blocker))
  );
}

export function unmetBlockerTitles(db: Db, row: Pick<TodoRow, 'blockedBy'>): string[] {
  return blockersOf(db, row)
    .filter((blocker) => !satisfied(db, blocker))
    .map((blocker) => blocker.title);
}

export function deadEndBlocker(
  db: Db,
  row: Pick<TodoRow, 'blockedBy'>,
): { id: string; seqNum: number | string | null; phase: string } | null {
  const blockers = blockersOf(db, row);
  const missing = row.blockedBy?.find((id) => !blockers.some((blocker) => blocker.id === id));
  if (missing !== undefined) return { id: missing, seqNum: missing, phase: 'deleted' };
  return blockers.find((blocker) => DEAD_ENDS.has(blocker.phase)) ?? null;
}

export function deadEndBlockerTitles(db: Db, row: Pick<TodoRow, 'blockedBy'>): string[] {
  return blockersOf(db, row)
    .filter((blocker) => DEAD_ENDS.has(blocker.phase))
    .map((blocker) => blocker.title);
}

export function blockedHold(): { holdReason: string; holdUntil: number } {
  return { holdReason: BLOCKED_BY_HOLD, holdUntil: Date.now() + HOLD_MS };
}

type BlockedRow = Pick<TodoRow, 'id' | 'teamId' | 'latestBuildId'>;

export function checkBlockedBy(db: Db, row: BlockedRow, ids: readonly string[]): string[] {
  const unique = [...new Set(ids)];
  if (unique.includes(row.id))
    throw new HttpError(400, 'invalid blockedBy: a task cannot block itself');
  const found = unique.length === 0 ? [] : blockersOf(db, { blockedBy: unique });
  const missing = unique.filter(
    (id) => !found.some((blocker) => blocker.id === id && blocker.teamId === row.teamId),
  );
  if (missing.length > 0)
    throw new HttpError(400, `invalid blockedBy: unknown todo ${missing.join(', ')}`);
  const seen = new Set<string>();
  const stack = [...found];
  while (stack.length > 0) {
    const next = stack.pop() as TodoRow;
    if (next.id === row.id) throw new HttpError(400, 'invalid blockedBy: the edges form a cycle');
    if (seen.has(next.id)) continue;
    seen.add(next.id);
    stack.push(...blockersOf(db, next));
  }
  if (row.latestBuildId !== null && blockedNow(db, { blockedBy: unique })) {
    // The "already running" gate read claimed `step` rows; that table is dropped, so no step run
    // can be in flight for this build.
  }
  return unique;
}
