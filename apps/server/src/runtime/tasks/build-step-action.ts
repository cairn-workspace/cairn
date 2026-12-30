import type { ModelRef, StepActionOrigin } from '@cairn/shared';
import { eq } from 'drizzle-orm';
import { build } from '../../db/schema.js';
import { HttpError, NotFoundError } from '../../lib/errors.js';
import { assertSplitProposalExecutable } from '../../services/coordinator/split-proposal.js';
import { assertTodoWritable } from '../../state/projects/project-writable.js';
import { findClientMessage } from '../conversations/client-message.js';
import type { BuildDeps } from './build-core.js';
import { restartFailedBuild } from './build-restart.js';
import { assertParkedBuildIdle } from './build-step-state.js';
import { assertAutomaticRetryAllowed } from './retry-parking.js';
import { assertPermanentRefusalCleared } from './retry-policy.js';
import { getTodo } from './todos.js';

export async function applyBuildStepAction(
  deps: BuildDeps,
  buildId: string,
  body: { action: 'restart'; feedback: string; clientMessageId: string; model?: ModelRef },
  actor?: string,
  origin: StepActionOrigin = 'person',
  beforeCommit?: () => void,
  sseClientMessageId?: string,
): Promise<void> {
  if (
    body.action === 'restart' &&
    findClientMessage(deps.db, buildId, body.clientMessageId) !== undefined
  ) {
    return;
  }
  const row = deps.db.select().from(build).where(eq(build.id, buildId)).get();
  if (!row) throw new NotFoundError(`build ${buildId}`);
  assertSplitProposalExecutable(row.errorMessage);
  const todoRecord = getTodo(deps, row.todoId);
  if (!todoRecord) throw new NotFoundError(`todo ${row.todoId}`);
  assertTodoWritable(deps.db, todoRecord);
  const actorName = actor ?? deps.user.displayName;
  if (origin === 'retry') assertAutomaticRetryAllowed(deps, row.todoId);
  else {
    if (origin !== 'person') assertPermanentRefusalCleared(row.errorMessage);
    assertParkedBuildIdle(deps, row);
  }

  if (body.action === 'restart') {
    await restartFailedBuild(
      deps,
      row,
      todoRecord,
      body,
      actorName,
      origin,
      beforeCommit,
      sseClientMessageId,
    );
    return;
  }
  throw new HttpError(400, 'Unsupported build action');
}
