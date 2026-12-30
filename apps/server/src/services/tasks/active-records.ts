import { and, isNull, type SQL, sql } from 'drizzle-orm';
import type { AnySQLiteColumn } from 'drizzle-orm/sqlite-core';
import type { Db } from '../../db/client.js';
import { chiefThread, todo } from '../../db/schema.js';
import { outsideArchivedProject } from '../../state/projects/project-visibility.js';

export function includingArchived(): SQL {
  return sql`1 = 1`;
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
