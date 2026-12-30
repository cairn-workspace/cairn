import { and, eq, inArray, isNotNull, isNull, notInArray, type SQL } from 'drizzle-orm';
import type { Db } from '../../db/client.js';
import { session } from '../../db/schema.js';
import { nowMs } from '../../lib/ids.js';

export type SessionStatus = (typeof session.$inferSelect)['status'];
export type SessionKind = (typeof session.$inferSelect)['kind'];

export interface WriteSessionStatusParams {
  readonly sessionId?: string;
  readonly sessionIds?: readonly string[];
  readonly status: SessionStatus;
  readonly kind?: SessionKind;
  readonly teamId?: string;
  readonly expectedRunEpoch?: number;
  readonly expectedMachineId?: string | null;
  readonly requireQueuedAtNotNull?: boolean;
  readonly allowedFromStatuses?: readonly SessionStatus[];
  readonly excludedFromStatuses?: readonly SessionStatus[];
  readonly closedAt?: number | null;
  readonly updatedAt?: number;
  readonly extra?: Partial<typeof session.$inferInsert>;
}

export function writeSessionStatus(db: Db, params: WriteSessionStatusParams): number {
  const at = params.updatedAt ?? nowMs();
  const whereParts: SQL[] = [];
  if (params.sessionId !== undefined) {
    whereParts.push(eq(session.id, params.sessionId));
  } else if (params.sessionIds !== undefined) {
    if (params.sessionIds.length === 0) return 0;
    whereParts.push(inArray(session.id, [...params.sessionIds]));
  } else {
    return 0;
  }
  if (params.kind !== undefined) whereParts.push(eq(session.kind, params.kind));
  if (params.teamId !== undefined) whereParts.push(eq(session.teamId, params.teamId));
  if (params.expectedRunEpoch !== undefined)
    whereParts.push(eq(session.runEpoch, params.expectedRunEpoch));
  if (params.expectedMachineId !== undefined) {
    whereParts.push(
      params.expectedMachineId === null
        ? isNull(session.machineId)
        : eq(session.machineId, params.expectedMachineId),
    );
  }
  if (params.requireQueuedAtNotNull === true) whereParts.push(isNotNull(session.queuedAt));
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
