import { and, eq, isNull } from 'drizzle-orm';
import type { Db } from '../../db/client.js';
import { project } from '../../db/schema.js';
import { HttpError } from '../../lib/errors.js';

type ProjectRow = typeof project.$inferSelect;

export function isPersonalSpace(row: Pick<ProjectRow, 'personalOwnerId'>): boolean {
  return row.personalOwnerId !== null;
}

export function listedProjects(teamId: string) {
  return and(eq(project.teamId, teamId), isNull(project.personalOwnerId));
}

const PROJECTS_LISTED = 20;

const letters = (text: string) => text.toLowerCase().replace(/[^\p{L}\p{N}]+/gu, '');

export function teamProjectsListing(
  db: Pick<Db, 'select'>,
  teamId: string,
  projectId: string,
): string {
  const rows = db
    .select({ id: project.id, name: project.name })
    .from(project)
    .where(and(listedProjects(teamId), isNull(project.archivedAt)))
    .orderBy(project.name)
    .all();
  const wanted = letters(projectId);
  const close = (name: string) => {
    const have = letters(name);
    return wanted !== '' && have !== '' && (have.includes(wanted) || wanted.includes(have));
  };
  const shown = [
    ...rows.filter((row) => close(row.name)),
    ...rows.filter((row) => !close(row.name)),
  ]
    .slice(0, PROJECTS_LISTED)
    .map((row) => `${row.name} (id: ${row.id})`);
  const more =
    rows.length > shown.length
      ? `, …and ${rows.length - shown.length} more; call \`projects\``
      : '';
  return rows.length === 0
    ? 'This team has no projects.'
    : `This team's projects: ${shown.join(', ')}${more}. Pass one of these ids.`;
}

export function projectNotFound(
  db: Pick<Db, 'select'>,
  teamId: string,
  projectId: string,
): HttpError {
  return new HttpError(
    404,
    `project ${projectId} not found. ${teamProjectsListing(db, teamId, projectId)}`,
  );
}
