import type { StepPromptOrigin, StepRecord } from '@cairn/shared';
import { HttpError } from '../lib/errors.js';
import type { BuildDeps } from './build-core.js';

export function enqueueStep(
  _deps: BuildDeps,
  _buildId: string,
  _kind: StepRecord['kind'],
  _teamId: string,
  _prompt?: string,
  _freshSession?: boolean,
  _byPerson?: boolean,
  _promptOrigin?: StepPromptOrigin,
  _afterCommit?: (() => void)[],
  _stepId?: string,
): StepRecord {
  throw new HttpError(
    410,
    'the legacy step queue was retired with the step table; start this task through the OAR runtime',
    'step-surface-retired',
  );
}
