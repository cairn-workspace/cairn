import {
  OAR_QUOTA_WAIT_KIND,
  type Phase,
  type QuotaWait,
  TERMINAL_TODO_PHASES,
} from '@cairn/shared';
import { eq, inArray } from 'drizzle-orm';
import type { Db } from '../../db/client.js';
import { chiefMessage, type QuotaWaitRow, todoRun } from '../../db/schema.js';

export const OAR_QUOTA_CONTROL_PREFIX = 'oar-quota-wait-';
export const OAR_QUOTA_CONTROL_KIND = OAR_QUOTA_WAIT_KIND;

export { isQuotaOrRateLimitError, quotaResetsAtOf } from '@cairn/shared';

function parseWaitingQuotaWait(content: unknown): QuotaWait | null {
  if (typeof content !== 'string') return null;
  try {
    const parsed = JSON.parse(content) as {
      kind?: unknown;
      state?: unknown;
      quota?: Partial<QuotaWaitRow>;
    };
    if (parsed.kind !== OAR_QUOTA_CONTROL_KIND || parsed.state !== 'waiting') return null;
    const q = parsed.quota;
    if (
      q === undefined ||
      (q.kind !== 'quota' && q.kind !== 'capacity') ||
      typeof q.providerId !== 'string' ||
      (q.label !== null && typeof q.label !== 'string') ||
      (q.retryAfterMs !== null && typeof q.retryAfterMs !== 'number') ||
      typeof q.probeAt !== 'number'
    ) {
      return null;
    }
    return {
      kind: q.kind,
      providerId: q.providerId,
      label: q.label,
      modelId: null,
      retryAfterMs: q.retryAfterMs,
      probeAt: q.probeAt,
      userResumeAt: q.userResumeAt ?? null,
    };
  } catch {
    return null;
  }
}

const QUOTA_WAIT_CHUNK = 500;

export function readWaitingQuotaWaits(
  db: Db,
  sessionIds: Iterable<string>,
): Map<string, QuotaWait> {
  const unique = [...new Set(sessionIds)];
  const out = new Map<string, QuotaWait>();
  for (let offset = 0; offset < unique.length; offset += QUOTA_WAIT_CHUNK) {
    const chunk = unique.slice(offset, offset + QUOTA_WAIT_CHUNK);
    const controlIds = chunk.map((sid) => `${OAR_QUOTA_CONTROL_PREFIX}${sid}`);
    const rows = db
      .select({ id: chiefMessage.id, content: chiefMessage.content })
      .from(chiefMessage)
      .where(inArray(chiefMessage.id, controlIds))
      .all();
    for (const row of rows) {
      const wait = parseWaitingQuotaWait(row.content);
      if (wait !== null) out.set(row.id.slice(OAR_QUOTA_CONTROL_PREFIX.length), wait);
    }
  }
  return out;
}

export const TERMINAL_QUOTA_PHASES: ReadonlySet<Phase> = new Set(TERMINAL_TODO_PHASES);

export function cancelQuotaWaitControl(
  db: Pick<Db, 'select' | 'update'>,
  sessionId: string,
  now: number = Date.now(),
): boolean {
  const id = `${OAR_QUOTA_CONTROL_PREFIX}${sessionId}`;
  const row = db
    .select({ content: chiefMessage.content })
    .from(chiefMessage)
    .where(eq(chiefMessage.id, id))
    .get();
  if (row === undefined || typeof row.content !== 'string') return false;
  try {
    const parsed = JSON.parse(row.content) as {
      kind?: unknown;
      state?: unknown;
      [k: string]: unknown;
    };
    if (parsed.kind !== OAR_QUOTA_CONTROL_KIND || parsed.state !== 'waiting') return false;
    db.update(chiefMessage)
      .set({ content: JSON.stringify({ ...parsed, state: 'cancelled', updatedAt: now }) })
      .where(eq(chiefMessage.id, id))
      .run();
    return true;
  } catch {
    return false;
  }
}

export function cancelQuotaWaitControlsForTodo(
  db: Db,
  todoId: string,
  extraSessionIds: ReadonlyArray<string | null | undefined> = [],
  now: number = Date.now(),
): number {
  const sessionIds = new Set<string>();
  for (const sid of extraSessionIds) {
    if (typeof sid === 'string' && sid !== '') sessionIds.add(sid);
  }
  const runRows = db
    .select({ runId: todoRun.runId })
    .from(todoRun)
    .where(eq(todoRun.todoId, todoId))
    .all();
  for (const runRow of runRows) {
    if (runRow.runId !== '') sessionIds.add(runRow.runId);
  }
  let cancelled = 0;
  for (const sid of sessionIds) {
    if (cancelQuotaWaitControl(db, sid, now)) cancelled += 1;
  }
  return cancelled;
}
