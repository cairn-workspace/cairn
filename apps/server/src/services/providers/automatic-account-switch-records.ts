import {
  type AccountSwitchReason,
  type AccountSwitchRecord,
  type AccountSwitchState,
  type AccountVendor,
  accountSuspensionOf,
  accountSwitchRecordSchema,
  accountVendorOfHarnessRuntime,
  type MachineCapabilities,
  parseStoredCapabilities,
} from '@cairn/shared';
import { and, eq } from 'drizzle-orm';
import type { AppContext } from '../../context.js';
import { machine, session } from '../../db/schema.js';
import { nowMs } from '../../lib/ids.js';
import type { OarStreamStore } from '../oar/oar-stream-store.js';
import { retireRunnerAccountOnQuota, suspendRunnerAccount } from './account-switch-effects.js';
import { quotaResetsAtOf } from './quota-classifier.js';
import { applyOarQuotaWait, type QuotaWaitDeps } from './quota-wait.js';

type SessionRow = typeof session.$inferSelect;

export async function appendAccountSwitchStreamRecord(
  store: OarStreamStore,
  sessionId: string,
  settledEpoch: number,
  record: AccountSwitchRecord,
): Promise<void> {
  const clean = accountSwitchRecordSchema.parse(record);
  const epochRecords = store.readAll(sessionId).filter((r) => r.runEpoch === settledEpoch);
  const lastSeq = epochRecords.reduce((max, r) => (r.oarSeq > max ? r.oarSeq : max), -1);
  await store.appendServerOwned({
    sessionId,
    runEpoch: settledEpoch,
    records: [
      {
        oarSeq: lastSeq + 1,
        at: nowMs(),
        kind: 'lifecycle',
        payload: clean,
      },
    ],
  });
}

export function publishTeamAccountSwitchEvent(
  ctx: AppContext,
  input: {
    teamId: string;
    machineId: string;
    vendor: AccountVendor;
    fromAccountId: string;
    toAccountId?: string;
    state: AccountSwitchState;
    automatic: boolean;
    sessionIds: readonly string[];
    reason?: AccountSwitchReason;
  },
): void {
  ctx.hub.publish(input.teamId, () => ({
    type: 'account_switch',
    machineId: input.machineId,
    vendor: input.vendor,
    fromAccountId: input.fromAccountId,
    ...(input.toAccountId !== undefined ? { toAccountId: input.toAccountId } : {}),
    state: input.state,
    automatic: input.automatic,
    ...(input.sessionIds.length > 0 ? { sessionIds: [...input.sessionIds] } : {}),
    ...(input.reason !== undefined ? { reason: input.reason } : {}),
  }));
}

export function resolveSessionFromAccountId(
  store: OarStreamStore,
  sessionId: string,
  caps: MachineCapabilities | null | undefined,
  vendor: AccountVendor,
): string {
  const fromMeta = store.readSessionMetadata(sessionId)?.accountId?.trim();
  if (fromMeta) return fromMeta;
  const fromActive = caps?.accounts?.[vendor]?.activeAccountId?.trim();
  if (fromActive) return fromActive;
  return caps?.accounts?.[vendor]?.accounts[0]?.id ?? '';
}

export function quotaHoldResetAt(payload: Record<string, unknown>, now: number): number | null {
  const parsed = quotaResetsAtOf(payload, now);
  if (parsed !== null && parsed > now) return parsed;
  if (
    typeof payload.retryAfterMs === 'number' &&
    Number.isFinite(payload.retryAfterMs) &&
    payload.retryAfterMs > 0
  ) {
    return now + Math.trunc(payload.retryAfterMs);
  }
  return null;
}

/**
 * A confirmed quota failure that states its reset time holds that account, for the failing
 * model's quota window, until the reset, so dispatch and the Coordinator's model choice skip it
 * even when the vendor reports no usage windows.
 */
