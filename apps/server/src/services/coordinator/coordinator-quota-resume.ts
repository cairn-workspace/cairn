import { classifyRetryFailureWithCode, stepFailureCodeSchema } from '@cairn/shared';
import { and, eq, gte, isNull, like } from 'drizzle-orm';
import { chiefMessage, chiefThread } from '../../db/schema.js';
import { rerunProviderFailedChiefTurn } from '../providers/model-pick.js';
import { QUOTA_PROBE_BASE_MS } from '../providers/quota-wait.js';
import type { ChiefDeps } from './coordinator-store.js';
import { latestThreadTurnError } from './helpers.js';
import { TURN_ERROR_ID_PREFIX } from './retry.js';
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
    if (failure === null || failure.createdAt + QUOTA_PROBE_BASE_MS > now) continue;
    const { quota, resetAt } = quotaFailureResetAt(failure.error);
    if (!quota || (resetAt !== null && resetAt > now)) continue;
    if (chiefOutageBeforeTurn(deps.db, thread.chiefId, thread.id) !== null) continue;
    rerunProviderFailedChiefTurn(deps, thread.teamId, thread.id);
  }
}
