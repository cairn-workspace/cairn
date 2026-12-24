import { and, eq } from 'drizzle-orm';
import type { Db } from '../../db/client.js';
import { build, gateState, message, todo } from '../../db/schema.js';
import { HttpError } from '../../lib/errors.js';
import { CORRECTION_GUARD_MISSING } from '../merge-gate/correction.js';

export function isCorrectionTask(db: Db, todoId: string): boolean {
  return (
    db.select({ required: todo.correctionRequired }).from(todo).where(eq(todo.id, todoId)).get()
      ?.required === true
  );
}

export function assertCorrectionDone(
  db: Db,
  row: Pick<typeof todo.$inferSelect, 'id' | 'latestBuildId'>,
): void {
  if (!isCorrectionTask(db, row.id)) return;
  const latest =
    row.latestBuildId === null
      ? undefined
      : db
          .select()
          .from(build)
          .where(and(eq(build.id, row.latestBuildId), eq(build.todoId, row.id)))
          .get();
  let approved = false;
  if (latest !== undefined) {
    // The delivered checkpoint used to come from the final done `step` row, which is gone. Only an
    // explicit gate head can anchor the correction proof now; without one the guard fails closed.
    const head =
      db
        .select({ sha: gateState.headSha })
        .from(gateState)
        .where(eq(gateState.buildId, latest.id))
        .get()?.sha ?? null;
    if (head !== null) {
      const proof = db
        .select()
        .from(message)
        .where(
          and(eq(message.id, `correction-guard:${latest.id}:${head}`), eq(message.role, 'system')),
        )
        .get();
      if (proof !== undefined) {
        const content = proof.content;
        approved =
          typeof content === 'object' &&
          content !== null &&
          'kind' in content &&
          content.kind === 'correction_guard' &&
          'passed' in content &&
          content.passed === true &&
          proof.createdAt >= latest.createdAt;
      }
    }
  }
  if (!approved) throw new HttpError(409, CORRECTION_GUARD_MISSING);
}
