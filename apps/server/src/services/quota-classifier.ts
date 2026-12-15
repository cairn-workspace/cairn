import type { Phase, QuotaWait } from '@cairn/shared';
import { eq } from 'drizzle-orm';
import type { Db } from '../db/client.js';
import { chiefMessage, type QuotaWaitRow } from '../db/schema.js';

export const OAR_QUOTA_CONTROL_PREFIX = 'oar-quota-wait-';
export const OAR_QUOTA_CONTROL_KIND = 'oar_quota_wait';

export { isQuotaOrRateLimitError, quotaResetsAtOf } from '@cairn/shared';

/** Read an active waiting quota control's `QuotaWait` without pulling in `quota-wait.ts` cycles. */
export function readWaitingQuotaWait(db: Db, sessionId: string): QuotaWait | null {
  const row = db
    .select({ content: chiefMessage.content })
    .from(chiefMessage)
    .where(eq(chiefMessage.id, `${OAR_QUOTA_CONTROL_PREFIX}${sessionId}`))
    .get();
  if (row === undefined || typeof row.content !== 'string') return null;
  try {
    const parsed = JSON.parse(row.content) as {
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

/** Read an active waiting quota control's `probeAt` without pulling in `quota-wait.ts` cycles. */
export function readWaitingQuotaProbeAt(db: Db, sessionId: string): number | null {
  const wait = readWaitingQuotaWait(db, sessionId);
  return wait !== null && Number.isFinite(wait.probeAt) ? wait.probeAt : null;
}

export const TERMINAL_QUOTA_PHASES: ReadonlySet<Phase> = new Set([
  'done',
  'failed',
  'stopped',
  'closed',
]);

export function cancelQuotaWaitControl(
  db: Db,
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
