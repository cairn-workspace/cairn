import {
  orchestratedTodoIdOf,
  type TasksQuery,
  type TodoExecution,
  type TodoRecord,
  type TodoSection,
  WATCH_PROVENANCE_PREFIX,
} from '@cairn/shared';
import { sortTodosByRecencyDesc, sortTodosForQueue } from '@cairn/shared/recency-order';
import { and, asc, eq, gte, inArray, isNull, or } from 'drizzle-orm';
import {
  coordinatorProfile,
  type TeamRoutingSnapshot,
} from '../../accounts/providers/routing-rules.js';
import { chiefMessage, chiefThread, coordinatorInput, todo } from '../../db/schema.js';
import { oarCardSessionIdOf } from '../../runtime/oar/oar-card-markers.js';
import { HAND_BACK_PROVENANCE_PREFIX, turnProvenance } from '../../runtime/oar/turn-provenance.js';
import { outsideArchivedProject } from '../../state/projects/project-visibility.js';
import { ownershipsOf, sectionOf, TASKS_RECENT_MS } from '../../system/owner.js';
import {
  askQuestionContentOf,
  pendingChiefQuestionSql,
} from '../coordinator/coordinator-question-store.js';
import { harnessRuntimeForTeamProvider } from './dispatch-eligibility.js';
import { getTodoRow, type TodoDeps, type TodoRow, toTodoRecords } from './todo-read.js';

type TaskQuestion = NonNullable<
  Extract<TasksQuery['entries'][number], { kind: 'todo' }>['question']
>;

export interface ListTasksPrecomputed {
  readonly rows: readonly TodoRow[];
  readonly recordsById: ReadonlyMap<string, TodoRecord & { section: TodoSection | null }>;
  readonly archivedProjectIds: ReadonlySet<string>;
  readonly routingSnapshot?: TeamRoutingSnapshot;
}

type TodoEntry = Extract<TasksQuery['entries'][number], { kind: 'todo' }>;

const TODO_LINK_RE = /\(todo:([A-Za-z0-9_-]+)\)/;
const WAKE_TODO_ID_RE = /\(todoId:\s*([A-Za-z0-9_-]+)\)/;

function todoIdFromCoordinatorPrompt(prompt: string | null): string | null {
  if (prompt === null) return null;
  const provenance = turnProvenance(prompt);
  if (provenance !== null) {
    if (provenance.startsWith(WATCH_PROVENANCE_PREFIX)) {
      return provenance.slice(WATCH_PROVENANCE_PREFIX.length) || null;
    }
    if (provenance.startsWith(HAND_BACK_PROVENANCE_PREFIX)) {
      return provenance.slice(HAND_BACK_PROVENANCE_PREFIX.length) || null;
    }
  }
  const orchestrated = orchestratedTodoIdOf(prompt);
  if (orchestrated !== null) return orchestrated;
  return TODO_LINK_RE.exec(prompt)?.[1] ?? WAKE_TODO_ID_RE.exec(prompt)?.[1] ?? null;
}

function quotedTodoExecution(
  todos: readonly TodoEntry[],
  projectId: string | null,
  questionText: string,
): TodoExecution | undefined {
  const linkMatch = TODO_LINK_RE.exec(questionText)?.[1];
  if (linkMatch !== undefined) {
    const linked = todos.find((entry) => entry.id === linkMatch && entry.execution !== undefined);
    if (linked?.execution !== undefined) return linked.execution;
  }
  const candidates = todos
    .filter(
      (entry) =>
        entry.execution !== undefined &&
        entry.title.trim() !== '' &&
        questionText.includes(`「${entry.title}」`),
    )
    .sort((a, b) => {
      const aScope = projectId !== null && a.projectId === projectId ? 1 : 0;
      const bScope = projectId !== null && b.projectId === projectId ? 1 : 0;
      if (aScope !== bScope) return bScope - aScope;
      if (a.title.length !== b.title.length) return b.title.length - a.title.length;
      return b.phaseAt - a.phaseAt;
    });
  return candidates[0]?.execution;
}

