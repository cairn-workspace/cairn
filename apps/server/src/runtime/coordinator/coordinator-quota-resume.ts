import {
  type ChiefTurnErrorContent,
  classifyRetryFailureWithCode,
  type RuntimeBlock,
  sameRuntimeBlock,
  stepFailureCodeSchema,
} from '@cairn/shared';
import { and, eq, gte, isNull, like, max, notLike } from 'drizzle-orm';
import { rerunProviderFailedChiefTurn } from '../../accounts/providers/model-pick.js';
import { QUOTA_PROBE_BASE_MS, QUOTA_PROBE_MAX_MS } from '../../accounts/providers/quota-wait.js';
import { coordinatorProfile } from '../../accounts/providers/routing-rules.js';
import { chiefMessage, chiefThread } from '../../db/schema.js';
import { readQuotaWhileWaiting } from '../../machines/machine-account-quota-ensure-fresh.js';
import { harnessRuntimeForTeamProvider } from '../tasks/dispatch-eligibility.js';
import { selectCoordinatorAccount } from './coordinator-account.js';
import type { ChiefDeps, ThreadRow } from './coordinator-store.js';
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

/** When the quota of the account the next turn would use was last read; null for one that has no reading. */
function quotaReadAt(deps: ChiefDeps, thread: ThreadRow, now: number): number | null {
  const profile = coordinatorProfile(deps.db, thread.teamId, thread.projectId, thread.id);
  if (profile?.provider == null) return null;
  const picked = selectCoordinatorAccount(
    { db: deps.db, homeDir: undefined },
    {
      teamId: thread.teamId,
      runtime: harnessRuntimeForTeamProvider(deps.db, thread.teamId, profile.provider),
      model: profile.modelId ?? undefined,
      now,
    },
  );
  return picked.kind === 'selected' ? (picked.account.usage?.updatedAt ?? null) : null;
}

/** With no reading and no announced time, each try waits as long as the chat has been still. */
function blindRetryAt(deps: ChiefDeps, threadId: string, failedAt: number): number {
  const lastWords = deps.db
    .select({ at: max(chiefMessage.createdAt) })
    .from(chiefMessage)
    .where(
      and(
        eq(chiefMessage.threadId, threadId),
        notLike(chiefMessage.id, `${TURN_ERROR_ID_PREFIX}%`),
      ),
    )
    .get()?.at;
  const still = failedAt - (lastWords ?? failedAt);
  return failedAt + Math.min(Math.max(still, QUOTA_PROBE_BASE_MS), QUOTA_PROBE_MAX_MS);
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
    if (!quota) continue;
    const readAt = quotaReadAt(deps, thread, now);
    const announcedLater = resetAt !== null && resetAt > now;
    if (outage !== null || (announcedLater && (readAt ?? 0) <= failure.createdAt)) {
      if (deps.machineHub !== undefined) {
        readQuotaWhileWaiting({ db: deps.db, machineHub: deps.machineHub }, thread.teamId, now);
      }
      continue;
    }
    if (
      resetAt === null &&
      readAt === null &&
      blindRetryAt(deps, thread.id, failure.createdAt) > now
    )
      continue;
    rerunProviderFailedChiefTurn(deps, thread.teamId, thread.id);
  }
}
