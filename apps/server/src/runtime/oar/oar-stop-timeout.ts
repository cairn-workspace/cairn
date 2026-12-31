import { and, eq, lte } from 'drizzle-orm';
import type { Db } from '../../db/client.js';
import { session } from '../../db/schema.js';
import { nowMs } from '../../lib/ids.js';
import { writeSessionStatus } from './session-writers.js';

export const STOP_ACK_TIMEOUT_MS = 30_000;

export function expireStoppingSession(
  db: Db,
  sessionId: string,
  options: { now?: number; runEpoch?: number } = {},
): boolean {
  const now = options.now ?? nowMs();
  return (
    writeSessionStatus(db, {
      sessionId,
      kind: 'worker',
      status: 'needs_attention',
      allowedFromStatuses: ['stopping'],
      ...(options.runEpoch !== undefined ? { expectedRunEpoch: options.runEpoch } : {}),
      updatedAt: now,
    }) > 0
  );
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
  writeSessionStatus(db, {
    sessionIds: expired,
    kind: 'worker',
    status: 'needs_attention',
    allowedFromStatuses: ['stopping'],
    updatedAt: now,
  });
  return expired;
}
