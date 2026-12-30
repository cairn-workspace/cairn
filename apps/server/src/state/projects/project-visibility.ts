import { and, eq, exists, isNotNull, isNull, notExists, or, type SQL, sql } from 'drizzle-orm';
import type { AnySQLiteColumn } from 'drizzle-orm/sqlite-core';
import type { Db } from '../../db/client.js';
import { chiefThread, notification, project, todo } from '../../db/schema.js';

export function outsideArchivedProject(
  db: Pick<Db, 'select'>,
  projectId: AnySQLiteColumn | SQL,
): SQL {
  return notExists(
    db
      .select({ one: sql`1` })
      .from(project)
      .where(and(eq(project.id, projectId), isNotNull(project.archivedAt))),
  );
}

export function outsideArchivedThread(
  db: Pick<Db, 'select'>,
  threadId: AnySQLiteColumn | SQL,
): SQL {
  return notExists(
    db
      .select({ one: sql`1` })
      .from(chiefThread)
      .where(and(eq(chiefThread.id, threadId), isNotNull(chiefThread.archivedAt))),
  );
}

export function activeNotificationProject(db: Db): SQL | undefined {
  const refProjectId = sql`json_extract(${notification.entityRef}, '$.projectId')`;
  return and(
    outsideArchivedThread(db, notification.entityId),
    notExists(
      db
        .select({ one: sql`1` })
        .from(todo)
        .where(
          and(
            eq(todo.id, notification.entityId),
            or(
              isNotNull(todo.archivedAt),
              and(
                isNotNull(todo.projectId),
                notExists(
                  db
                    .select({ one: sql`1` })
                    .from(project)
                    .where(and(eq(project.id, todo.projectId), isNull(project.archivedAt))),
                ),
              ),
            ),
          ),
        ),
    ),
    notExists(
      db
        .select({ one: sql`1` })
        .from(chiefThread)
        .where(
          and(
            eq(chiefThread.id, notification.entityId),
            isNotNull(chiefThread.projectId),
            notExists(
              db
                .select({ one: sql`1` })
                .from(project)
                .where(and(eq(project.id, chiefThread.projectId), isNull(project.archivedAt))),
            ),
          ),
        ),
    ),
    or(
      isNull(refProjectId),
      exists(
        db
          .select({ one: sql`1` })
          .from(project)
          .where(and(eq(project.id, refProjectId), isNull(project.archivedAt))),
      ),
    ),
  );
}

export function canDeliverNotification(db: Db, id: string): boolean {
  return (
    db
      .select({ id: notification.id })
      .from(notification)
      .where(and(eq(notification.id, id), activeNotificationProject(db)))
      .get() !== undefined
  );
}
