import type { Phase, StepKind } from '@cairn/shared';
import { eq } from 'drizzle-orm';
import type { Db } from '../../db/client.js';
import { build, type todo } from '../../db/schema.js';
import { settleAutonomousMerge } from '../integrations/autonomous-merge.js';
import type { BuildDeps } from './build-core.js';
import { canStopTransitionPhase } from './phase.js';
import { setTodoPhase, settleSplitOnDone } from './todos.js';

export function hasLeftExecution(phase: Phase): boolean {
  return phase === 'closed' || phase === 'done' || phase === 'todo' || phase === 'stopped';
}

export function settleAfterStopPhase(deps: BuildDeps, buildId: string, land?: () => void): void {
  deps.db.transaction(() => {
    deps.db.update(build).set({ afterStopPhase: null }).where(eq(build.id, buildId)).run();
    land?.();
  });
}

export function landReservedPhase(
  deps: BuildDeps,
  todoRow: typeof todo.$inferSelect,
  desired: Phase,
): void {
  if (todoRow.phase === desired) {
    if (desired === 'done') settleSplitOnDone(deps, todoRow.id);
    return;
  }
  if (!canStopTransitionPhase(todoRow.phase, desired)) return;
  setTodoPhase(deps, todoRow.id, desired, {}, { cause: 'stop' });
}

export function releaseUnissuedMergeAdmission(
  db: Db,
  row: {
    buildId: string;
    kind: StepKind;
    prompt: string | null;
    status: string;
    claimedAt: number | null;
  },
): void {
  if (row.kind !== 'merge') return;
  if (
    (row.prompt?.includes('"local-merge"') || row.prompt?.includes('"local-folder-action"')) &&
    (row.status === 'claimed' || row.claimedAt !== null)
  )
    return;
  settleAutonomousMerge(db, row.buildId, 'refused');
}