export function holdAccountUntilQuotaReset(
  ctx: AppContext,
  input: { row: SessionRow; store: OarStreamStore; payload: Record<string, unknown> },
): void {
  const { row, store, payload } = input;
  if (row.kind !== 'worker' || row.machineId === null) return;
  const vendor = accountVendorOfHarnessRuntime(row.runtime);
  if (vendor === null) return;
  const now = nowMs();
  const resetsAt = quotaHoldResetAt(payload, now);
  const machineRow = ctx.db
    .select()
    .from(machine)
    .where(and(eq(machine.id, row.machineId), eq(machine.teamId, row.teamId)))
    .get();
  if (machineRow === undefined) return;
  const caps = parseStoredCapabilities(machineRow.capabilities);
  const fromAccountId = resolveSessionFromAccountId(store, row.id, caps, vendor);
  if (fromAccountId === '') return;
  retireRunnerAccountOnQuota(ctx, {
    machineRow,
    caps,
    vendor,
    fromAccountId,
    nextAccount: null,
    model: store.readSessionMetadata(row.id)?.model,
    resetsAt,
    now,
  });
}

export function suspendAccountOnProviderVerdict(
  ctx: AppContext,
  input: { row: SessionRow; store: OarStreamStore; payload: Record<string, unknown> },
): boolean {
  const { row, store, payload } = input;
  if (row.kind !== 'worker' || row.machineId === null) return false;
  const vendor = accountVendorOfHarnessRuntime(row.runtime);
  if (vendor === null) return false;
  const suspension = accountSuspensionOf(vendor, JSON.stringify(payload));
  if (suspension === null) return false;
  const machineRow = ctx.db
    .select()
    .from(machine)
    .where(and(eq(machine.id, row.machineId), eq(machine.teamId, row.teamId)))
    .get();
  if (machineRow === undefined) return false;
  const caps = parseStoredCapabilities(machineRow.capabilities);
  const accountId = resolveSessionFromAccountId(store, row.id, caps, vendor);
  if (accountId === '') return false;
  suspendRunnerAccount(ctx, { machineRow, caps, vendor, accountId, suspension });
  return true;
}

export function parkSessionAsQuotaRateLimited(input: {
  ctx: AppContext;
  quotaDeps: QuotaWaitDeps;
  row: SessionRow;
  resetsAt: number | null;
  errorPayload: Record<string, unknown>;
  recordFailure: (row: SessionRow, payload: Record<string, unknown>) => void;
}): SessionRow {
  const { ctx, quotaDeps, row, resetsAt, errorPayload, recordFailure } = input;
  const applied = applyOarQuotaWait(quotaDeps, {
    sessionId: row.id,
    teamId: row.teamId,
    ...(resetsAt !== null ? { resetsAt } : {}),
    block: {
      kind: 'quota',
      providerId:
        typeof errorPayload.providerId === 'string' ? errorPayload.providerId : row.runtime,
      ...(typeof errorPayload.label === 'string' ? { label: errorPayload.label } : {}),
      reason: String(errorPayload.reason ?? errorPayload.failure ?? 'rate limited').slice(0, 500),
      ...(typeof errorPayload.retryAfterMs === 'number'
        ? { retryAfterMs: errorPayload.retryAfterMs }
        : {}),
    },
  });
  if (applied !== null) {
    recordFailure(row, errorPayload);
  }
  const refreshed = ctx.db.select().from(session).where(eq(session.id, row.id)).get();
  if (refreshed !== undefined && refreshed.status === 'rate_limited') {
    return refreshed;
  }
  const now = nowMs();
  ctx.db
    .update(session)
    .set({ status: 'rate_limited', closedAt: null, updatedAt: now })
    .where(eq(session.id, row.id))
    .run();
  return (
    ctx.db.select().from(session).where(eq(session.id, row.id)).get() ?? {
      ...row,
      status: 'rate_limited',
      closedAt: null,
    }
  );
}
