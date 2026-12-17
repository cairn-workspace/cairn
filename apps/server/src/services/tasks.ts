import type { TasksQuery, TodoRecord, TodoSection } from '@cairn/shared';
import { and, asc, eq, gte, isNull, or } from 'drizzle-orm';
import { chiefMessage, chiefThread, todo } from '../db/schema.js';
import { askQuestionContentOf, pendingChiefQuestionSql } from './chief-question-store.js';
import { oarCardSessionIdOf } from './oar-card-markers.js';
import { ownershipsOf, sectionOf, TASKS_RECENT_MS } from './owner.js';
import { outsideArchivedProject } from './project-visibility.js';
import { type TodoDeps, type TodoRow, toTodoRecords } from './todos.js';

type TaskQuestion = NonNullable<
  Extract<TasksQuery['entries'][number], { kind: 'todo' }>['question']
>;

export interface ListTasksPrecomputed {
  readonly rows: readonly TodoRow[];
  readonly recordsById: ReadonlyMap<string, TodoRecord & { section: TodoSection | null }>;
  readonly archivedProjectIds: ReadonlySet<string>;
}

export function listTasks(
  deps: Pick<TodoDeps, 'db' | 'homeDir' | 'streamsDir'>,
  teamId: string,
  {
    sectionedOnly = false,
    now = Date.now(),
    precomputed,
  }: { sectionedOnly?: boolean; now?: number; precomputed?: ListTasksPrecomputed } = {},
): TasksQuery {
  let todos: TasksQuery['entries'];
  if (precomputed !== undefined) {
    const recentCutoff = now - TASKS_RECENT_MS;
    const candidates = precomputed.rows
      .filter(
        (row) =>
          row.teamId === teamId &&
          (row.projectId === null || !precomputed.archivedProjectIds.has(row.projectId)) &&
          (row.archivedAt === null || row.archivedAt >= recentCutoff),
      )
      .sort((a, b) => a.seqNum - b.seqNum || (a.id < b.id ? -1 : a.id > b.id ? 1 : 0));
    const supersededIds = new Set(
      candidates
        .filter((row) => row.sourceTodo !== null && row.phase !== 'closed')
        .map((row) => row.sourceTodo as string),
    );
    todos = [];
    for (const row of candidates) {
      const record = precomputed.recordsById.get(row.id);
      if (record === undefined) continue;
      if (
        sectionedOnly &&
        ((row.phase === 'failed' && (row.supersededBy !== null || supersededIds.has(row.id))) ||
          record.section === null)
      ) {
        continue;
      }
      todos.push({ kind: 'todo' as const, ...record });
    }
  } else {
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
    const supersededIds = new Set(
      candidates
        .filter((row) => row.sourceTodo !== null && row.phase !== 'closed')
        .map((row) => row.sourceTodo as string),
    );
    if (sectionedOnly) {
      const eligible = candidates.filter(
        (row) =>
          !(row.phase === 'failed' && (row.supersededBy !== null || supersededIds.has(row.id))),
      );
      const ownershipByTodoId = ownershipsOf(deps.db, eligible, now);
      const rows = eligible.filter(
        (row) => sectionOf(row, ownershipByTodoId.get(row.id) ?? null, now) !== null,
      );
      todos = toTodoRecords(deps, rows, now, {
        ownershipByTodoId,
      }).map((record) => ({ kind: 'todo' as const, ...record }));
    } else {
      todos = toTodoRecords(deps, candidates, now).map((record) => ({
        kind: 'todo' as const,
        ...record,
      }));
    }
  }
  const askingTaskBySession = new Map<string, string>();
  for (const entry of todos) {
    if (entry.kind === 'todo' && entry.section === 'needs_input' && entry.latestBuildId !== null)
      askingTaskBySession.set(entry.latestBuildId, entry.id);
  }
  const taskQuestions = new Map<string, TaskQuestion>();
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
        pendingChiefQuestionSql({ standaloneOnly: true }),
      ),
    )
    .orderBy(asc(chiefMessage.createdAt), asc(chiefMessage.id))
    .all()
    .flatMap(({ message }) => {
      const content = askQuestionContentOf(message.content);
      if (content === null || content.status !== 'pending' || content.forwardedFrom !== undefined)
        return [];
      const sessionId = oarCardSessionIdOf(content);
      const askingTaskId = sessionId === null ? undefined : askingTaskBySession.get(sessionId);
      if (askingTaskId !== undefined) {
        if (!taskQuestions.has(askingTaskId))
          taskQuestions.set(askingTaskId, {
            requestId: content.requestId,
            threadId: message.threadId,
            projectId: message.projectId,
            text: content.questions[0]?.question ?? '',
          });
        return [];
      }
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
  const withQuestions = todos.map((entry) => {
    const question = entry.kind === 'todo' ? taskQuestions.get(entry.id) : undefined;
    return question === undefined ? entry : { ...entry, question };
  });
  return { entries: [...questions, ...withQuestions] };
}
