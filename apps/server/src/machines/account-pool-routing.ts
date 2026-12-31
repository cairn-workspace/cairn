import {
  type AccountVendor,
  COORDINATOR_RESERVE_CAPACITY_FLOOR,
  effectiveAccountPlanWeight,
  effectiveCapacityScore,
  effectivePacedRemainingCapacity,
  effectiveRemainingCapacity,
  type HarnessRuntime,
  type MachineAccountEntry,
  type MachineAccountUsageWindow,
  normalizeAccountWeight,
  quotaGroupOfModel,
  quotaWindowMetersModel,
  type SeparatedQuotaWindowInput,
  separatedEffectiveCapacity,
} from '@cairn/shared';
import { and, eq, inArray, isNull, or } from 'drizzle-orm';
import type { Db } from '../db/client.js';
import { machine, session } from '../db/schema.js';
import { accountWeightCalibration } from './account-weight-calibration.js';

export const WORKER_RESERVE_THRESHOLD_PERCENT = 85;
export const COORDINATOR_SOFT_THRESHOLD_PERCENT = 90;

export type AccountRoutingRole = 'worker' | 'coordinator';

export interface AccountRoutingScope {
  readonly vendor: AccountVendor;
  readonly model?: string | undefined;
}

const swrrCursors = new Map<string, Map<string, number>>();
interface DispatchReservationEntry {
  readonly id: number;
  readonly expiresAt: number;
}
const dispatchReservations = new Map<string, DispatchReservationEntry[]>();
const DISPATCH_RESERVATION_TTL_MS = 5_000;
let nextReservationId = 1;
const CAPACITY_EPSILON = 1e-9;

function reservationKey(
  teamId: string,
  machineId: string,
  vendor: AccountVendor,
  accountId: string,
): string {
  return `${teamId}:${machineId}:${vendor}:${accountId}`;
}

function liveReservationsFor(
  teamId: string,
  machineId: string,
  vendor: AccountVendor,
  accountId: string,
  now: number,
): DispatchReservationEntry[] {
  const key = reservationKey(teamId, machineId, vendor, accountId);
  const existing = dispatchReservations.get(key);
  if (existing === undefined) return [];
  const alive = existing.filter((entry) => entry.expiresAt > now);
  if (alive.length === 0) dispatchReservations.delete(key);
  else if (alive.length !== existing.length) dispatchReservations.set(key, alive);
  return alive;
}

export function acquireAccountDispatchReservation(input: {
  readonly teamId: string;
  readonly machineId: string;
  readonly vendor: AccountVendor;
  readonly accountId: string;
  readonly now?: number | undefined;
}): () => void {
  const now = input.now ?? Date.now();
  const key = reservationKey(input.teamId, input.machineId, input.vendor, input.accountId);
  const id = nextReservationId++;
  const alive = liveReservationsFor(
    input.teamId,
    input.machineId,
    input.vendor,
    input.accountId,
    now,
  );
  alive.push({ id, expiresAt: now + DISPATCH_RESERVATION_TTL_MS });
  dispatchReservations.set(key, alive);
  let released = false;
  return () => {
    if (released) return;
    released = true;
    const current = dispatchReservations.get(key);
    if (current === undefined) return;
    const remaining = current.filter((entry) => entry.id !== id);
    if (remaining.length === 0) dispatchReservations.delete(key);
    else dispatchReservations.set(key, remaining);
  };
}

export function collectSharedInFlightByAccountId(
  db: Pick<Db, 'select'>,
  store:
    | { readSessionMetadata(sessionId: string): { accountId?: string | null } | null }
    | undefined,
  input: {
    readonly teamId: string;
    readonly machineId: string;
    readonly runtime: HarnessRuntime;
    readonly vendor: AccountVendor;
    readonly now?: number | undefined;
  },
): Map<string, number> {
  const now = input.now ?? Date.now();
  const counts = new Map<string, number>();
  if (store !== undefined) {
    const isLocalMachine =
      db.select({ kind: machine.kind }).from(machine).where(eq(machine.id, input.machineId)).get()
        ?.kind === 'local';
    const machineScope = isLocalMachine
      ? or(
          eq(session.machineId, input.machineId),
          and(eq(session.kind, 'coordinator'), isNull(session.machineId)),
        )
      : eq(session.machineId, input.machineId);
    const activeRows = db
      .select({ id: session.id })
      .from(session)
      .where(
        and(
          eq(session.teamId, input.teamId),
          machineScope,
          eq(session.runtime, input.runtime),
          inArray(session.kind, ['worker', 'coordinator']),
          inArray(session.status, ['opening', 'active']),
        ),
      )
      .all();
    for (const activeRow of activeRows) {
      const acctId = store.readSessionMetadata(activeRow.id)?.accountId?.trim();
      if (acctId) counts.set(acctId, (counts.get(acctId) ?? 0) + 1);
    }
  }
  const prefix = `${input.teamId}:${input.machineId}:${input.vendor}:`;
  for (const key of [...dispatchReservations.keys()]) {
    if (!key.startsWith(prefix)) continue;
    const accountId = key.slice(prefix.length);
    const alive = liveReservationsFor(input.teamId, input.machineId, input.vendor, accountId, now);
    if (alive.length > 0) {
      counts.set(accountId, (counts.get(accountId) ?? 0) + alive.length);
    }
  }
  return counts;
}
const WEEKLY_DURATION_THRESHOLD_MS = 24 * 60 * 60 * 1000;
const WEEKLY_REMAINING_THRESHOLD_MS = 12 * 60 * 60 * 1000;
const WEEKLY_WINDOW_NAME_PATTERN = /weekly|7d|week/i;

