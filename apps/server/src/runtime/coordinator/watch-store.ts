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

type SelectDb = Pick<Db, 'select'>;
type SelectUpdateDb = Pick<Db, 'select' | 'update'>;

export function activeWatchTodoIds(db: SelectDb, todoIds: readonly string[]): Set<string> {
  const uniqueIds = [...new Set(todoIds.filter((id) => id !== ''))];
  if (uniqueIds.length === 0) return new Set();
  const rows = db
    .select({
      id: todo.id,
      phase: todo.phase,
      archivedAt: todo.archivedAt,
      supersededBy: todo.supersededBy,
      projectId: todo.projectId,
      projectRowId: project.id,
      projectArchivedAt: project.archivedAt,
    })
    .from(todo)
    .leftJoin(project, eq(project.id, todo.projectId))
    .where(inArray(todo.id, uniqueIds))
    .all();
  const active = new Set<string>();
  for (const row of rows) {
    if (row.archivedAt !== null || row.phase === 'closed' || row.supersededBy !== null) continue;
    if (row.projectId !== null && (row.projectRowId === null || row.projectArchivedAt !== null)) {
      continue;
    }
    active.add(row.id);
  }
  return active;
}

function persistentWatchTodoPhases(db: SelectDb, todoIds: readonly string[]): Map<string, Phase> {
  const uniqueIds = [...new Set(todoIds.filter((id) => id !== ''))];
  if (uniqueIds.length === 0) return new Map();
  const rows = db
    .select({
      id: todo.id,
      phase: todo.phase,
      archivedAt: todo.archivedAt,
      supersededBy: todo.supersededBy,
      projectId: todo.projectId,
      projectRowId: project.id,
      projectArchivedAt: project.archivedAt,
    })
    .from(todo)
    .leftJoin(project, eq(project.id, todo.projectId))
    .where(inArray(todo.id, uniqueIds))
    .all();
  const phases = new Map<string, Phase>();
  for (const row of rows) {
    if (
      row.archivedAt !== null ||
      row.phase === 'closed' ||
      row.phase === 'stopped' ||
      row.supersededBy !== null
    ) {
      continue;
    }
    if (row.projectId !== null && (row.projectRowId === null || row.projectArchivedAt !== null)) {
      continue;
    }
    phases.set(row.id, row.phase);
  }
  return phases;
}

export function filterActiveWatches(db: SelectDb, watches: readonly ChiefWatch[]): ChiefWatch[] {
  if (watches.length === 0) return [];
  const active = persistentWatchTodoPhases(
    db,
    watches.map((w) => w.todoId),
  );
  return watches.filter((w) => active.has(w.todoId));
}

export function refreshActiveWatches(db: SelectDb, watches: readonly ChiefWatch[]): ChiefWatch[] {
  if (watches.length === 0) return [];
  const phases = persistentWatchTodoPhases(
    db,
    watches.map((w) => w.todoId),
  );
  const refreshed: ChiefWatch[] = [];
  for (const watch of watches) {
    const phase = phases.get(watch.todoId);
    if (phase === undefined) continue;
    refreshed.push(phase === watch.phase ? watch : { ...watch, phase });
  }
  return refreshed;
}

export function firstActiveWatchThreadIdForTodo(
  db: SelectDb,
  teamId: string,
  todoId: string,
): string | null {
  for (const chiefRow of db
    .select({ watches: chief.watches })
    .from(chief)
    .where(eq(chief.teamId, teamId))
    .all()) {
    for (const watch of chiefRow.watches) {
      if (watch.todoId !== todoId) continue;
      const threadRow = db
        .select({ id: chiefThread.id, archivedAt: chiefThread.archivedAt })
        .from(chiefThread)
        .where(eq(chiefThread.id, watch.threadId))
        .get();
      if (threadRow !== undefined && threadRow.archivedAt === null) {
        return threadRow.id;
      }
    }
  }
  return null;
}

export function removeChiefWatchesForTodos(
  db: SelectUpdateDb,
  teamId: string,
  todoIds: readonly string[],
): number {
  const drop = new Set(todoIds.filter((id) => id !== ''));
  if (drop.size === 0) return 0;
  let removed = 0;
  for (const chiefRow of db.select().from(chief).where(eq(chief.teamId, teamId)).all()) {
    const next = chiefRow.watches.filter((w) => !drop.has(w.todoId));
    if (next.length !== chiefRow.watches.length) {
      removed += chiefRow.watches.length - next.length;
      db.update(chief).set({ watches: next }).where(eq(chief.id, chiefRow.id)).run();
    }
  }
  return removed;
}

export function removeChiefWatchesForProject(
  db: SelectUpdateDb,
  teamId: string,
  projectId: string,
): number {
  const projectTodoIds = new Set(
    db
      .select({ id: todo.id })
      .from(todo)
      .where(and(eq(todo.teamId, teamId), eq(todo.projectId, projectId)))
      .all()
      .map((row) => row.id),
  );
  let removed = 0;
  for (const chiefRow of db.select().from(chief).where(eq(chief.teamId, teamId)).all()) {
    const next = chiefRow.watches.filter(
      (w) => w.projectId !== projectId && !projectTodoIds.has(w.todoId),
    );
    if (next.length !== chiefRow.watches.length) {
      removed += chiefRow.watches.length - next.length;
      db.update(chief).set({ watches: next }).where(eq(chief.id, chiefRow.id)).run();
    }
  }
  return removed;
}

export function pruneStaleChiefWatches(db: SelectUpdateDb, teamId?: string): number {
  const rows =
    teamId === undefined
      ? db.select().from(chief).all()
      : db.select().from(chief).where(eq(chief.teamId, teamId)).all();
  let removed = 0;
  for (const chiefRow of rows) {
    if (chiefRow.watches.length === 0) continue;
    const next = filterActiveWatches(db, chiefRow.watches);
    if (next.length !== chiefRow.watches.length) {
      removed += chiefRow.watches.length - next.length;
      db.update(chief).set({ watches: next }).where(eq(chief.id, chiefRow.id)).run();
    }
  }
  return removed;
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
      supersededBy: todo.supersededBy,
    })
    .from(todo)
    .where(and(eq(todo.latestBuildId, input.sessionId), eq(todo.teamId, input.teamId)))
    .get();
  if (
    linkedTodoRow === undefined ||
    linkedTodoRow.archivedAt !== null ||
    linkedTodoRow.phase === 'closed' ||
    linkedTodoRow.phase === 'stopped' ||
    linkedTodoRow.supersededBy !== null
  ) {
    return;
  }
  const projectRow =
    linkedTodoRow.projectId !== null
      ? deps.db
          .select({ name: project.name, archivedAt: project.archivedAt })
          .from(project)
          .where(eq(project.id, linkedTodoRow.projectId))
          .get()
      : undefined;
  if (
    linkedTodoRow.projectId !== null &&
    (projectRow === undefined || projectRow.archivedAt !== null)
  ) {
    return;
  }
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
  const projectName = projectRow?.name ?? '';
  appendChiefWatch(deps, chiefRow, {
    todo: {
      id: linkedTodoRow.id,
      projectId: linkedTodoRow.projectId,
      seqNum: linkedTodoRow.seqNum,
      title: linkedTodoRow.title,
      phase: linkedTodoRow.phase as Phase,
    },
    projectName,
    threadId: watchThreadId,
  });
}
