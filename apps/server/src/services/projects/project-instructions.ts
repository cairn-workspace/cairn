import {
  formatMemorySection,
  formatProjectInstructionsSection,
  PROJECT_MEMORY_HEADING,
} from '@cairn/shared';
import { and, eq } from 'drizzle-orm';
import type { Db } from '../../db/client.js';
import { project } from '../../db/schema.js';
import { injectMemoryDocuments } from '../memory/memory.js';
import { listedProjects } from './project-scope.js';

export function projectTurnContext(
  db: Db,
  scope: {
    teamId: string;
    agentId: string | null;
    projectId: string | null;
    threadId?: string;
  },
): string | null {
  return projectTurnContextTraced(db, scope)?.text ?? null;
}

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
    .select({ name: project.name, instructions: project.instructions })
    .from(project)
    .where(and(eq(project.id, scope.projectId), listedProjects(scope.teamId)))
    .get();
  if (row === undefined) return null;
  const name = row.name.replace(/[\r\n]+/g, ' ');
  const injected =
    scope.agentId === null
      ? { memories: [], omitted: 0 }
      : injectMemoryDocuments(db, {
          agentId: scope.agentId,
          teamId: scope.teamId,
          projectId: scope.projectId,
          projectOnly: true,
          ...(scope.threadId !== undefined ? { threadId: scope.threadId } : {}),
        });
  const memories = injected.memories;
  const sections = [
    ...(row.instructions != null ? [formatProjectInstructionsSection(name, row.instructions)] : []),
    ...(memories.length > 0 || injected.omitted > 0
      ? [formatMemorySection(`${PROJECT_MEMORY_HEADING}${name}）`, memories)]
      : []),
  ];
  return sections.length > 0
    ? {
        text: sections.join('\n\n'),
        memoryIds: memories.map((m) => m.id),
        memoriesOmitted: injected.omitted,
      }
    : null;
}
