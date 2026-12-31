import {
  type ChiefTurnErrorContent,
  classifyRetryFailureWithCode,
  type RuntimeBlock,
  sameRuntimeBlock,
  stepFailureCodeSchema,
} from '@cairn/shared';
import { and, eq, gte, isNull, like } from 'drizzle-orm';
import { rerunProviderFailedChiefTurn } from '../../accounts/providers/model-pick.js';
import { QUOTA_PROBE_BASE_MS } from '../../accounts/providers/quota-wait.js';
import { chiefMessage, chiefThread } from '../../db/schema.js';
import type { ChiefDeps } from './coordinator-store.js';
import { latestThreadTurnError } from './helpers.js';
import { retryFailedChiefTurns, TURN_ERROR_ID_PREFIX } from './retry.js';
import { chiefOutageBeforeTurn } from './status.js';

const RETRY_WINDOW_MS = 7 * 24 * 60 * 60_000;

function quotaFailureResetAt(error: { message: string; failureCode?: unknown }): {
  quota: boolean;
  resetAt: number | null;
} {
  const code = stepFailureCodeSchema.safeParse(error.failureCode);
  const classified = classifyRetryFailureWithCode(error.message, code.success ? code.data : null);
  return {
    quota: classified.reasonCode === 'quota' || classified.reasonCode === 'spend_limit',
    resetAt: classified.resetAt,
  };
}

function blockCleared(deps: ChiefDeps, chiefId: string, threadId: string, block: RuntimeBlock) {
  const outage = chiefOutageBeforeTurn(deps.db, chiefId, threadId);
  if (outage === null) return true;
  return outage.reason === 'runtime-block' && !sameRuntimeBlock(outage.block, block);
}

function parkOnBlock(
  deps: ChiefDeps,
  stepId: string,
  error: ChiefTurnErrorContent,
  block: RuntimeBlock,
): void {
  deps.db
    .update(chiefMessage)
    .set({ content: JSON.stringify({ ...error, failureCode: block.reason, block }) })
    .where(eq(chiefMessage.id, `${TURN_ERROR_ID_PREFIX}${stepId}`))
    .run();
}

export function sweepCoordinatorQuotaRetries(deps: ChiefDeps, now: number): void {
  const failedThreads = deps.db
    .selectDistinct({ threadId: chiefMessage.threadId })
    .from(chiefMessage)
    .where(
      and(
        like(chiefMessage.id, `${TURN_ERROR_ID_PREFIX}%`),
        gte(chiefMessage.createdAt, now - RETRY_WINDOW_MS),
      ),
    )
    .all();
  for (const { threadId } of failedThreads) {
    const thread = deps.db
      .select()
      .from(chiefThread)
      .where(and(eq(chiefThread.id, threadId), isNull(chiefThread.archivedAt)))
      .get();
    if (thread === undefined || thread.activeRun !== null) continue;
    const failure = latestThreadTurnError(deps.db, thread.id);
    if (failure === null) continue;
    if (failure.error.block !== undefined) {
      if (blockCleared(deps, thread.chiefId, thread.id, failure.error.block)) {
        retryFailedChiefTurns(deps, thread.teamId, thread.id);
      }
      continue;
    }
    const outage = chiefOutageBeforeTurn(deps.db, thread.chiefId, thread.id);
    if (outage?.reason === 'runtime-block') {
      parkOnBlock(deps, failure.stepId, failure.error, outage.block);
      continue;
    }
    if (failure.createdAt + QUOTA_PROBE_BASE_MS > now) continue;
    const { quota, resetAt } = quotaFailureResetAt(failure.error);
    if (!quota || (resetAt !== null && resetAt > now)) continue;
    if (outage !== null) continue;
    rerunProviderFailedChiefTurn(deps, thread.teamId, thread.id);
  }
}
