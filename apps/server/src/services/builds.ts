import type { StepJournalRow } from '@cairn/shared';
import { and, eq } from 'drizzle-orm';
import { todo } from '../db/schema.js';
import { HttpError, NotFoundError } from '../lib/errors.js';
import { nowMs } from '../lib/ids.js';
import {
  BuildContinuationPhaseError,
  type BuildDeps,
  type BuildSteerOptions,
  clearStop,
  type MergeRequestOutcome,
  publishBuild,
  toBuildRecord,
} from './build-core.js';
import { mergedPrElsewhere } from './build-pr-probe.js';
import { type BuildSteerResult, sendBuildSteer } from './build-steer.js';
import { applyStoppedStep, stopUnclaimedGateSteps } from './build-stop.js';

export { assertDeliveredBuild, buildRunsSession, restoreFailedReview } from './build-delivery.js';
export {
  githubPrOf,
  INFO_CARD_MERGE_REFUSAL,
  STEP_KIND_TEXT,
} from './build-lookups.js';
export { finishTodoDone, hasFailureRow, roundStart } from './build-rows.js';
export { applyBuildStepAction } from './build-step-action.js';
export { type CompleteStepOutcome, completeStep } from './build-step-complete.js';
export {
  assertParkedBuildIdle,
  hasActiveStep,
  mergingBuildsOf,
} from './build-step-state.js';
export {
  cancelBuild,
  endDeadBuildTurn,
  prepareStopForDone,
  requestBackgroundTaskStop,
  requestStop,
  type StopAndMarkDoneResult,
  stopActiveStepsAfterExit,
  stopActiveStepsForArchive,
} from './build-stop.js';
export {
  applyStoppedStep,
  BuildContinuationPhaseError,
  type BuildDeps,
  type BuildSteerOptions,
  type BuildSteerResult,
  clearStop,
  type MergeRequestOutcome,
  mergedPrElsewhere,
  publishBuild,
  sendBuildSteer,
  stopUnclaimedGateSteps,
  toBuildRecord,
};

export async function messageTodo(
  deps: BuildDeps,
  teamId: string,
  todoId: string,
  content: string,
  clientMessageId?: string,
) {
  const row = deps.db
    .select()
    .from(todo)
    .where(and(eq(todo.id, todoId), eq(todo.teamId, teamId)))
    .get();
  if (!row) throw new HttpError(404, `todo ${todoId}`);
  if (row.latestBuildId === null) {
    return {
      todoId,
      conversationId: null,
      posted: false,
      error: 'This todo has no build. Start a build before messaging its worker.',
    };
  }
  const result = await sendBuildSteer(
    deps,
    row.latestBuildId,
    { content, ...(clientMessageId !== undefined ? { clientMessageId } : {}) },
    { origin: 'user' },
  );
  return {
    todoId,
    conversationId: result.conversationId,
    posted: true,
    delivered: result.delivered,
  };
}

export function sweepZombieQueuedTodos(_deps: BuildDeps, _now: number = nowMs()): number {
  // Zombie detection depended on step rows to prove a queued build had no live
  // step. Without the step table that proof is unavailable, so do not release
  // anything: an absent step row is not evidence that execution stopped.
  return 0;
}

export function listSteps(_deps: BuildDeps, _buildId: string): StepJournalRow[] {
  // Step journal rows were read from the dropped step table.
  return [];
}

export {
  applyStepFailure,
  failStepWithEvents,
  noteDeliveredPlanResidual,
  settleParkedStep,
} from './build-step-failure.js';
export { NotFoundError };