function isWeeklyQuotaWindow(window: MachineAccountUsageWindow, remainingMs: number): boolean {
  if (window.durationMs !== undefined && window.durationMs >= WEEKLY_DURATION_THRESHOLD_MS) {
    return true;
  }
  if (
    (window.id !== undefined && WEEKLY_WINDOW_NAME_PATTERN.test(window.id)) ||
    WEEKLY_WINDOW_NAME_PATTERN.test(window.name)
  ) {
    return true;
  }
  return (
    window.durationMs === undefined &&
    Number.isFinite(remainingMs) &&
    remainingMs > WEEKLY_REMAINING_THRESHOLD_MS
  );
}

function resolveRoutingPlanWeight(
  entry: MachineAccountEntry,
  scope: AccountRoutingScope | undefined,
): number {
  if (typeof entry.weight === 'number' && Number.isFinite(entry.weight)) {
    return normalizeAccountWeight(entry.weight);
  }
  if (scope !== undefined) {
    const quotaGroup = resolveRoutingQuotaGroup(scope.vendor, scope.model);
    const calibrated = accountWeightCalibration.getCalibratedAccountWeight(
      entry.id,
      scope.vendor,
      quotaGroup,
    );
    if (calibrated !== undefined) {
      return calibrated;
    }
  }
  return effectiveAccountPlanWeight(entry);
}

export function pacedRemainingEffectiveCapacity(
  entry: MachineAccountEntry,
  now: number,
  scope?: AccountRoutingScope,
): number {
  const planWeight = resolveRoutingPlanWeight(entry, scope);
  const windows = entry.usage?.windows;
  if (windows === undefined || windows.length === 0) {
    return effectiveRemainingCapacity(planWeight, null);
  }
  let shortWin: SeparatedQuotaWindowInput | undefined;
  let weeklyUsed: number | null = null;
  let weeklyRemainingMs: number | null = null;
  for (const w of windows) {
    if (scope !== undefined && !quotaWindowMetersModel(scope.vendor, w, scope.model)) {
      continue;
    }
    const resetMs = w.resetsAt !== undefined ? Date.parse(w.resetsAt) : Number.NaN;
    const remainingMs = Number.isFinite(resetMs) ? resetMs - now : Number.NaN;
    if (Number.isFinite(remainingMs) && remainingMs <= 0) continue;
    if (isWeeklyQuotaWindow(w, remainingMs)) {
      if (weeklyUsed === null || w.usedPercent > weeklyUsed) {
        weeklyUsed = w.usedPercent;
      }
      if (
        Number.isFinite(remainingMs) &&
        (weeklyRemainingMs === null || remainingMs < weeklyRemainingMs)
      ) {
        weeklyRemainingMs = remainingMs;
      }
    } else {
      const candidate: SeparatedQuotaWindowInput = {
        usedPercent: w.usedPercent,
        resetsAtMs: Number.isFinite(resetMs) ? resetMs : null,
        ...(typeof w.durationMs === 'number' && Number.isFinite(w.durationMs) && w.durationMs > 0
          ? { durationMs: w.durationMs }
          : {}),
      };
      if (
        shortWin === undefined ||
        candidate.usedPercent > shortWin.usedPercent + CAPACITY_EPSILON ||
        (Math.abs(candidate.usedPercent - shortWin.usedPercent) <= CAPACITY_EPSILON &&
          (candidate.resetsAtMs ?? Number.POSITIVE_INFINITY) <
            (shortWin.resetsAtMs ?? Number.POSITIVE_INFINITY))
      ) {
        shortWin = candidate;
      }
    }
  }
  if (weeklyUsed === null) {
    return separatedEffectiveCapacity(
      planWeight,
      shortWin !== undefined ? { short: shortWin } : null,
      now,
    );
  }
  return effectivePacedRemainingCapacity({
    planWeight,
    shortUsedPercent: shortWin?.usedPercent ?? null,
    weeklyUsedPercent: weeklyUsed,
    weeklyRemainingMs,
  });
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
  const planWeight = resolveRoutingPlanWeight(entry, scope);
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
    const cap = pacedRemainingEffectiveCapacity(candidate, options.now, options.scope);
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
  accountWeightCalibration.pruneCalibratedAccountWeights(accountId);
  const prefix = `${machineId}:${vendor}:`;
  for (const [key, cursor] of swrrCursors.entries()) {
    if (!key.startsWith(prefix)) continue;
    cursor.delete(accountId);
    if (cursor.size === 0) swrrCursors.delete(key);
  }
  const resSuffix = `:${machineId}:${vendor}:${accountId}`;
  for (const key of [...dispatchReservations.keys()]) {
    if (key.endsWith(resSuffix)) dispatchReservations.delete(key);
  }
}
