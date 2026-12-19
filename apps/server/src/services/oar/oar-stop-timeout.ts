import { and, eq, inArray, lte } from 'drizzle-orm';
import type { Db } from '../../db/client.js';
import { session } from '../../db/schema.js';
import { nowMs } from '../../lib/ids.js';

export const STOP_ACK_TIMEOUT_MS = 30_000;

export function expireStoppingSession(
  db: Db,
  sessionId: string,
  options: { now?: number; runEpoch?: number } = {},
): boolean {
  const now = options.now ?? nowMs();
  const conditions = [
    eq(session.id, sessionId),
    eq(session.kind, 'worker'),
    eq(session.status, 'stopping'),
  ];
  if (options.runEpoch !== undefined) {
    conditions.push(eq(session.runEpoch, options.runEpoch));
  }
  const result = db
    .update(session)
    .set({ status: 'needs_attention', updatedAt: now })
    .where(and(...conditions))
    .run();
  return result.changes > 0;
}

export function expireStalledStops(
  db: Db,
  options: { now?: number; timeoutMs?: number } = {},
): string[] {
  const now = options.now ?? nowMs();
  const timeoutMs = options.timeoutMs ?? STOP_ACK_TIMEOUT_MS;
  const expired = db
    .select({ id: session.id })
    .from(session)
    .where(
      and(
        eq(session.kind, 'worker'),
        eq(session.status, 'stopping'),
        lte(session.updatedAt, now - timeoutMs),
      ),
    )
    .all()
    .map((row) => row.id);
  if (expired.length === 0) return [];
  db.update(session)
    .set({ status: 'needs_attention', updatedAt: now })
    .where(
      and(inArray(session.id, expired), eq(session.kind, 'worker'), eq(session.status, 'stopping')),
    )
    .run();
  return expired;
}
