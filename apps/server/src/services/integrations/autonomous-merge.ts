import { and, eq, isNull } from 'drizzle-orm';
import type { Db } from '../../db/client.js';
import { autonomousMergeAdmission, build, message, project, todo } from '../../db/schema.js';
import { nowMs } from '../../lib/ids.js';

const KIND = 'autonomous-merge-admission';

export function settleAutonomousMerge(
  db: Db,
  buildId: string,
  outcome: 'merged' | 'refused',
  landedAt = nowMs(),
): void {
  db.transaction((tx) => {
    const admission = tx
      .select()
      .from(autonomousMergeAdmission)
      .where(eq(autonomousMergeAdmission.buildId, buildId))
      .get();
    if (admission?.state === 'merged') return;
    if (!admission && outcome === 'refused') return;
    const id = `autonomous-merge-${buildId}`;
    if (outcome === 'refused') {
      tx.delete(autonomousMergeAdmission)
        .where(eq(autonomousMergeAdmission.buildId, buildId))
        .run();
      tx.delete(message)
        .where(and(eq(message.id, id), eq(message.role, 'system')))
        .run();
      return;
    }
    const context = tx
      .select({ todo, project })
      .from(build)
      .innerJoin(todo, eq(build.todoId, todo.id))
      .innerJoin(project, eq(todo.projectId, project.id))
      .where(and(eq(build.id, buildId), isNull(todo.archivedAt), isNull(project.archivedAt)))
      .get();
    if (!admission && !context) return;
    const teamId = admission?.teamId ?? context?.todo.teamId;
    if (!teamId) return;
    tx.insert(autonomousMergeAdmission)
      .values({
        buildId,
        teamId,
        state: 'merged',
        createdAt: admission?.createdAt ?? landedAt,
        landedAt,
      })
      .onConflictDoUpdate({
        target: autonomousMergeAdmission.buildId,
        set: { state: 'merged', landedAt },
      })
      .run();
    const content = JSON.stringify({ kind: KIND, teamId, state: 'merged', landedAt });
    tx.insert(message)
      .values({ id, conversationId: buildId, role: 'system', content, createdAt: landedAt })
      .onConflictDoUpdate({ target: message.id, set: { content } })
      .run();
  });
}
