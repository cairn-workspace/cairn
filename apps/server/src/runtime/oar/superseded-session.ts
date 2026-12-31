import { and, eq, sql } from 'drizzle-orm';
import type { Db } from '../../db/client.js';
import { session, todo, todoRun } from '../../db/schema.js';

export const supersededSessionCondition = sql`EXISTS (SELECT 1 FROM ${todoRun} WHERE ${todoRun.runId} = ${session.id}) AND NOT EXISTS (SELECT 1 FROM ${todo} AS current WHERE current.latestBuildId = ${session.id})`;

export function isSupersededWorkerSession(db: Db, sessionId: string): boolean {
  return (
    db
      .select({ id: session.id })
      .from(session)
      .where(and(eq(session.id, sessionId), supersededSessionCondition))
      .get() !== undefined
  );
}
