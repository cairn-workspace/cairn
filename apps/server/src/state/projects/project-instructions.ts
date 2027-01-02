import {
  formatProjectInstructionsSection,
  type ProjectRepository,
  projectMergeConfigSchema,
  projectRepositoryLabel,
  WORKSPACE_MARKERS,
} from '@cairn/shared';
import { and, asc, eq, isNull } from 'drizzle-orm';
import type { Db } from '../../db/client.js';
import { project } from '../../db/schema.js';
import { readMemoryDocument } from '../../memory/memory-files.js';
import { stripDuplicateMemoryLines } from '../../memory/project-instruction-dedupe.js';
import { repositoriesOfProjectRow } from './git.js';
import { listedProjects } from './project-scope.js';

const MAX_WORKER_MEMORY_CHARS = 8_000;

function boundWorkerMemory(content: string): string {
  const trimmed = content.trim();
  if (trimmed === '') return '';
  return trimmed.length <= MAX_WORKER_MEMORY_CHARS
    ? trimmed
    : `${trimmed.slice(0, MAX_WORKER_MEMORY_CHARS - 1)}…`;
}

export function projectTurnContextTraced(
  db: Db,
  scope: {
    teamId: string;
    agentId: string | null;
    projectId: string | null;
    threadId?: string;
    dataDir?: string;
  },
): { text: string; memoryIds: string[]; memoriesOmitted: number } | null {
  const sections: string[] = [];
  if (scope.dataDir !== undefined) {
    const teamMem = readMemoryDocument(
      scope.dataDir,
      { teamId: scope.teamId, projectId: null },
      WORKSPACE_MARKERS.memoryIndex,
    );
    const boundedTeam = teamMem !== null ? boundWorkerMemory(teamMem.content) : '';
    if (boundedTeam !== '') {
      sections.push(`## User & Team Preferences (MEMORY.md)\n${boundedTeam}`);
    }
  }
  if (scope.projectId !== null) {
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
        autonomy: project.autonomy,
      })
      .from(project)
      .where(and(eq(project.id, scope.projectId), listedProjects(scope.teamId)))
      .get();
    if (row !== undefined) {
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
      if (row.instructions != null) {
        sections.push(formatProjectInstructionsSection(name, row.instructions));
      }
      const proactivity = projectMergeConfigSchema.parse(row.autonomy ?? {}).proactivity;
      if (proactivity !== 'balanced') {
        sections.push(`## Project Proactivity\nLevel: ${proactivity}`);
      }
      if (repositoriesSection !== '') {
        sections.push(repositoriesSection);
      }
      if (scope.dataDir !== undefined) {
        const projectMem = readMemoryDocument(
          scope.dataDir,
          { teamId: scope.teamId, projectId: scope.projectId },
          WORKSPACE_MARKERS.memoryIndex,
        );
        const projectMemContent =
          projectMem !== null
            ? row.instructions !== null
              ? stripDuplicateMemoryLines(projectMem.content, row.instructions).content
              : projectMem.content
            : '';
        const boundedProject = projectMemContent !== '' ? boundWorkerMemory(projectMemContent) : '';
        if (boundedProject !== '') {
          sections.push(`## Project Memory (${name})\n${boundedProject}`);
        }
      }
    }
  }
  return sections.length > 0
    ? {
        text: sections.join('\n\n'),
        memoryIds: [],
        memoriesOmitted: 0,
      }
    : null;
}

const MAX_WORKSPACE_PROJECTS_IN_PROMPT = 20;

export function coordinatorRepositoryLabel(repo: ProjectRepository): string {
  return repo.repoKind === 'github' ? (repo.githubRepo?.trim() ?? '') : 'local';
}

export function formatWorkspaceProjectsPromptSection(
  db: Db,
  teamId: string,
  projectId: string | null,
): string {
  const rows = db
    .select({
      id: project.id,
      name: project.name,
      repoKind: project.repoKind,
      githubRepo: project.githubRepo,
      localPath: project.localPath,
      localMachineId: project.localMachineId,
      baseBranch: project.baseBranch,
      repositories: project.repositories,
    })
    .from(project)
    .where(and(listedProjects(teamId), isNull(project.archivedAt)))
    .orderBy(asc(project.name))
    .all();
  if (rows.length === 0) return '';
  const sanitize = (value: string) => value.replace(/[\r\n]+/g, ' ').trim();
  const bound = projectId !== null ? rows.find((row) => row.id === projectId) : undefined;
  if (bound !== undefined) {
    return [
      '## Thread Scope',
      `Bound to project \`${sanitize(bound.name)}\` (id: \`${bound.id}\`).`,
    ].join('\n');
  }
  const lines = rows.slice(0, MAX_WORKSPACE_PROJECTS_IN_PROMPT).map((row) => {
    const repos = repositoriesOfProjectRow(row) ?? [];
    const primaryRepo = repos[0] !== undefined ? coordinatorRepositoryLabel(repos[0]).trim() : '';
    const repoPart = primaryRepo !== '' ? ` (${primaryRepo})` : '';
    return `- \`${sanitize(row.name)}\`${repoPart}`;
  });
  const more =
    rows.length > lines.length ? [`- …and ${rows.length - lines.length} more projects`] : [];
  return [
    '## Workspace Projects',
    'Thread scope: global (no project bound). Active projects:',
    ...lines,
    ...more,
  ].join('\n');
}
