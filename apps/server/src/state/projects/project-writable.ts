import { and, eq } from 'drizzle-orm';
import type { Db } from '../../db/client.js';
import { project } from '../../db/schema.js';
import { HttpError, taskArchived } from '../../lib/errors.js';

export function assertProjectWritable(
  db: Pick<Db, 'select'>,
  teamId: string,
  projectId: string,
): void {
  const row = db
    .select({ archivedAt: project.archivedAt })
    .from(project)
    .where(and(eq(project.id, projectId), eq(project.teamId, teamId)))
    .get();
  if (row?.archivedAt != null)
    throw new HttpError(409, `project ${projectId} is archived; unarchive it before changing it`);
}

export function assertTodoWritable(
  db: Db,
  todo: {
    teamId: string;
    projectId: string | null | undefined;
    archivedAt?: number | null | undefined;
  },
): void {
  if (todo.projectId != null) assertProjectWritable(db, todo.teamId, todo.projectId);
  if (todo.archivedAt != null) throw taskArchived();
}
