import type { StepJournalRow } from '@cairn/shared';
import { and, eq } from 'drizzle-orm';
import { todo } from '../../db/schema.js';
import { HttpError, NotFoundError } from '../../lib/errors.js';
import { nowMs } from '../../lib/ids.js';
import {
  BuildContinuationPhaseError,
  type BuildDeps,
  type BuildSteerOptions,
  type MergeRequestOutcome,
} from './build-core.js';
import { type BuildSteerResult, sendBuildSteer } from './build-steer.js';

export { hasActiveStep } from './build-step-state.js';
export {
  endDeadBuildTurn,
  prepareStopForDone,
  type StopAndMarkDoneResult,
  stopActiveStepsAfterExit,
  stopActiveStepsForArchive,
} from './build-stop.js';
export {
  BuildContinuationPhaseError,
  type BuildDeps,
  type BuildSteerOptions,
  type BuildSteerResult,
  type MergeRequestOutcome,
  sendBuildSteer,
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
  return 0;
}

export function listSteps(_deps: BuildDeps, _buildId: string): StepJournalRow[] {
  return [];
}

export { NotFoundError };
