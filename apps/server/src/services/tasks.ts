import type { TasksQuery } from '@cairn/shared';
import { and, asc, eq, gte, isNull, or } from 'drizzle-orm';
import { chiefMessage, chiefThread, todo } from '../db/schema.js';
import { askQuestionContentOf } from './chief-question-store.js';
import { activeOrchestrationTodoIds, ownershipOf, sectionOf, TASKS_RECENT_MS } from './owner.js';
import { outsideArchivedProject } from './project-visibility.js';
import { type TodoDeps, toTodoRecords } from './todos.js';

export function listTasks(
  deps: Pick<TodoDeps, 'db' | 'homeDir' | 'streamsDir'>,
  teamId: string,
  { sectionedOnly = false, now = Date.now() }: { sectionedOnly?: boolean; now?: number } = {},
): TasksQuery {
  const candidates = deps.db
    .select()
    .from(todo)
    .where(
      and(
        eq(todo.teamId, teamId),
        outsideArchivedProject(deps.db, todo.projectId),
        or(isNull(todo.archivedAt), gte(todo.archivedAt, now - TASKS_RECENT_MS)),
      ),
    )
    .orderBy(asc(todo.seqNum), asc(todo.id))
    .all();
  const orchestrating =
    sectionedOnly && candidates.some((row) => row.phase === 'todo')
      ? activeOrchestrationTodoIds(deps.db, teamId)
      : new Set<string>();
  const supersededIds = new Set(
    candidates
      .filter((row) => row.sourceTodo !== null && row.phase !== 'closed')
      .map((row) => row.sourceTodo as string),
  );
  const rows = candidates.filter(
    (row) =>
      !sectionedOnly ||
      (!(row.phase === 'failed' && (row.supersededBy !== null || supersededIds.has(row.id))) &&
        sectionOf(row, ownershipOf(deps.db, row, now), now, false, orchestrating.has(row.id)) !==
          null),
  );
  const todos = toTodoRecords(deps, rows, now).map((record) => ({
    kind: 'todo' as const,
    ...record,
  }));
  const questions: TasksQuery['entries'] = deps.db
    .select({ message: chiefMessage })
    .from(chiefMessage)
    .innerJoin(chiefThread, eq(chiefThread.id, chiefMessage.threadId))
    .where(
      and(
        eq(chiefThread.teamId, teamId),
        isNull(chiefThread.archivedAt),
        outsideArchivedProject(deps.db, chiefThread.projectId),
        outsideArchivedProject(deps.db, chiefMessage.projectId),
        eq(chiefMessage.role, 'assistant'),
      ),
    )
    .orderBy(asc(chiefMessage.createdAt), asc(chiefMessage.id))
    .all()
    .flatMap(({ message }) => {
      const content = askQuestionContentOf(message.content);
      if (content === null || content.status !== 'pending' || content.forwardedFrom !== undefined)
        return [];
      return [
        {
          kind: 'question' as const,
          requestId: content.requestId,
          threadId: message.threadId,
          projectId: message.projectId,
          title: content.questions[0]?.header ?? '',
          section: 'needs_input' as const,
          createdAt: message.createdAt,
          content,
        },
      ];
    });
  return { entries: [...questions, ...todos] };
}
