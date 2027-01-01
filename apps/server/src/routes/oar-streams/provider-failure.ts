import { normalizeQuotaSignal } from '@cairn/oar-runtime';
import {
  accountVendorOfHarnessRuntime,
  parseStoredCapabilities,
  quotaGroupOfModel,
  type StreamRecord,
  storesQuotaHoldsForVendor,
} from '@cairn/shared';
import { and, eq } from 'drizzle-orm';
import { noteModelFailure } from '../../accounts/providers/model-liveness.js';
import type { ProviderFailureEvidence } from '../../accounts/providers/provider-state-machine.js';
import { isQuotaOrRateLimitError, quotaResetsAtOf } from '../../accounts/providers/quota-wait.js';
import { machine, type session } from '../../db/schema.js';
import { nowMs } from '../../lib/ids.js';
import {
  isModelConfirmationMismatchError,
  markAccountModelIneligible,
} from '../../machines/account-model-ineligibility.js';
import { resolveNextRunnerVendorAccount } from '../../machines/runner-account-eligibility.js';
import {
  createProviderFailureFoldState,
  foldProviderFailureRecord,
  resolveProviderFailurePayload,
} from '../../runtime/oar/oar-stream-provider-failure.js';
import { oarStreamStoreOf } from '../../runtime/oar/oar-worker-dispatch-context.js';
import type { AppContext } from '../../system/context.js';

export function providerFailureEvidenceOf(
  payload: Record<string, unknown>,
  now: number = nowMs(),
): Omit<ProviderFailureEvidence, 'provider' | 'credentialFingerprint'> {
  const credential = payload.credential;
  const status = typeof payload.status === 'number' ? payload.status : null;
  const reason =
    typeof payload.reason === 'string'
      ? payload.reason
      : typeof payload.message === 'string'
        ? payload.message
        : typeof payload.error === 'string'
          ? payload.error
          : null;
  const rawFailure =
    typeof payload.failure === 'string'
      ? payload.failure
      : typeof payload.code === 'string'
        ? payload.code
        : 'provider';
  const normalizedQuota = normalizeQuotaSignal({
    vendor: typeof payload.vendor === 'string' ? payload.vendor : undefined,
    model: typeof payload.model === 'string' ? payload.model : undefined,
    text: reason,
    code:
      typeof payload.code === 'string' || typeof payload.code === 'number'
        ? payload.code
        : undefined,
    status,
    resetsAt:
      typeof payload.resetsAt === 'string' || typeof payload.resetsAt === 'number'
        ? payload.resetsAt
        : undefined,
    retryAfterMs: typeof payload.retryAfterMs === 'number' ? payload.retryAfterMs : undefined,
    quotaGroup: typeof payload.quotaGroup === 'string' ? payload.quotaGroup : undefined,
    now,
  });
  const failure =
    rawFailure !== 'auth' &&
    rawFailure !== 'quota' &&
    rawFailure !== 'rate_limited' &&
    (isQuotaOrRateLimitError(payload) || normalizedQuota !== null)
      ? 'quota'
      : rawFailure;
  const explicitResetsAt =
    typeof payload.resetsAt === 'string' || typeof payload.resetsAt === 'number'
      ? payload.resetsAt
      : null;
  const parsedResetsAt =
    explicitResetsAt ??
    quotaResetsAtOf(payload, now) ??
    normalizedQuota?.resetsAtMs ??
    (typeof payload.retryAfterMs === 'number' &&
    Number.isFinite(payload.retryAfterMs) &&
    payload.retryAfterMs > 0
      ? now + Math.trunc(payload.retryAfterMs)
      : null);
  return {
    failure,
    credential: credential === 'missing' || credential === 'rejected' ? credential : null,
    status,
    reason,
    resetsAt: parsedResetsAt,
    rateLimitType: typeof payload.rateLimitType === 'string' ? payload.rateLimitType : null,
    appealUrl: typeof payload.appealUrl === 'string' ? payload.appealUrl : null,
    verificationUrl: typeof payload.verificationUrl === 'string' ? payload.verificationUrl : null,
  };
}

