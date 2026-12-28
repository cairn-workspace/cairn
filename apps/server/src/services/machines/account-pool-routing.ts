import {
  type AccountVendor,
  defaultPlanWeight,
  type MachineAccountEntry,
  normalizeAccountWeight,
  quotaGroupOfModel,
  quotaWindowMetersModel,
} from '@cairn/shared';

export const WORKER_RESERVE_THRESHOLD_PERCENT = 85;
export const COORDINATOR_RESERVE_CAPACITY = 0.15;
export const REROUTE_HYSTERESIS_CAPACITY = 0.2;

export type AccountRoutingRole = 'worker' | 'coordinator';

export interface AccountRoutingScope {
  readonly vendor: AccountVendor;
  readonly model?: string | undefined;
}

const swrrCursors = new Map<string, Map<string, number>>();

function cursorKey(machineId: string, vendor: AccountVendor, quotaGroup: string): string {
  return `${machineId}:${vendor}:${quotaGroup}`;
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

export function effectiveRemainingCapacity(
  entry: MachineAccountEntry,
  now: number,
  scope?: AccountRoutingScope,
): number {
  const planWeight =
    entry.weight !== undefined
      ? normalizeAccountWeight(entry.weight)
      : defaultPlanWeight(entry.plan);
  const hasWindows = (entry.usage?.windows?.length ?? 0) > 0;
  const remainingFraction = hasWindows
    ? Math.max(0, (100 - maxActiveWindowUsedPercent(entry, now, scope)) / 100)
    : 1;
  return planWeight * remainingFraction;
}

export function effectiveCapacityScore(
  entry: MachineAccountEntry,
  now: number,
  scope: AccountRoutingScope | undefined,
  inFlight: number,
): number {
  return effectiveRemainingCapacity(entry, now, scope) / (1 + Math.max(0, inFlight));
}

export function hasHeadroomForRole(
  entry: MachineAccountEntry,
  now: number,
  scope: AccountRoutingScope | undefined,
  role: AccountRoutingRole,
): boolean {
  const capacity = effectiveRemainingCapacity(entry, now, scope);
  if (role === 'coordinator') return capacity > 0;
  return capacity > COORDINATOR_RESERVE_CAPACITY + 1e-9;
}

export function selectSwrrAccount(
  candidates: readonly MachineAccountEntry[],
  options: {
    readonly machineId: string;
    readonly vendor: AccountVendor;
    readonly quotaGroup: string;
    readonly inFlightByAccountId?: ReadonlyMap<string, number> | undefined;
  },
): MachineAccountEntry | null {
  if (candidates.length === 0) return null;
  if (candidates.length === 1) return candidates[0] ?? null;

  const key = cursorKey(options.machineId, options.vendor, options.quotaGroup);
  let cursor = swrrCursors.get(key);
  if (cursor === undefined) {
    cursor = new Map<string, number>();
    swrrCursors.set(key, cursor);
  }

  const candidateIds = new Set(candidates.map((c) => c.id));
  for (const existingId of cursor.keys()) {
    if (!candidateIds.has(existingId)) {
      cursor.delete(existingId);
    }
  }

  let totalWeight = 0;
  const weights = new Map<string, number>();
  for (const candidate of candidates) {
    const w = normalizeAccountWeight(candidate.weight);
    weights.set(candidate.id, w);
    totalWeight += w;
  }

  let best: MachineAccountEntry | null = null;
  let bestScore = Number.NEGATIVE_INFINITY;
  for (const candidate of candidates) {
    const w = weights.get(candidate.id) ?? 1;
    const nextCurrent = (cursor.get(candidate.id) ?? 0) + w;
    cursor.set(candidate.id, nextCurrent);
    const inFlight = options.inFlightByAccountId?.get(candidate.id) ?? 0;
    const penalty = inFlight > 0 ? inFlight * (totalWeight / w) : 0;
    const score = nextCurrent - penalty;
    if (score > bestScore) {
      bestScore = score;
      best = candidate;
    }
  }

  if (best !== null) {
    cursor.set(best.id, (cursor.get(best.id) ?? 0) - totalWeight);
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
    if (cursor.size === 0) {
      swrrCursors.delete(key);
    }
  }
}
