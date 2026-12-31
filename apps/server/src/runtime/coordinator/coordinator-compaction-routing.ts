import {
  COMPACTION_REROUTE_COOLDOWN_MS,
  COMPACTION_REROUTE_MIN_CAPACITY_ADVANTAGE,
  DEFAULT_ACCOUNT_ROUTING_MODE,
  type MachineAccountEntry,
  type MachineVendorAccounts,
  normalizeAccountRoutingMode,
} from '@cairn/shared';
import {
  maxActiveWindowUsedPercent,
  remainingEffectiveCapacity,
} from '../../machines/account-pool-routing.js';
import {
  type AccountQuotaScope,
  isRunnerVendorAccountUsable,
} from '../../machines/runner-account-eligibility.js';

export const COORDINATOR_COMPACTION_STRESS_PERCENT = 90;
const CAPACITY_EPSILON = 1e-9;

export type CoordinatorCompactionRerouteReason =
  'cooldown_or_paused' | 'stressed_quota' | 'weight_skew' | 'capacity_advantage';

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
  readonly lastRerouteAt?: number | undefined;
}): CoordinatorCompactionRerouteDecision {
  const { pool, currentAccountId, now, scope, manualPinnedAccountId, lastRerouteAt } = input;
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

  const routingMode = normalizeAccountRoutingMode(pool.routingMode ?? DEFAULT_ACCOUNT_ROUTING_MODE);
  if (routingMode === 'manual') {
    return { forceHandoff: false };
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

  if (routingMode === 'balanced') {
    if (lastRerouteAt !== undefined && now - lastRerouteAt < COMPACTION_REROUTE_COOLDOWN_MS) {
      return { forceHandoff: false };
    }
    const currentCapacity = remainingEffectiveCapacity(current, now, scope);
    let bestSpareCapacity = Number.NEGATIVE_INFINITY;
    for (const spare of usableSpares) {
      const cap = remainingEffectiveCapacity(spare, now, scope);
      if (cap > bestSpareCapacity) bestSpareCapacity = cap;
    }
    if (
      bestSpareCapacity - currentCapacity >=
      COMPACTION_REROUTE_MIN_CAPACITY_ADVANTAGE - CAPACITY_EPSILON
    ) {
      return { forceHandoff: true, reason: 'capacity_advantage' };
    }
  }

  return { forceHandoff: false };
}
