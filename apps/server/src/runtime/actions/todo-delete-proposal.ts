import { isTaskAppLive, NON_ENDED_OAR_SESSION_STATUSES } from '@cairn/shared';
import { and, eq, inArray } from 'drizzle-orm';
import { project, session, todo, todoRun } from '../../db/schema.js';
import { HttpError } from '../../lib/errors.js';
import { cancelPendingOarSessionFollowups } from '../../services/oar/oar-worker-dispatch.js';
import type { LiveProjectTaskApp, ProjectTx } from '../../state/projects/projects.js';
import { deleteTodo, type TodoDeps } from '../tasks/todos.js';
import { journal, type ProposalRow } from './proposal-store.js';

export function runTodoDeleteProposal(
  deps: TodoDeps,
  tx: ProjectTx,
  row: ProposalRow,
  bound: { todoIds: string[]; versions: Record<string, number> },
  now: number,
): readonly LiveProjectTaskApp[] {
  const present = tx
    .select({
      id: todo.id,
      v: todo.v,
      latestBuildId: todo.latestBuildId,
      app: todo.app,
      archivedAt: project.archivedAt,
    })
    .from(todo)
    .leftJoin(project, eq(project.id, todo.projectId))
    .where(and(inArray(todo.id, bound.todoIds), eq(todo.teamId, row.teamId)))
    .all();
  for (const current of present) {
    if (bound.versions[current.id] !== current.v) {
      throw new HttpError(409, `todo ${current.id} changed after the approval was asked`);
    }
    if (current.archivedAt != null) {
      throw new HttpError(409, `todo ${current.id} is in an archived project`);
    }
  }
  const presentIds = present.map((current) => current.id);
  const runIds =
    presentIds.length > 0
      ? tx
          .select({ runId: todoRun.runId })
          .from(todoRun)
          .where(inArray(todoRun.todoId, presentIds))
          .all()
          .map((r) => r.runId)
      : [];
  const sessionIds = [
    ...new Set([
      ...present.map((current) => current.latestBuildId).filter((id): id is string => id !== null),
      ...runIds,
    ]),
  ];
  if (sessionIds.length > 0) {
    const running = tx
      .select({ id: session.id })
      .from(session)
      .where(
        and(
          inArray(session.id, sessionIds),
          inArray(session.status, NON_ENDED_OAR_SESSION_STATUSES),
        ),
      )
      .all();
    if (running.length > 0) {
      throw new HttpError(409, 'todo has an active OAR worker session');
    }
    cancelPendingOarSessionFollowups(deps.db, sessionIds);
  }
  const liveTaskApps: LiveProjectTaskApp[] = [];
  for (const current of present) {
    if (current.app !== null && isTaskAppLive(current.app.status)) {
      liveTaskApps.push({ todoId: current.id, machineId: current.app.machineId });
    }
    deleteTodo(deps, current.id);
  }
  journal(tx, row, 'run', now);
  return liveTaskApps;
}
