import {
  type AccountVendor,
  COORDINATOR_RESERVE_CAPACITY_FLOOR,
  effectiveAccountPlanWeight,
  effectiveCapacityScore,
  effectiveRemainingCapacity,
  type MachineAccountEntry,
  type MachineAccountUsageWindow,
  quotaGroupOfModel,
  quotaWindowMetersModel,
  type SeparatedQuotaWindowInput,
  type SeparatedQuotaWindows,
  separatedEffectiveCapacity,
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
const LONG_WINDOW_DURATION_THRESHOLD_MS = 48 * 3_600_000;
const WEEKLY_WINDOW_NAME_RE =
  /(?:^|[-_\s])(?:7d|seven[_-]?day|weekly?|monthly?|30d)(?:$|[-_\s])|周|月/i;

function classifyQuotaWindowKind(window: MachineAccountUsageWindow): 'short' | 'weekly' {
  if (
    typeof window.durationMs === 'number' &&
    Number.isFinite(window.durationMs) &&
    window.durationMs > 0
  ) {
    return window.durationMs >= LONG_WINDOW_DURATION_THRESHOLD_MS ? 'weekly' : 'short';
  }
  const haystack = `${window.id ?? ''} ${window.name}`.trim();
  return WEEKLY_WINDOW_NAME_RE.test(haystack) ? 'weekly' : 'short';
}

function isMoreConstrainingWindow(
  candidate: SeparatedQuotaWindowInput,
  current: SeparatedQuotaWindowInput | undefined,
): boolean {
  if (current === undefined) return true;
  if (candidate.usedPercent > current.usedPercent + CAPACITY_EPSILON) return true;
  if (Math.abs(candidate.usedPercent - current.usedPercent) <= CAPACITY_EPSILON) {
    const candidateReset = candidate.resetsAtMs ?? Number.POSITIVE_INFINITY;
    const currentReset = current.resetsAtMs ?? Number.POSITIVE_INFINITY;
    return candidateReset < currentReset;
  }
  return false;
}

function extractSeparatedQuotaWindows(
  entry: MachineAccountEntry,
  now: number,
  scope?: AccountRoutingScope,
): SeparatedQuotaWindows | null {
  const windows = entry.usage?.windows;
  if (windows === undefined || windows.length === 0) return null;
  let shortWin: SeparatedQuotaWindowInput | undefined;
  let weeklyWin: SeparatedQuotaWindowInput | undefined;
  for (const w of windows) {
    if (scope !== undefined && !quotaWindowMetersModel(scope.vendor, w, scope.model)) {
      continue;
    }
    const parsedReset = w.resetsAt !== undefined ? Date.parse(w.resetsAt) : Number.NaN;
    if (Number.isFinite(parsedReset) && parsedReset <= now) continue;
    const candidate: SeparatedQuotaWindowInput = {
      usedPercent: w.usedPercent,
      resetsAtMs: Number.isFinite(parsedReset) ? parsedReset : null,
      ...(typeof w.durationMs === 'number' && Number.isFinite(w.durationMs) && w.durationMs > 0
        ? { durationMs: w.durationMs }
        : {}),
    };
    if (classifyQuotaWindowKind(w) === 'weekly') {
      if (isMoreConstrainingWindow(candidate, weeklyWin)) weeklyWin = candidate;
    } else if (isMoreConstrainingWindow(candidate, shortWin)) {
      shortWin = candidate;
    }
  }
  if (shortWin === undefined && weeklyWin === undefined) return null;
  return {
    ...(shortWin !== undefined ? { short: shortWin } : {}),
    ...(weeklyWin !== undefined ? { weekly: weeklyWin } : {}),
  };
}

function balancedEffectiveCapacity(
  entry: MachineAccountEntry,
  now: number,
  scope?: AccountRoutingScope,
): number {
  const planWeight = effectiveAccountPlanWeight(entry);
  const separated = extractSeparatedQuotaWindows(entry, now, scope);
  return separatedEffectiveCapacity(planWeight, separated, now);
}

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
    const cap = balancedEffectiveCapacity(candidate, options.now, options.scope);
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
