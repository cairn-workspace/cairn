import { and, eq, isNull, type SQL, sql } from 'drizzle-orm';
import type { AnySQLiteColumn } from 'drizzle-orm/sqlite-core';
import type { Db } from '../../db/client.js';
import { chiefThread, project, todo } from '../../db/schema.js';
import { outsideArchivedProject } from '../projects/project-visibility.js';

export function activeProjectScope(): SQL {
  return isNull(project.archivedAt);
}

export function includingArchived(): SQL {
  return sql`1 = 1`;
}

export function activeProjectRows(db: Pick<Db, 'select'>, teamId: string) {
  return db
    .select()
    .from(project)
    .where(and(eq(project.teamId, teamId), activeProjectScope()))
    .all();
}

export function activeTodoScope(
  db: Pick<Db, 'select'>,
  projectColumn: AnySQLiteColumn | SQL = todo.projectId,
): SQL {
  return and(isNull(todo.archivedAt), outsideArchivedProject(db, projectColumn)) as SQL;
}

export function activeThreadScope(
  db: Pick<Db, 'select'>,
  projectColumn: AnySQLiteColumn | SQL = chiefThread.projectId,
): SQL {
  return and(isNull(chiefThread.archivedAt), outsideArchivedProject(db, projectColumn)) as SQL;
}