export function workerProviderFailureOf(
  records: readonly StreamRecord[],
): Omit<ProviderFailureEvidence, 'provider' | 'credentialFingerprint'> | null {
  const state = createProviderFailureFoldState();
  for (const record of records) {
    foldProviderFailureRecord(state, record);
  }
  const payload = resolveProviderFailurePayload(state);
  return payload !== null ? providerFailureEvidenceOf(payload) : null;
}

function workerProviderKey(ctx: AppContext, row: typeof session.$inferSelect): string {
  const model = oarStreamStoreOf(ctx).readSessionMetadata(row.id)?.model;
  return row.runtime === 'pi' && typeof model === 'string' && model.indexOf('/') > 0
    ? model.slice(0, model.indexOf('/'))
    : row.runtime;
}

export function recordWorkerFailure(
  ctx: AppContext,
  row: typeof session.$inferSelect,
  evidence: Omit<ProviderFailureEvidence, 'provider' | 'credentialFingerprint'>,
): void {
  try {
    const meta = oarStreamStoreOf(ctx).readSessionMetadata(row.id);
    const provider = workerProviderKey(ctx, row);
    noteModelFailure({ teamId: row.teamId, provider, modelId: meta?.model }, evidence);
    const vendor = accountVendorOfHarnessRuntime(row.runtime);
    const quotaGroup = vendor !== null ? quotaGroupOfModel(vendor, meta?.model) : null;
    const accountId = meta?.accountId?.trim() || undefined;
    if (
      isModelConfirmationMismatchError(evidence) &&
      row.machineId !== null &&
      vendor !== null &&
      accountId !== undefined
    ) {
      const now = nowMs();
      markAccountModelIneligible({
        machineId: row.machineId,
        vendor,
        accountId,
        model: meta?.model,
        now,
      });
      const machineRow = ctx.db
        .select({ capabilities: machine.capabilities })
        .from(machine)
        .where(and(eq(machine.id, row.machineId), eq(machine.teamId, row.teamId)))
        .get();
      const vendorAccounts = parseStoredCapabilities(machineRow?.capabilities)?.accounts?.[vendor];
      const fallback = resolveNextRunnerVendorAccount(
        vendorAccounts,
        accountId,
        now,
        { vendor, model: meta?.model },
        { machineId: row.machineId, role: 'worker' },
      );
      if (fallback !== null) return;
    }
    if (
      vendor !== null &&
      !storesQuotaHoldsForVendor(vendor) &&
      (evidence.failure === 'rate_limit' || evidence.failure === 'quota')
    ) {
      return;
    }
    const enriched = {
      ...evidence,
      ...(row.machineId !== null ? { machineId: row.machineId } : {}),
      ...(accountId !== undefined ? { accountId } : {}),
      ...(quotaGroup !== null ? { quotaGroup } : {}),
    };
    ctx.providerCredentialStateMachine.recordFailure({
      provider,
      credentialFingerprint: `${row.teamId}:${provider}`,
      ...enriched,
    });
    if (row.machineId !== null) {
      ctx.providerCredentialStateMachine.recordFailure({
        provider,
        credentialFingerprint: `${row.teamId}:${provider}:${row.machineId}`,
        ...enriched,
      });
    }
  } catch (error) {
    ctx.logger?.warn(
      {
        component: 'oar-credential',
        event: 'worker_provider_state_failed',
        err: error,
        sessionId: row.id,
      },
      'OAR worker provider state update failed',
    );
  }
}

export function recordWorkerProviderFailure(
  ctx: AppContext,
  row: typeof session.$inferSelect,
): void {
  let evidence: ReturnType<typeof workerProviderFailureOf>;
  try {
    const payload = oarStreamStoreOf(ctx).readProviderFailurePayload(row.id);
    evidence = payload !== null ? providerFailureEvidenceOf(payload) : null;
  } catch (error) {
    ctx.logger?.warn(
      {
        component: 'oar-credential',
        event: 'worker_provider_state_failed',
        err: error,
        sessionId: row.id,
      },
      'OAR worker provider state update failed',
    );
    return;
  }
  if (row.status === 'rate_limited') {
    const base = evidence ?? providerFailureEvidenceOf({});
    recordWorkerFailure(ctx, row, base.failure === 'auth' ? base : { ...base, failure: 'quota' });
    return;
  }
  if (evidence !== null) recordWorkerFailure(ctx, row, evidence);
}
