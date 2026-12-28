import type { MachineAccountEntry, MachineVendorAccounts } from '@cairn/shared';
import {
  effectiveRemainingCapacity,
  maxActiveWindowUsedPercent,
  REROUTE_HYSTERESIS_CAPACITY,
} from '../machines/account-pool-routing.js';
import {
  type AccountQuotaScope,
  isRunnerVendorAccountUsable,
} from '../machines/runner-account-eligibility.js';

export const COORDINATOR_COMPACTION_STRESS_PERCENT = 90;

export type CoordinatorCompactionRerouteReason =
  'cooldown_or_paused' | 'stressed_quota' | 'weight_skew';

export type CoordinatorCompactionRerouteDecision =
  | { readonly forceHandoff: false }
  | { readonly forceHandoff: true; readonly reason: CoordinatorCompactionRerouteReason };

function isHealthyUnpausedSpare(
  entry: MachineAccountEntry,
  currentAccountId: string | undefined,
  now: number,
  scope: AccountQuotaScope,
): boolean {
  if (entry.id === currentAccountId) return false;
  if (entry.paused) return false;
  return isRunnerVendorAccountUsable(entry, now, scope);
}

export function shouldForceCoordinatorCompactionHandoff(input: {
  readonly pool: MachineVendorAccounts | undefined;
  readonly currentAccountId: string | undefined;
  readonly now: number;
  readonly scope: AccountQuotaScope;
  readonly manualPinnedAccountId?: string | undefined;
}): CoordinatorCompactionRerouteDecision {
  const { pool, currentAccountId, now, scope, manualPinnedAccountId } = input;
  if (pool === undefined || pool.accounts.length === 0) {
    return { forceHandoff: false };
  }
  if (
    manualPinnedAccountId !== undefined &&
    currentAccountId !== undefined &&
    manualPinnedAccountId === currentAccountId
  ) {
    return { forceHandoff: false };
  }

  const usableSpares = pool.accounts.filter((entry) =>
    isHealthyUnpausedSpare(entry, currentAccountId, now, scope),
  );
  if (usableSpares.length === 0) {
    return { forceHandoff: false };
  }

  const current =
    currentAccountId === undefined
      ? undefined
      : pool.accounts.find((entry) => entry.id === currentAccountId);

  if (
    current === undefined ||
    current.paused ||
    !isRunnerVendorAccountUsable(current, now, scope)
  ) {
    return { forceHandoff: true, reason: 'cooldown_or_paused' };
  }

  const currentUsed = maxActiveWindowUsedPercent(current, now, scope);
  if (currentUsed >= COORDINATOR_COMPACTION_STRESS_PERCENT) {
    const healthierSpare = usableSpares.some(
      (entry) =>
        maxActiveWindowUsedPercent(entry, now, scope) < COORDINATOR_COMPACTION_STRESS_PERCENT,
    );
    if (healthierSpare) {
      return { forceHandoff: true, reason: 'stressed_quota' };
    }
  }

  if (pool.routingMode === 'weight') {
    const currentCapacity = effectiveRemainingCapacity(current, now, scope);
    const strongerSpare = usableSpares.some(
      (entry) =>
        effectiveRemainingCapacity(entry, now, scope) - currentCapacity >=
          REROUTE_HYSTERESIS_CAPACITY &&
        maxActiveWindowUsedPercent(entry, now, scope) < COORDINATOR_COMPACTION_STRESS_PERCENT,
    );
    if (strongerSpare) {
      return { forceHandoff: true, reason: 'weight_skew' };
    }
  }

  return { forceHandoff: false };
}
