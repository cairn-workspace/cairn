import type { ChiefWatch, Phase } from '@cairn/shared';
import { CHIEF_WATCH_REASON_DISPATCH } from '@cairn/shared';
import { and, eq } from 'drizzle-orm';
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
    })
    .from(todo)
    .where(and(eq(todo.latestBuildId, input.sessionId), eq(todo.teamId, input.teamId)))
    .get();
  if (linkedTodoRow === undefined || linkedTodoRow.projectId === null) return;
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
  const projectName =
    (linkedTodoRow.projectId !== null
      ? deps.db
          .select({ name: project.name })
          .from(project)
          .where(eq(project.id, linkedTodoRow.projectId))
          .get()?.name
      : undefined) ?? 'Research';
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
