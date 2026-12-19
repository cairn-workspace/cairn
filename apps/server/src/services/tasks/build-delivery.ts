import { eq } from 'drizzle-orm';
import { type build, session, todo } from '../../db/schema.js';
import { HttpError } from '../../lib/errors.js';
import type { BuildDeps } from './build-core.js';
import { setTodoPhase } from './todos.js';

type BuildRow = typeof build.$inferSelect;

export function restoreFailedReview(deps: BuildDeps, row: BuildRow): void {
  const todoRow = deps.db.select().from(todo).where(eq(todo.id, row.todoId)).get();
  if (todoRow?.phase !== 'failed') return;
  assertDeliveredBuild(deps, row);
  setTodoPhase(deps, todoRow.id, 'done');
}

export function buildRunsSession(deps: BuildDeps, buildId: string): boolean {
  return (
    deps.db.select({ id: session.id }).from(session).where(eq(session.id, buildId)).get() !==
    undefined
  );
}

export function assertDeliveredBuild(deps: BuildDeps, row: BuildRow): void {
  const oar = deps.db.select().from(session).where(eq(session.id, row.id)).get();
  const legDone = oar?.status === 'completed';
  const artifactIn = row.prUrl !== null || row.prNumber !== null;
  if (!legDone || !artifactIn) {
    const reason = !legDone ? 'build-not-delivered' : 'missing-delivery-artifact';
    const detail = !legDone ? 'build session did not finish' : 'missing delivery branch or PR';
    throw new HttpError(
      409,
      `merge is only available for a delivered build (${detail}); rerun the task`,
      reason,
    );
  }
}
