import {
  type AccountVendor,
  COORDINATOR_RESERVE_CAPACITY_FLOOR,
  effectiveAccountPlanWeight,
  effectiveCapacityScore,
  effectiveRemainingCapacity,
  type MachineAccountEntry,
  quotaGroupOfModel,
  quotaWindowMetersModel,
} from '@cairn/shared';

export const WORKER_RESERVE_THRESHOLD_PERCENT = 85;
export const COORDINATOR_SOFT_THRESHOLD_PERCENT = 90;

export type AccountRoutingRole = 'worker' | 'coordinator';

export interface AccountRoutingScope {
  readonly vendor: AccountVendor;
  readonly model?: string | undefined;
}

const swrrCursors = new Map<string, Map<string, number>>();
const CAPACITY_EPSILON = 1e-9;

export function resolveRoutingQuotaGroup(vendor: AccountVendor, model: string | undefined): string {
  return quotaGroupOfModel(vendor, model) ?? 'default';
}

export function maxActiveWindowUsedPercent(
  entry: MachineAccountEntry,
  now: number,
  scope?: AccountRoutingScope,
): number {
  const windows = entry.usage?.windows;
  if (windows === undefined || windows.length === 0) return 0;
  let maxUsed = 0;
  for (const w of windows) {
    if (scope !== undefined && !quotaWindowMetersModel(scope.vendor, w, scope.model)) {
      continue;
    }
    const resetMs = w.resetsAt !== undefined ? Date.parse(w.resetsAt) : Number.NaN;
    if (Number.isFinite(resetMs) && resetMs <= now) continue;
    if (w.usedPercent > maxUsed) maxUsed = w.usedPercent;
  }
  return maxUsed;
}

function activeQuotaUsedPercentOrNull(
  entry: MachineAccountEntry,
  now: number,
  scope?: AccountRoutingScope,
): number | null {
  const windows = entry.usage?.windows;
  if (windows === undefined || windows.length === 0) return null;
  let matched = false;
  let maxUsed = 0;
  for (const w of windows) {
    if (scope !== undefined && !quotaWindowMetersModel(scope.vendor, w, scope.model)) {
      continue;
    }
    const resetMs = w.resetsAt !== undefined ? Date.parse(w.resetsAt) : Number.NaN;
    if (Number.isFinite(resetMs) && resetMs <= now) continue;
    matched = true;
    if (w.usedPercent > maxUsed) maxUsed = w.usedPercent;
  }
  return matched ? maxUsed : null;
}

export function remainingEffectiveCapacity(
  entry: MachineAccountEntry,
  now: number,
  scope?: AccountRoutingScope,
): number {
  const planWeight = effectiveAccountPlanWeight(entry);
  const usedPercent = activeQuotaUsedPercentOrNull(entry, now, scope);
  return effectiveRemainingCapacity(planWeight, usedPercent);
}

export function hasHeadroomForRole(
  entry: MachineAccountEntry,
  now: number,
  scope: AccountRoutingScope | undefined,
  role: AccountRoutingRole,
): boolean {
  if (role === 'coordinator') {
    return maxActiveWindowUsedPercent(entry, now, scope) < COORDINATOR_SOFT_THRESHOLD_PERCENT;
  }
  return (
    remainingEffectiveCapacity(entry, now, scope) >
    COORDINATOR_RESERVE_CAPACITY_FLOOR + CAPACITY_EPSILON
  );
}

export function selectBalancedAccount(
  candidates: readonly MachineAccountEntry[],
  options: {
    readonly now: number;
    readonly scope?: AccountRoutingScope | undefined;
    readonly inFlightByAccountId?: ReadonlyMap<string, number> | undefined;
    readonly activeAccountId?: string | null | undefined;
    readonly preferActive?: boolean | undefined;
  },
): MachineAccountEntry | null {
  if (candidates.length === 0) return null;
  if (candidates.length === 1) return candidates[0] ?? null;
  let best: MachineAccountEntry | null = null;
  let bestScore = Number.NEGATIVE_INFINITY;
  for (const candidate of candidates) {
    const cap = remainingEffectiveCapacity(candidate, options.now, options.scope);
    const inFlight = options.inFlightByAccountId?.get(candidate.id) ?? 0;
    const score = effectiveCapacityScore(cap, inFlight);
    if (score > bestScore + CAPACITY_EPSILON) {
      bestScore = score;
      best = candidate;
    } else if (
      Math.abs(score - bestScore) <= CAPACITY_EPSILON &&
      options.preferActive &&
      options.activeAccountId !== undefined &&
      options.activeAccountId !== null &&
      candidate.id === options.activeAccountId
    ) {
      best = candidate;
    }
  }
  return best;
}

export function pruneAccountRoutingCursors(
  machineId: string,
  vendor: AccountVendor,
  accountId: string,
): void {
  const prefix = `${machineId}:${vendor}:`;
  for (const [key, cursor] of swrrCursors.entries()) {
    if (!key.startsWith(prefix)) continue;
    cursor.delete(accountId);
    if (cursor.size === 0) swrrCursors.delete(key);
  }
}
