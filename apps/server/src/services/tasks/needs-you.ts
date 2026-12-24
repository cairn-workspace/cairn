import type { NeedsYouQuery } from '@cairn/shared';
import { and, eq, isNull } from 'drizzle-orm';
import { build, session, todo } from '../../db/schema.js';
import { HttpError, NotFoundError } from '../../lib/errors.js';
import { newRecordId, nowMs } from '../../lib/ids.js';
import { pendingWorkerQuestions } from '../oar/worker-question-store.js';
import { outsideArchivedProject } from '../projects/project-visibility.js';
import { OWNED_CANDIDATE, ownershipOf } from '../system/owner-state.js';
import type { BuildDeps } from './build-core.js';
import { applyBuildStepAction } from './build-step-action.js';
import { PhaseTransitionError } from './phase.js';
import { automaticRetryDueAt, automaticRetryOwed, failureNeedsHuman } from './retry-policy.js';
import { getTodo } from './todo-read.js';

export { failureNeedsHuman };

export const NEEDS_YOU_STALE_MS = 7 * 24 * 60 * 60 * 1000;

export function listNeedsYou(
  deps: Pick<BuildDeps, 'db'>,
  teamId: string,
  now = nowMs(),
): NeedsYouQuery {
  const entries = deps.db
    .select()
    .from(todo)
    .where(
      and(
        eq(todo.teamId, teamId),
        OWNED_CANDIDATE,
        outsideArchivedProject(deps.db, todo.projectId),
      ),
    )
    .all()
    .flatMap((row) => {
      const ownership = ownershipOf(deps.db, row);
      if (ownership?.owner !== 'owner') return [];
      if (row.latestBuildId !== null) {
        const workerSession = deps.db
          .select({ parentChiefThreadId: session.parentChiefThreadId })
          .from(session)
          .where(eq(session.id, row.latestBuildId))
          .get();
        if (workerSession?.parentChiefThreadId != null) return [];
      }
      return [{ todoId: row.id, reason: ownership.reason, phaseAt: row.phaseAt }];
    });
  entries.sort((a, b) => b.phaseAt - a.phaseAt || (a.todoId < b.todoId ? -1 : 1));
  const current: NeedsYouQuery['current'] = [];
  const stale: NeedsYouQuery['stale'] = [];
  for (const entry of entries) {
    const record = getTodo(deps, entry.todoId);
    if (record === null) continue;
    const item = { todo: record, reason: entry.reason };
    if (now - entry.phaseAt > NEEDS_YOU_STALE_MS) stale.push(item);
    else current.push(item);
  }
  return { current, stale };
}

export async function sweepFailedRetries(deps: BuildDeps): Promise<void> {
  const rows = deps.db
    .select()
    .from(todo)
    .where(
      and(
        eq(todo.phase, 'failed'),
        isNull(todo.archivedAt),
        outsideArchivedProject(deps.db, todo.projectId),
      ),
    )
    .all();
  for (const row of rows) {
    if (
      row.latestBuildId === null ||
      row.supersededBy !== null ||
      row.sourceKind === 'research-intake' ||
      row.sourceKind === 'research-citation-check'
    )
      continue;
    if (pendingWorkerQuestions(deps.db, row.latestBuildId).length > 0) continue;
    const buildRow = deps.db.select().from(build).where(eq(build.id, row.latestBuildId)).get();
    if (buildRow === undefined || !automaticRetryOwed(deps.db, buildRow)) continue;
    if (nowMs() < automaticRetryDueAt(row.phaseAt, buildRow)) continue;
    try {
      await applyBuildStepAction(
        deps,
        buildRow.id,
        { action: 'restart', feedback: '', clientMessageId: newRecordId() },
        'cairn',
        'retry',
      );
    } catch (err) {
      if (
        err instanceof HttpError ||
        err instanceof PhaseTransitionError ||
        err instanceof NotFoundError
      ) {
        continue;
      }
      throw err;
    }
  }
}
