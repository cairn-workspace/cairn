import type { ChiefWatch, Phase } from '@cairn/shared';
import { CHIEF_WATCH_REASON_DISPATCH } from '@cairn/shared';
import { and, eq, inArray } from 'drizzle-orm';
import type { Db } from '../../db/client.js';
import { chief, chiefThread, project, session, todo } from '../../db/schema.js';
import { nowMs } from '../../lib/ids.js';

export type ChiefWatchTodoSummary = {
  id: string;
  projectId: string | null;
  seqNum: number;
  title: string;
  phase: Phase;
};

export function isTodoActiveForWatch(
  row: { archivedAt: number | null; phase: string; projectArchivedAt?: number | null } | undefined,
): boolean {
  return (
    row !== undefined &&
    row.archivedAt === null &&
    row.phase !== 'closed' &&
    (row.projectArchivedAt ?? null) === null
  );
}

export function filterActiveChiefWatches(
  db: Pick<Db, 'select'>,
  watches: readonly ChiefWatch[],
): ChiefWatch[] {
  if (watches.length === 0) return [];
  const todoIds = [...new Set(watches.map((w) => w.todoId))];
  const rows = db
    .select({
      id: todo.id,
      phase: todo.phase,
      archivedAt: todo.archivedAt,
      projectArchivedAt: project.archivedAt,
    })
    .from(todo)
    .leftJoin(project, eq(project.id, todo.projectId))
    .where(inArray(todo.id, todoIds))
    .all();
  const byId = new Map(rows.map((row) => [row.id, row]));
  return watches.filter((w) => isTodoActiveForWatch(byId.get(w.todoId)));
}

export function removeChiefWatchesForTodos(
  db: Pick<Db, 'select' | 'update'>,
  teamId: string,
  todoIds: readonly string[],
): void {
  if (todoIds.length === 0) return;
  const drop = new Set(todoIds);
  for (const chiefRow of db
    .select({ id: chief.id, watches: chief.watches })
    .from(chief)
    .where(eq(chief.teamId, teamId))
    .all()) {
    const next = chiefRow.watches.filter((w) => !drop.has(w.todoId));
    if (next.length !== chiefRow.watches.length) {
      db.update(chief).set({ watches: next }).where(eq(chief.id, chiefRow.id)).run();
    }
  }
}

export function pruneStaleChiefWatches(db: Pick<Db, 'select' | 'update'>, teamId?: string): number {
  const query = db.select({ id: chief.id, watches: chief.watches }).from(chief);
  const rows = (teamId !== undefined ? query.where(eq(chief.teamId, teamId)) : query).all();
  let pruned = 0;
  for (const chiefRow of rows) {
    if (chiefRow.watches.length === 0) continue;
    const next = filterActiveChiefWatches(db, chiefRow.watches);
    if (next.length !== chiefRow.watches.length) {
      db.update(chief).set({ watches: next }).where(eq(chief.id, chiefRow.id)).run();
      pruned += chiefRow.watches.length - next.length;
    }
  }
  return pruned;
}

export function appendChiefWatch(
  deps: { db: Db },
  chiefRow: { id: string; watches: ChiefWatch[] },
  input: { todo: ChiefWatchTodoSummary; projectName: string; threadId: string; reason?: string },
): void {
  if (chiefRow.watches.some((w) => w.todoId === input.todo.id)) return;
  const threadRow = deps.db
    .select({ title: chiefThread.title })
    .from(chiefThread)
    .where(eq(chiefThread.id, input.threadId))
    .get();
  const watch: ChiefWatch = {
    todoId: input.todo.id,
    projectId: input.todo.projectId,
    seqNum: input.todo.seqNum,
    title: input.todo.title,
    projectName: input.projectName,
    phase: input.todo.phase,
    reason: input.reason ?? CHIEF_WATCH_REASON_DISPATCH,
    createdAt: nowMs(),
    threadId: input.threadId,
    threadTitle: threadRow?.title ?? '',
  };
  deps.db
    .update(chief)
    .set({ watches: [...chiefRow.watches, watch] })
    .where(eq(chief.id, chiefRow.id))
    .run();
}

export function restoreChiefWatchForWorkerSession(
  deps: { db: Db },
  input: { teamId: string; sessionId: string; threadId?: string | null | undefined },
): void {
  const linkedTodoRow = deps.db
    .select({
      id: todo.id,
      projectId: todo.projectId,
      seqNum: todo.seqNum,
      title: todo.title,
      phase: todo.phase,
      archivedAt: todo.archivedAt,
    })
    .from(todo)
    .where(and(eq(todo.latestBuildId, input.sessionId), eq(todo.teamId, input.teamId)))
    .get();
  if (linkedTodoRow === undefined) return;
  const sessionRow = deps.db
    .select({ parentChiefThreadId: session.parentChiefThreadId })
    .from(session)
    .where(eq(session.id, input.sessionId))
    .get();
  const watchThreadId = input.threadId ?? sessionRow?.parentChiefThreadId ?? null;
  if (watchThreadId === null) return;
  const threadRow = deps.db
    .select({
      chiefId: chiefThread.chiefId,
      archivedAt: chiefThread.archivedAt,
      teamId: chiefThread.teamId,
    })
    .from(chiefThread)
    .where(eq(chiefThread.id, watchThreadId))
    .get();
  if (
    threadRow === undefined ||
    threadRow.archivedAt !== null ||
    threadRow.teamId !== input.teamId
  ) {
    return;
  }
  const chiefRow = deps.db.select().from(chief).where(eq(chief.id, threadRow.chiefId)).get();
  if (chiefRow === undefined) return;
  const projectRow =
    linkedTodoRow.projectId !== null
      ? deps.db
          .select({ name: project.name, archivedAt: project.archivedAt })
          .from(project)
          .where(eq(project.id, linkedTodoRow.projectId))
          .get()
      : undefined;
  if (
    !isTodoActiveForWatch({
      archivedAt: linkedTodoRow.archivedAt,
      phase: linkedTodoRow.phase,
      projectArchivedAt: projectRow?.archivedAt ?? null,
    })
  ) {
    return;
  }
  appendChiefWatch(deps, chiefRow, {
    todo: {
      id: linkedTodoRow.id,
      projectId: linkedTodoRow.projectId,
      seqNum: linkedTodoRow.seqNum,
      title: linkedTodoRow.title,
      phase: linkedTodoRow.phase as Phase,
    },
    projectName: projectRow?.name ?? '',
    threadId: watchThreadId,
  });
}
