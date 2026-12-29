import { formatProjectInstructionsSection, projectRepositoryLabel } from '@cairn/shared';
import { and, eq } from 'drizzle-orm';
import type { Db } from '../../db/client.js';
import { project } from '../../db/schema.js';
import { repositoriesOfProjectRow } from './git.js';
import { listedProjects } from './project-scope.js';

export function projectTurnContextTraced(
  db: Db,
  scope: {
    teamId: string;
    agentId: string | null;
    projectId: string | null;
    threadId?: string;
  },
): { text: string; memoryIds: string[]; memoriesOmitted: number } | null {
  if (scope.projectId === null) return null;
  const row = db
    .select({
      name: project.name,
      instructions: project.instructions,
      repoKind: project.repoKind,
      githubRepo: project.githubRepo,
      localPath: project.localPath,
      localMachineId: project.localMachineId,
      baseBranch: project.baseBranch,
      repositories: project.repositories,
    })
    .from(project)
    .where(and(eq(project.id, scope.projectId), listedProjects(scope.teamId)))
    .get();
  if (row === undefined) return null;
  const name = row.name.replace(/[\r\n]+/g, ' ');
  const repositories = repositoriesOfProjectRow(row) ?? [];
  const repositoriesSection =
    repositories.length > 0
      ? [
          `## Project Repositories (${name})`,
          ...repositories.map((repo, index) => {
            const label = projectRepositoryLabel(repo) || repo.repoKind;
            const role = index === 0 ? ' (default)' : '';
            const branch = repo.baseBranch?.trim() ? `, base: ${repo.baseBranch.trim()}` : '';
            const machine =
              repo.repoKind === 'local' && repo.localMachineId
                ? `, machine: ${repo.localMachineId}`
                : '';
            return `- ${label}${role} [${repo.repoKind}${machine}${branch}]`;
          }),
        ].join('\n')
      : '';
  const sections = [
    ...(row.instructions != null ? [formatProjectInstructionsSection(name, row.instructions)] : []),
    ...(repositoriesSection !== '' ? [repositoriesSection] : []),
  ];
  return sections.length > 0
    ? {
        text: sections.join('\n\n'),
        memoryIds: [],
        memoriesOmitted: 0,
      }
    : null;
}
