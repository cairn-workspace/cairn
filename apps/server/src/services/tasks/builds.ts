import { NotFoundError } from '../../lib/errors.js';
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

export function sweepZombieQueuedTodos(_deps: BuildDeps, _now: number = nowMs()): number {
  return 0;
}

export { NotFoundError };
