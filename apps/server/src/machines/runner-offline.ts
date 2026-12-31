import { WAITING_HOLD_OAR_STATUSES } from '@cairn/shared';
import { eq } from 'drizzle-orm';
import { machine, session, todo } from '../db/schema.js';
import { nowMs } from '../lib/ids.js';
import { writeSessionStatus } from '../runtime/oar/session-writers.js';
import type { TodoDeps } from '../runtime/tasks/todo-read.js';
import { getTodo } from '../runtime/tasks/todo-read.js';
import type { ChiefDeps } from '../services/coordinator/service.js';

export const RUNNER_OFFLINE_NOTICE_MS = 2 * 60_000;

export function publishLinkedTodo(deps: TodoDeps, sessionId: string): void {
  const linked = deps.db
    .select({ id: todo.id })
    .from(todo)
    .where(eq(todo.latestBuildId, sessionId))
    .get();
  const record = linked === undefined ? null : getTodo(deps, linked.id);
  if (record !== null) deps.hub.publishTodoDoc(record.teamId, record);
}

function reconcileOarOfflineSessions(deps: ChiefDeps, now: number): void {
  const rows = deps.db
    .select({ sessionRow: session, machineRow: machine })
    .from(session)
    .innerJoin(machine, eq(session.machineId, machine.id))
    .where(eq(session.kind, 'worker'))
    .all();
  for (const { sessionRow, machineRow } of rows) {
    if (sessionRow.status === 'warm_idle' && !machineRow.online) {
      writeSessionStatus(deps.db, {
        sessionId: sessionRow.id,
        status: 'disposed',
        allowedFromStatuses: ['warm_idle'],
        closedAt: sessionRow.closedAt ?? now,
        updatedAt: now,
      });
      continue;
    }
    if (
      [
        'completed',
        'failed',
        'disposed',
        'warm_idle',
        'stopping',
        'needs_attention',
        'interrupted',
      ].includes(sessionRow.status)
    )
      continue;
    if ((WAITING_HOLD_OAR_STATUSES as readonly string[]).includes(sessionRow.status)) continue;
    if (!machineRow.online && sessionRow.status !== 'parked_offline') {
      const parked = writeSessionStatus(deps.db, {
        sessionId: sessionRow.id,
        status: 'parked_offline',
        allowedFromStatuses: [sessionRow.status],
        updatedAt: now,
      });
      if (parked === 1) publishLinkedTodo(deps, sessionRow.id);
    }
  }
}

export function sweepOfflineRunners(deps: ChiefDeps, now: number = nowMs()): void {
  reconcileOarOfflineSessions(deps, now);
}
