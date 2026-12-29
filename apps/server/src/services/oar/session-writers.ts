import { and, eq, inArray, notInArray, type SQL } from 'drizzle-orm';
import type { Db } from '../../db/client.js';
import { session } from '../../db/schema.js';
import { nowMs } from '../../lib/ids.js';

export type SessionStatus = (typeof session.$inferSelect)['status'];

export interface WriteSessionStatusParams {
  readonly sessionId: string;
  readonly status: SessionStatus;
  readonly teamId?: string;
  readonly expectedRunEpoch?: number;
  readonly allowedFromStatuses?: readonly SessionStatus[];
  readonly excludedFromStatuses?: readonly SessionStatus[];
  readonly closedAt?: number | null;
  readonly updatedAt?: number;
  readonly extra?: Partial<typeof session.$inferInsert>;
}

export function writeSessionStatus(db: Db, params: WriteSessionStatusParams): number {
  const at = params.updatedAt ?? nowMs();
  const whereParts: SQL[] = [eq(session.id, params.sessionId)];
  if (params.teamId !== undefined) {
    whereParts.push(eq(session.teamId, params.teamId));
  }
  if (params.expectedRunEpoch !== undefined) {
    whereParts.push(eq(session.runEpoch, params.expectedRunEpoch));
  }
  if (params.allowedFromStatuses !== undefined) {
    if (params.allowedFromStatuses.length === 0) return 0;
    whereParts.push(inArray(session.status, [...params.allowedFromStatuses]));
  }
  if (params.excludedFromStatuses !== undefined && params.excludedFromStatuses.length > 0) {
    whereParts.push(notInArray(session.status, [...params.excludedFromStatuses]));
  }
  return db
    .update(session)
    .set({
      ...params.extra,
      status: params.status,
      ...(params.closedAt !== undefined ? { closedAt: params.closedAt } : {}),
      updatedAt: at,
    })
    .where(whereParts.length === 1 ? whereParts[0] : and(...whereParts))
    .run().changes;
}
