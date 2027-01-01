import { eq } from 'drizzle-orm';
import type { Db } from '../../db/client.js';
import { chief, chiefThread } from '../../db/schema.js';

export function isLiveChiefThread(db: Db, threadId: string): boolean {
  const row = db
    .select({ archivedAt: chiefThread.archivedAt })
    .from(chiefThread)
    .where(eq(chiefThread.id, threadId))
    .get();
  return row !== undefined && row.archivedAt === null;
}

/** A Coordinator follows this task in an open conversation, so it is the one that tells the owner. */
export function isTodoWatched(db: Db, teamId: string, todoId: string): boolean {
  return db
    .select({ watches: chief.watches })
    .from(chief)
    .where(eq(chief.teamId, teamId))
    .all()
    .some((row) =>
      row.watches.some((watch) => watch.todoId === todoId && isLiveChiefThread(db, watch.threadId)),
    );
}