function coordinatorThreadExecution(
  deps: Pick<TodoDeps, 'db'>,
  teamId: string,
  thread: { id: string; projectId: string | null; sessionRuntime: string },
  messageProjectId: string | null,
  routingSnapshot?: TeamRoutingSnapshot,
): TodoExecution | undefined {
  const profile = coordinatorProfile(
    deps.db,
    teamId,
    thread.projectId ?? messageProjectId,
    thread.id,
    routingSnapshot,
  );
  const runtime =
    profile?.provider != null
      ? harnessRuntimeForTeamProvider(deps.db, teamId, profile.provider, routingSnapshot?.providers)
      : thread.sessionRuntime;
  if (
    runtime === '' &&
    profile?.modelId == null &&
    profile?.provider == null &&
    profile?.machineId == null
  ) {
    return undefined;
  }
  return {
    ...(runtime !== '' ? { runtime } : {}),
    ...(profile?.modelId != null ? { modelId: profile.modelId } : {}),
    ...(profile?.provider != null ? { provider: profile.provider } : {}),
    ...(profile?.machineId != null ? { machineId: profile.machineId } : {}),
  };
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
  let todos: TodoEntry[];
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
  const todosById = new Map(todos.map((entry) => [entry.id, entry] as const));
  const askingTaskBySession = new Map<string, string>();
  const taskBySession = new Map<string, string>();
  for (const entry of todos) {
    if (entry.latestBuildId !== null) {
      taskBySession.set(entry.latestBuildId, entry.id);
      if (entry.section === 'needs_input') {
        askingTaskBySession.set(entry.latestBuildId, entry.id);
      }
    }
  }
  const taskQuestions = new Map<string, TaskQuestion>();
  const pendingRows = deps.db
    .select({
      message: chiefMessage,
      thread: {
        id: chiefThread.id,
        projectId: chiefThread.projectId,
        sessionRuntime: chiefThread.sessionRuntime,
      },
    })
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
    .all();

  const askedStepIds = new Set<string>();
  const parsedRows = pendingRows.flatMap(({ message, thread }) => {
    const content = askQuestionContentOf(message.content);
    if (content === null || content.status !== 'pending' || content.forwardedFrom !== undefined) {
      return [];
    }
    const sessionId = oarCardSessionIdOf(content);
    const mergeSessionId = content.merge?.sessionId ?? null;
    const askingTaskId =
      (content.todoId !== undefined && todosById.has(content.todoId)
        ? content.todoId
        : undefined) ??
      (mergeSessionId !== null ? taskBySession.get(mergeSessionId) : undefined) ??
      (sessionId !== null ? askingTaskBySession.get(sessionId) : undefined);
    if (askingTaskId !== undefined) {
      if (!taskQuestions.has(askingTaskId)) {
        taskQuestions.set(askingTaskId, {
          requestId: content.requestId,
          threadId: message.threadId,
          projectId: message.projectId,
          text: content.questions[0]?.question ?? '',
          content,
        });
      }
      return [];
    }
    for (const ref of content.askedFor ?? []) askedStepIds.add(ref);
    return [{ message, thread, content }];
  });

  const stepPromptById = new Map<string, string>();
  if (askedStepIds.size > 0) {
    const stepRows = deps.db
      .select({ stepId: coordinatorInput.stepId, content: coordinatorInput.content })
      .from(coordinatorInput)
      .where(inArray(coordinatorInput.stepId, [...askedStepIds]))
      .all();
    for (const row of stepRows) stepPromptById.set(row.stepId, row.content);
  }

  const executionByTodoId = (todoId: string): TodoExecution | undefined => {
    const cached = todosById.get(todoId) ?? precomputed?.recordsById.get(todoId);
    if (cached !== undefined) return cached.execution;
    if (precomputed !== undefined) return undefined;
    const row = getTodoRow(deps, todoId);
    if (row === undefined || row.teamId !== teamId) return undefined;
    return toTodoRecords(deps, [row], now)[0]?.execution;
  };

  const questions: TasksQuery['entries'] = parsedRows.map(({ message, thread, content }) => {
    const questionText = content.questions[0]?.question ?? '';
    let linkedTodoExec: TodoExecution | undefined;
    for (const ref of content.askedFor ?? []) {
      const linkedId = todoIdFromCoordinatorPrompt(stepPromptById.get(ref) ?? null);
      if (linkedId === null) continue;
      linkedTodoExec = executionByTodoId(linkedId);
      if (linkedTodoExec !== undefined) break;
    }
    const execution =
      linkedTodoExec ??
      quotedTodoExecution(todos, message.projectId ?? thread.projectId, questionText) ??
      coordinatorThreadExecution(
        deps,
        teamId,
        thread,
        message.projectId,
        precomputed?.routingSnapshot,
      );
    return {
      kind: 'question' as const,
      requestId: content.requestId,
      threadId: message.threadId,
      projectId: message.projectId,
      title: content.questions[0]?.header ?? '',
      section: 'needs_input' as const,
      createdAt: message.createdAt,
      content,
      ...(execution !== undefined ? { execution } : {}),
    };
  });
  const withQuestions = todos.map((entry) => {
    const question = taskQuestions.get(entry.id);
    return question === undefined ? entry : { ...entry, question };
  });
  const orderedUpNext = sortTodosForQueue(
    withQuestions.filter((entry) => entry.section === 'up_next'),
  );
  const orderedOther = sortTodosByRecencyDesc(
    withQuestions.filter((entry) => entry.section !== 'up_next'),
  );
  const orderedTodos = [
    ...orderedOther.filter((entry) => entry.section === 'needs_input'),
    ...orderedOther.filter((entry) => entry.section === 'failed'),
    ...orderedUpNext,
    ...orderedOther.filter((entry) => entry.section === 'working'),
    ...orderedOther.filter((entry) => entry.section === 'resolved'),
    ...orderedOther.filter((entry) => entry.section === 'stopped'),
    ...orderedOther.filter((entry) => entry.section === null),
  ];
  return { entries: [...questions, ...orderedTodos] };
}
