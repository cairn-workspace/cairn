import { eq } from 'drizzle-orm';
import type { Db } from '../../db/client.js';
import { build, buildFeedback, session, todo } from '../../db/schema.js';
import { newRecordId, nowMs } from '../../lib/ids.js';

export function recordBuildFeedback(
  db: Db,
  buildId: string,
  kind: 'revision' | 'restart',
  side: 'plan' | 'build',
  feedback: string,
  actor: string,
): void {
  // In the OAR cutover the worker session id is the task conversation id kept
  // in `todo.latestBuildId`. Feedback keeps that durable session/turn reference
  // instead of the retired step-row id.
  const linked = db
    .select({ oarSessionId: todo.latestBuildId })
    .from(build)
    .innerJoin(todo, eq(todo.id, build.todoId))
    .where(eq(build.id, buildId))
    .get();
  const direct = db.select({ id: session.id }).from(session).where(eq(session.id, buildId)).get();
  const stepId = direct?.id ?? linked?.oarSessionId ?? null;
  db.insert(buildFeedback)
    .values({
      id: newRecordId(),
      buildId,
      kind,
      side,
      feedback,
      actor,
      stepId,
      createdAt: nowMs(),
    })
    .run();
}
