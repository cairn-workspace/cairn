import {
  type BuildRecord,
  CHIEF_NOTICE_KIND,
  RETRY_PARKED_MARK,
  type RetryFailureClass,
  type RetryReasonCode,
  runtimeUpdateRequired,
} from '@cairn/shared';
import { eq } from 'drizzle-orm';
import type { Db } from '../../db/client.js';
import { build, chiefMessage, message, todo } from '../../db/schema.js';
import { HttpError } from '../../lib/errors.js';
import { nowMs } from '../../lib/ids.js';
import { coordinatorThreadRow, ensureChief } from '../coordinator/coordinator-store.js';
import { taskDefaultModel } from '../oar/oar-worker-dispatch.js';
import { reconcileOwners } from '../system/owner.js';
import type { BuildDeps } from './build-core.js';
import {
  assertPermanentRefusalCleared,
  ERROR_SCAN_LIMIT,
  resolvedClassFor,
  retryIsParked,
  runtimeUpdateReason,
  sanitizeDetail,
  workflowPushRefused,
} from './retry-policy.js';

export {
  AUTOMATIC_RETRY_BASE_MS,
  AUTOMATIC_RETRY_CAP_MS,
  assertPermanentRefusalCleared,
  automaticRestartBlocked,
  automaticRetryDueAt,
  automaticRetryOwed,
  failureNeedsHuman,
  RETRY_PARKED_MARK,
  type RetryBuildSlice,
  retryIsParked,
} from './retry-policy.js';

export function assertAutomaticRetryAllowed(deps: BuildDeps, todoId: string): void {
  const row = deps.db.select().from(todo).where(eq(todo.id, todoId)).get();
  if (!row?.latestBuildId) return;
  if (row.phase === 'failed') parkFailedBuild(deps, row.latestBuildId);
  const latest = deps.db.select().from(build).where(eq(build.id, row.latestBuildId)).get();
  assertPermanentRefusalCleared(latest?.errorMessage ?? null);
  if (
    latest &&
    (latest.retryParkReason != null || retryIsParked(latest.errorMessage ?? '', latest.failureCode))
  ) {
    const update = runtimeUpdateRequired(latest.errorMessage ?? '');
    throw new HttpError(
      409,
      update !== null
        ? runtimeUpdateReason(update)
        : latest.errorMessage?.startsWith(RETRY_PARKED_MARK)
          ? latest.errorMessage
          : `${RETRY_PARKED_MARK}: ${latest.errorMessage}`,
    );
  }
}

function rejectedModelOf(db: Db, owner: typeof todo.$inferSelect, error: string): string {
  const slice = error.length <= ERROR_SCAN_LIMIT ? error : error.slice(0, ERROR_SCAN_LIMIT);
  const namedModel = /\bmodel\s+[^a-z0-9\r\n]{0,8}([a-z0-9][a-z0-9./:_-]{0,80})/i.exec(slice)?.[1];
  const candidate =
    (namedModel && !['not', 'unavailable', 'unsupported', 'is'].includes(namedModel.toLowerCase())
      ? namedModel
      : null) ??
    /(?:model_not_found|unsupported[ _-]model)\s*:\s*([\w./:-]{1,80})/i.exec(slice)?.[1] ??
    (owner.routeOverride?.model ?? taskDefaultModel(db, owner.teamId))?.modelId ??
    'unknown';
  return sanitizeDetail(candidate) ?? 'unknown';
}

function formatChiefParkNotice(input: {
  reasonCode: RetryReasonCode;
  runtimeUpdate: ReturnType<typeof runtimeUpdateRequired>;
  rejectedModel: string | null;
}): string {
  const { reasonCode, runtimeUpdate, rejectedModel } = input;
  if (runtimeUpdate !== null) return runtimeUpdateReason(runtimeUpdate);
  if (reasonCode === 'model_unavailable') {
    return `${RETRY_PARKED_MARK}: model unavailable (${sanitizeDetail(rejectedModel) ?? 'unknown'}). Update Settings → Model before retrying.`;
  }
  if (reasonCode === 'setup_hook') {
    return `${RETRY_PARKED_MARK}: setup hook failed. Fix the workspace setup hook or environment, then retry. Open the task to see the error.`;
  }
  if (reasonCode === 'missing_tool') {
    return `${RETRY_PARKED_MARK}: required tool not found. Install the missing tool on the Runner, then retry. Open the task to see the error.`;
  }
  if (reasonCode === 'auth') {
    return `${RETRY_PARKED_MARK}: authentication failed. Check credentials or reconnect the provider, then retry. Open the task to see the error.`;
  }
  if (reasonCode === 'spend_limit') {
    return `${RETRY_PARKED_MARK}: provider spend limit reached. Raise the budget or switch providers, then retry. Open the task to see the error.`;
  }
  if (reasonCode === 'config') {
    return `${RETRY_PARKED_MARK}: configuration or request error. Fix the task or provider configuration, then retry. Open the task to see the error.`;
  }
  if (reasonCode === 'disk') {
    return `${RETRY_PARKED_MARK}: runner disk full. Free disk space on the Runner, then retry. Open the task to see the error.`;
  }
  if (reasonCode === 'gate_rejection') {
    return `${RETRY_PARKED_MARK}: stopped at a verification gate. Review the feedback before retrying. Open the task to see the error.`;
  }
  if (reasonCode === 'branch_divergence') {
    return `${RETRY_PARKED_MARK}: remote branch diverged. Reconcile the branch before retrying. Open the task to see the error.`;
  }
  return `${RETRY_PARKED_MARK}: automatic retries stopped. Open the task to see the error.`;
}

