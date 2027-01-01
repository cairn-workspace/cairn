import { OAR_TASK_ENDED_REASON } from '@cairn/shared';
import { and, eq, inArray, isNotNull, isNull } from 'drizzle-orm';
import { cancelQuotaWaitControlsForTodo } from '../../accounts/providers/quota-classifier.js';
import type { Db } from '../../db/client.js';
import type { CommitEffects } from '../../db/commit-effects.js';
import { todo, todoRun } from '../../db/schema.js';
import { nowMs } from '../../lib/ids.js';
import {
  ARCHIVED_SCHEDULE_PAUSE_REASON,
  pauseTodoSchedule,
} from '../../state/schedules/schedules.js';
import { type ConversationStreamHub, TeamStreamHub } from '../../system/events.js';
import {
  closeMergeCardsForSession,
  closeTaskCardsForSession,
} from '../coordinator/coordinator-question-store.js';
import { dropHeldUpdatesForTodos } from '../coordinator/holding-updates.js';
import { removeChiefWatchesForTodos } from '../coordinator/watch-store.js';
import { cancelPendingOarSessionFollowups } from '../oar/oar-worker-dispatch.js';

export interface TodoArchiveCleanupDeps extends CommitEffects {
  db: Db;
  hub?: TeamStreamHub;
  convHub?: ConversationStreamHub;
}

export function todoSessionIds(db: Db, todoId: string, latestBuildId: string | null): string[] {
  const runIds = db
    .select({ id: todoRun.runId })
    .from(todoRun)
    .where(eq(todoRun.todoId, todoId))
    .all()
    .map((run) => run.id);
  return latestBuildId !== null ? [...new Set([...runIds, latestBuildId])] : [...new Set(runIds)];
}

export function closeSessionCardsForCleanup(
  deps: Pick<TodoArchiveCleanupDeps, 'db' | 'convHub'>,
  sessionIds: readonly string[],
  reason: string = OAR_TASK_ENDED_REASON,
): number {
  let closed = 0;
  for (const sessionId of new Set(sessionIds)) {
    closed += closeTaskCardsForSession(deps, sessionId, reason, {
      includeParked: true,
      cancelKind: 'task_ended',
    });
    closed += closeMergeCardsForSession(deps, sessionId, reason, 'task_ended');
  }
  return closed;
}

export function cancelPendingOarFollowupsForTodo(
  db: Db,
  todoId: string,
  latestBuildId: string | null,
): number {
  return cancelPendingOarSessionFollowups(db, todoSessionIds(db, todoId, latestBuildId));
}

export function applyTodoArchiveCleanupInTx(
  deps: TodoArchiveCleanupDeps,
  row: { id: string; teamId: string; latestBuildId: string | null },
  at: number,
): void {
  pauseTodoSchedule(
    {
      db: deps.db,
      hub: deps.hub ?? new TeamStreamHub(),
      ...(deps.commitEffects !== undefined ? { commitEffects: deps.commitEffects } : {}),
    },
    row.id,
    ARCHIVED_SCHEDULE_PAUSE_REASON,
  );
  cancelQuotaWaitControlsForTodo(deps.db, row.id, [row.latestBuildId], at);
  const sessionIds = todoSessionIds(deps.db, row.id, row.latestBuildId);
  cancelPendingOarSessionFollowups(deps.db, sessionIds);
  closeSessionCardsForCleanup(deps, sessionIds);
  removeChiefWatchesForTodos(deps.db, row.teamId, [row.id]);
}

export function reconcileSupersededFailedTodosOnStartup(db: Db, at: number = nowMs()): number {
  const staleRows = db
    .select({
      id: todo.id,
      teamId: todo.teamId,
      latestBuildId: todo.latestBuildId,
      v: todo.v,
    })
    .from(todo)
    .where(
      and(
        isNotNull(todo.supersededBy),
        isNull(todo.archivedAt),
        inArray(todo.phase, ['failed', 'stopped']),
      ),
    )
    .all();
  if (staleRows.length === 0) return 0;

  const archivedIds: string[] = [];
  db.transaction(
    () => {
      for (const row of staleRows) {
        const res = db
          .update(todo)
          .set({ archivedAt: at, v: row.v + 1 })
          .where(and(eq(todo.id, row.id), isNull(todo.archivedAt), isNotNull(todo.supersededBy)))
          .run();
        if (res.changes === 0) continue;
        applyTodoArchiveCleanupInTx({ db }, row, at);
        archivedIds.push(row.id);
      }
    },
    { behavior: 'immediate' },
  );

  if (archivedIds.length > 0) dropHeldUpdatesForTodos(db, archivedIds);
  return archivedIds.length;
}
