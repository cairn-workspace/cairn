import { IN_PROGRESS_PHASES } from '@cairn/shared';
import { and, eq, inArray, isNull, sql } from 'drizzle-orm';
import type { Db } from '../../db/client.js';
import { oarSessionFollowup, session, todo } from '../../db/schema.js';
import { nowMs } from '../../lib/ids.js';
import {
  type OarWorkerTodoSyncDeps,
  syncOarWorkerTodoStatus,
} from '../oar/oar-worker-todo-sync.js';

export const STRANDED_WAKE_WINDOW_MS = 60 * 60_000;

const repairedRunsByDb = new WeakMap<Db, Set<string>>();

function repairedRunsOf(db: Db): Set<string> {
  let runs = repairedRunsByDb.get(db);
  if (runs === undefined) {
    runs = new Set();
    repairedRunsByDb.set(db, runs);
  }
  return runs;
}

const ENDED_STATUSES = ['completed', 'failed', 'disposed', 'interrupted'] as const;

export async function repairStrandedWorkerTodos(
  deps: OarWorkerTodoSyncDeps,
  now: number = nowMs(),
): Promise<number> {
  const stranded = deps.db
    .select({
      id: session.id,
      teamId: session.teamId,
      status: session.status,
      runEpoch: session.runEpoch,
      parentChiefThreadId: session.parentChiefThreadId,
      endedAt: session.updatedAt,
    })
    .from(todo)
    .innerJoin(session, eq(session.id, todo.latestBuildId))
    .where(
      and(
        isNull(todo.archivedAt),
        inArray(todo.phase, [...IN_PROGRESS_PHASES]),
        eq(session.kind, 'worker'),
        inArray(session.status, [...ENDED_STATUSES]),
        sql`NOT EXISTS (SELECT 1 FROM ${oarSessionFollowup} WHERE ${oarSessionFollowup.sessionId} = ${session.id} AND ${oarSessionFollowup.state} IN ('queued_offline', 'relayed', 'resuming'))`,
      ),
    )
    .all();
  let repaired = 0;
  for (const row of stranded) {
    const runKey = `${row.id}:${row.runEpoch}`;
    const repairedRuns = repairedRunsOf(deps.db);
    if (repairedRuns.has(runKey)) continue;
    repairedRuns.add(runKey);
    const { endedAt, status, ...sessionRow } = row;
    await syncOarWorkerTodoStatus(
      { ...deps, quietWakes: now - endedAt >= STRANDED_WAKE_WINDOW_MS },
      { ...sessionRow, kind: 'worker' },
      status as (typeof ENDED_STATUSES)[number],
      { fromStatus: 'active' },
    );
    repaired += 1;
  }
  return repaired;
}