function formatParkedMessage(input: {
  error: string;
  reasonCode: RetryReasonCode;
  runtimeUpdate: ReturnType<typeof runtimeUpdateRequired>;
  rejectedModel: string | null;
}): string {
  const { error, reasonCode, runtimeUpdate, rejectedModel } = input;
  if (error.startsWith(RETRY_PARKED_MARK)) return error;
  if (runtimeUpdate !== null) return `${runtimeUpdateReason(runtimeUpdate)}\n${error}`;
  if (reasonCode === 'model_unavailable') {
    return `${RETRY_PARKED_MARK}: model unavailable (${rejectedModel ?? 'unknown'}). Update Settings → Model before retrying.`;
  }
  if (reasonCode === 'setup_hook') {
    return `${RETRY_PARKED_MARK}: setup hook failed. Fix the workspace setup hook or environment, then retry. Last error: ${error}`;
  }
  if (reasonCode === 'missing_tool') {
    return `${RETRY_PARKED_MARK}: required tool not found. Install the missing tool on the Runner, then retry. Last error: ${error}`;
  }
  if (reasonCode === 'auth') {
    return `${RETRY_PARKED_MARK}: authentication failed. Check credentials or reconnect the provider, then retry. Last error: ${error}`;
  }
  if (reasonCode === 'spend_limit') {
    return `${RETRY_PARKED_MARK}: provider spend limit reached. Raise the budget or switch providers, then retry. Last error: ${error}`;
  }
  if (reasonCode === 'config') {
    return `${RETRY_PARKED_MARK}: configuration or request error. Fix the task or provider configuration, then retry. Last error: ${error}`;
  }
  if (reasonCode === 'disk') {
    return `${RETRY_PARKED_MARK}: runner disk full. Free disk space on the Runner, then retry. Last error: ${error}`;
  }
  if (reasonCode === 'gate_rejection') {
    return error;
  }
  return `${RETRY_PARKED_MARK}: automatic retries stopped. Last error: ${error}`;
}

export function parkFailedBuild(deps: BuildDeps, buildId: string, now = nowMs()): boolean {
  const row = deps.db.select().from(build).where(eq(build.id, buildId)).get();
  if (!row || workflowPushRefused(row.errorMessage ?? '')) return false;
  const owner = deps.db.select().from(todo).where(eq(todo.id, row.todoId)).get();
  if (!owner || owner.latestBuildId !== buildId || owner.archivedAt !== null) return false;
  const error = row.errorMessage ?? '';
  if (!retryIsParked(error, row.failureCode)) return false;
  const { classified } = resolvedClassFor(row, now);

  const reasonCode: RetryReasonCode = classified.reasonCode;
  const parkedClass: RetryFailureClass = 'permanent';
  const modelUnavailable = reasonCode === 'model_unavailable';
  const rejectedModel = modelUnavailable ? rejectedModelOf(deps.db, owner, error) : null;
  const runtimeUpdate = runtimeUpdateRequired(error);
  const reason = formatParkedMessage({
    error,
    reasonCode,
    runtimeUpdate,
    rejectedModel,
  });
  const noticeReason = formatChiefParkNotice({
    reasonCode,
    runtimeUpdate,
    rejectedModel,
  });
  const baseId = `retry-parked-${buildId}`;
  const priorBase =
    row.retryParkReason === null
      ? deps.db.select({ id: message.id }).from(message).where(eq(message.id, baseId)).get()
      : undefined;
  const id = priorBase === undefined ? baseId : `${baseId}-${owner.phaseAt}`;
  const taskNotice = {
    id,
    role: 'system' as const,
    content: modelUnavailable ? error : reason,
    createdAt: now,
  };
  const parked = deps.db.transaction(() => {
    deps.db
      .update(build)
      .set({
        errorMessage: reason,
        retryClass: parkedClass,
        retryNextAt: null,
        retryParkReason: reasonCode,
      })
      .where(eq(build.id, buildId))
      .run();
    const inserted = deps.db
      .insert(message)
      .values({ ...taskNotice, conversationId: buildId })
      .onConflictDoNothing()
      .run();
    if (inserted.changes === 0) return null;
    const thread = coordinatorThreadRow(deps, ensureChief(deps, owner.teamId));
    const notice = {
      id: `${id}-${thread.id}`,
      role: 'system' as const,
      content: JSON.stringify({
        kind: CHIEF_NOTICE_KIND,
        message: `${owner.title}: ${noticeReason}`,
        provenance: `retry-parking:${owner.id}`,
        ...(runtimeUpdate !== null
          ? { runtimeUpdate: { task: owner.title, ...runtimeUpdate } }
          : {}),
      }),
      projectId: owner.projectId,
      createdAt: now,
    };
    deps.db
      .insert(chiefMessage)
      .values({ ...notice, threadId: thread.id })
      .onConflictDoNothing()
      .run();
    return { threadId: thread.id, notice };
  });
  if (parked !== null) {
    deps.convHub?.publishMessage(buildId, taskNotice);
    const buildRecord: BuildRecord = {
      id: row.id,
      todoId: row.todoId,
      withPlan: row.withPlan,
      prevPhase: row.prevPhase ?? null,
      triggerSource: row.triggerSource,
      planDocId: row.planDocId,
      errorMessage: reason,
      prUrl: row.prUrl,
      prNumber: row.prNumber,
      diffHash: row.diffHash,
      reportAttachmentId: row.reportAttachmentId,
      stop: row.stop,
      createdAt: row.createdAt,
    };
    deps.hub.publishBuildDoc(owner.teamId, buildRecord);
    deps.convHub?.publishMessage(parked.threadId, parked.notice);
  }
  reconcileOwners(deps, [owner.id]);
  return true;
}
