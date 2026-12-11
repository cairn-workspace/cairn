import { eq } from 'drizzle-orm';
import type { Db } from '../db/client.js';
import { chiefMessage, type QuotaWaitRow } from '../db/schema.js';

export const OAR_QUOTA_CONTROL_PREFIX = 'oar-quota-wait-';
export const OAR_QUOTA_CONTROL_KIND = 'oar_quota_wait';

const QUOTA_OR_RATE_LIMIT_TEXT = /quota|rate.?limit|usage limit|too many requests/i;

function epochOf(value: unknown): number | null {
  if (typeof value === 'number' && Number.isFinite(value)) return Math.trunc(value);
  if (typeof value === 'string') {
    const parsed = Date.parse(value);
    if (Number.isFinite(parsed)) return parsed;
  }
  return null;
}

/**
 * Single classifier for quota and rate-limit error payloads across stream append,
 * provider failure recording, and todo read derivation. Auth failures always keep
 * their own verdict; plain words containing "rate" (such as "generate") never match.
 */
export function isQuotaOrRateLimitError(payload: Record<string, unknown>): boolean {
  if (payload.failure === 'auth') return false;
  if (
    payload.failure === 'quota' ||
    payload.failure === 'rate_limited' ||
    payload.outcome === 'rate_limited' ||
    payload.code === 'quota' ||
    payload.code === 'rate_limited'
  ) {
    return true;
  }
  if (payload.status === 429) return true;
  const haystack = [payload.reason, payload.message, payload.error, payload.code]
    .filter((value): value is string => typeof value === 'string')
    .join('\n');
  return haystack !== '' && QUOTA_OR_RATE_LIMIT_TEXT.test(haystack);
}

/** Extract OAR's reset/retry timestamp (epoch ms) from an error or lifecycle payload. */
export function quotaResetsAtOf(payload: Record<string, unknown>): number | null {
  return (
    epochOf(payload.resetsAt) ??
    epochOf(payload.retryAt) ??
    epochOf(payload.resumesAt) ??
    epochOf(payload.resetAt) ??
    epochOf(payload.retry_at)
  );
}

/** Read an active waiting quota control's `probeAt` without pulling in `quota-wait.ts` cycles. */
export function readWaitingQuotaProbeAt(db: Db, sessionId: string): number | null {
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
    const probeAt = parsed.quota?.probeAt;
    return typeof probeAt === 'number' && Number.isFinite(probeAt) ? probeAt : null;
  } catch {
    return null;
  }
}
