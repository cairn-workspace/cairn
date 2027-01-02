import {
  ACCOUNT_CHANGE_REPLY_MIN_RUNNER_PROTOCOL,
  type AccountVendor,
  type MachineAccountEntry,
  type MachineCapabilities,
  parseStoredCapabilities,
  runnerProtocolOf,
} from '@cairn/shared';
import { eq } from 'drizzle-orm';
import { machine } from '../../db/schema.js';
import { nowMs } from '../../lib/ids.js';
import { requestRunnerAccountChange } from '../../machines/runner-account-changes.js';
import {
  type AccountQuotaScope,
  isRunnerVendorAccountSwitchDestination,
  resolveNextRunnerVendorAccount,
} from '../../machines/runner-account-eligibility.js';
import type { AppContext } from '../../system/context.js';

export const SWITCH_QUOTA_READING_STALE_MS = 60_000;
export const DEFAULT_SWITCH_QUOTA_REFRESH_TIMEOUT_MS = 8_000;

export function isAccountQuotaReadingStale(entry: MachineAccountEntry, now: number): boolean {
  const updatedAt = entry.usage?.updatedAt;
  if (typeof updatedAt !== 'number' || !Number.isFinite(updatedAt)) {
    return entry.usage !== undefined;
  }
  return now - updatedAt > SWITCH_QUOTA_READING_STALE_MS;
}

export function shouldRefreshSwitchCandidate(
  ctx: AppContext,
  input: {
    readonly machineId: string;
    readonly caps: MachineCapabilities | null | undefined;
    readonly candidate: MachineAccountEntry;
    readonly now: number;
  },
): boolean {
  return (
    isAccountQuotaReadingStale(input.candidate, input.now) &&
    runnerProtocolOf(input.caps) >= ACCOUNT_CHANGE_REPLY_MIN_RUNNER_PROTOCOL &&
    ctx.machineHub.isConnected(input.machineId)
  );
}

export async function refreshAndSelectSwitchTargetAccount(
  ctx: AppContext,
  input: {
    readonly machineId: string;
    readonly vendor: AccountVendor;
    readonly fromAccountId: string;
    readonly quotaScope: AccountQuotaScope;
    readonly triedAccountIds: ReadonlySet<string>;
    readonly collectInFlight: (now: number) => ReadonlyMap<string, number>;
    readonly initialCandidate: MachineAccountEntry;
    readonly refreshTimeoutMs?: number | undefined;
  },
): Promise<MachineAccountEntry | null> {
  const excludedAccountIds = new Set(input.triedAccountIds);
  const timeoutMs = input.refreshTimeoutMs ?? DEFAULT_SWITCH_QUOTA_REFRESH_TIMEOUT_MS;

  const readLatestCaps = () =>
    parseStoredCapabilities(
      ctx.db
        .select({ capabilities: machine.capabilities })
        .from(machine)
        .where(eq(machine.id, input.machineId))
        .get()?.capabilities,
    );

  const initialCount = readLatestCaps()?.accounts?.[input.vendor]?.accounts.length ?? 0;
  const maxAttempts = Math.max(1, initialCount);

  for (let attempt = 0; attempt < maxAttempts; attempt += 1) {
    const now = nowMs();
    const caps = readLatestCaps();
    const candidate =
      attempt === 0
        ? input.initialCandidate
        : resolveNextRunnerVendorAccount(
            caps?.accounts?.[input.vendor],
            input.fromAccountId,
            now,
            input.quotaScope,
            {
              role: 'worker',
              machineId: input.machineId,
              excludeAccountIds: excludedAccountIds,
              inFlightByAccountId: input.collectInFlight(now),
            },
          );
    if (candidate === null) return null;

    if (!shouldRefreshSwitchCandidate(ctx, { machineId: input.machineId, caps, candidate, now })) {
      return candidate;
    }

    const outcome = await requestRunnerAccountChange(
      ctx.machineHub,
      input.machineId,
      {
        type: 'machine.account.refresh_quota',
        vendor: input.vendor,
        accountId: candidate.id,
      },
      timeoutMs,
    );
    if (outcome.status !== 'done') {
      return candidate;
    }

    const refreshedCaps = readLatestCaps();
    const refreshedEntry = refreshedCaps?.accounts?.[input.vendor]?.accounts.find(
      (entry) => entry.id === candidate.id,
    );
    if (
      refreshedEntry !== undefined &&
      isRunnerVendorAccountSwitchDestination(
        refreshedEntry,
        nowMs(),
        input.quotaScope,
        input.fromAccountId,
      )
    ) {
      return refreshedEntry;
    }

    excludedAccountIds.add(candidate.id);
  }

  return null;
}
