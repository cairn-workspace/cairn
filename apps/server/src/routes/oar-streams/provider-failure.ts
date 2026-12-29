import { normalizeQuotaSignal } from '@cairn/oar-runtime';
import {
  accountVendorOfHarnessRuntime,
  isRecord,
  parseStoredCapabilities,
  quotaGroupOfModel,
  type StreamRecord,
} from '@cairn/shared';
import { and, eq } from 'drizzle-orm';
import { machine, type session } from '../../db/schema.js';
import { nowMs } from '../../lib/ids.js';
import {
  isModelConfirmationMismatchError,
  markAccountModelIneligible,
} from '../../services/machines/account-model-ineligibility.js';
import { resolveNextRunnerVendorAccount } from '../../services/machines/runner-account-eligibility.js';
import { oarStreamStoreOf } from '../../services/oar/oar-worker-dispatch-context.js';
import { noteModelFailure } from '../../services/providers/model-liveness.js';
import type { ProviderFailureEvidence } from '../../services/providers/provider-state-machine.js';
import { isQuotaOrRateLimitError, quotaResetsAtOf } from '../../services/providers/quota-wait.js';
import type { AppContext } from '../../system/context.js';

const TEARDOWN_ERROR_EVENTS = new Set(['exited', 'cleanup']);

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

function isSubagentRecord(payload: Record<string, unknown>): boolean {
  return Array.isArray(payload.agentPath) && payload.agentPath.length > 0;
}

function isStructuredProviderRecord(record: StreamRecord): boolean {
  if (!isRecord(record.payload) || isSubagentRecord(record.payload)) return false;
  const payload = record.payload;
  const event = typeof payload.event === 'string' ? payload.event : undefined;
  if (event !== undefined && TEARDOWN_ERROR_EVENTS.has(event)) return false;
  if (record.kind === 'lifecycle') return event === 'turn_ended';
  if (record.kind !== 'error') return false;
  if (event === 'turn_ended' || event === 'control_rejected') return true;
  return typeof payload.failure === 'string' || typeof payload.code === 'string';
}

function isFallbackErrorRecord(record: StreamRecord): boolean {
  if (record.kind !== 'error' || !isRecord(record.payload)) return false;
  if (isSubagentRecord(record.payload)) return false;
  const event = record.payload.event;
  if (event === 'runner_refused') return false;
  return typeof event !== 'string' || !TEARDOWN_ERROR_EVENTS.has(event);
}

export function workerProviderFailureOf(
  records: readonly StreamRecord[],
): Omit<ProviderFailureEvidence, 'provider' | 'credentialFingerprint'> | null {
  let fallback: StreamRecord | undefined;
  for (let index = records.length - 1; index >= 0; index -= 1) {
    const record = records[index];
    if (record === undefined) continue;
    if (!isStructuredProviderRecord(record)) {
      if (fallback === undefined && isFallbackErrorRecord(record)) fallback = record;
      continue;
    }
    const payload = record.payload as Record<string, unknown>;
    const outcome = typeof payload.outcome === 'string' ? payload.outcome : payload.state;
    if (record.kind === 'lifecycle' && outcome !== 'failed') {
      return fallback !== undefined && isRecord(fallback.payload)
        ? providerFailureEvidenceOf(fallback.payload)
        : null;
    }
    return providerFailureEvidenceOf(payload);
  }
  return fallback !== undefined && isRecord(fallback.payload)
    ? providerFailureEvidenceOf(fallback.payload)
    : null;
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

export function latestErrorPayloadOf(records: readonly StreamRecord[]): Record<string, unknown> {
  for (let index = records.length - 1; index >= 0; index -= 1) {
    const record = records[index];
    if (record?.kind === 'error' && isRecord(record.payload)) {
      return record.payload;
    }
  }
  return {};
}

export function recordWorkerProviderFailure(
  ctx: AppContext,
  row: typeof session.$inferSelect,
): void {
  let evidence: ReturnType<typeof workerProviderFailureOf>;
  try {
    evidence = workerProviderFailureOf(oarStreamStoreOf(ctx).readAll(row.id));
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
