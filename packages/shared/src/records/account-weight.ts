import { z } from 'zod';

export const ACCOUNT_WEIGHT_MIN = 1;
export const ACCOUNT_WEIGHT_MAX = 100;
export const DEFAULT_ACCOUNT_WEIGHT = 1;

export const COORDINATOR_RESERVE_CAPACITY_FLOOR = 0.15;
export const COMPACTION_REROUTE_MIN_CAPACITY_ADVANTAGE = 0.2;
export const COMPACTION_REROUTE_COOLDOWN_MS = 10 * 60_000;

export const accountWeightSchema = z.number().int().min(ACCOUNT_WEIGHT_MIN).max(ACCOUNT_WEIGHT_MAX);

export const ACCOUNT_ROUTING_MODES = ['balanced', 'order', 'manual'] as const;
export type AccountRoutingMode = (typeof ACCOUNT_ROUTING_MODES)[number];
export const DEFAULT_ACCOUNT_ROUTING_MODE: AccountRoutingMode = 'balanced';
export const accountRoutingModeSchema = z.enum(ACCOUNT_ROUTING_MODES);

export function normalizeAccountRoutingMode(value: unknown): AccountRoutingMode {
  if (value === 'weight' || value === 'balanced') return 'balanced';
  if (value === 'order') return 'order';
  if (value === 'manual') return 'manual';
  return DEFAULT_ACCOUNT_ROUTING_MODE;
}

export function recommendedAccountWeightForPlan(plan: string | undefined): number {
  if (typeof plan !== 'string') return DEFAULT_ACCOUNT_WEIGHT;
  const normalized = plan.trim().toLowerCase();
  if (normalized === '') return DEFAULT_ACCOUNT_WEIGHT;
  if (/\bultra\b/.test(normalized)) return 5;
  if (/\bmax\b/.test(normalized)) return 3;
  if (/\bpro\b/.test(normalized)) return 1;
  if (/\bfree\b/.test(normalized)) return 1;
  return DEFAULT_ACCOUNT_WEIGHT;
}

export function normalizeAccountWeight(weight: number | undefined): number {
  if (typeof weight !== 'number' || !Number.isFinite(weight)) {
    return DEFAULT_ACCOUNT_WEIGHT;
  }
  const rounded = Math.trunc(weight);
  if (rounded < ACCOUNT_WEIGHT_MIN) return ACCOUNT_WEIGHT_MIN;
  if (rounded > ACCOUNT_WEIGHT_MAX) return ACCOUNT_WEIGHT_MAX;
  return rounded;
}

export function effectiveAccountPlanWeight(entry: {
  readonly weight?: number | undefined;
  readonly plan?: string | undefined;
}): number {
  if (typeof entry.weight === 'number' && Number.isFinite(entry.weight)) {
    return normalizeAccountWeight(entry.weight);
  }
  return recommendedAccountWeightForPlan(entry.plan);
}

export function effectiveRemainingCapacity(
  planWeight: number,
  usedPercent: number | null | undefined,
): number {
  const remainingFraction =
    usedPercent === null || usedPercent === undefined || !Number.isFinite(usedPercent)
      ? 1
      : Math.max(0, Math.min(1, (100 - usedPercent) / 100));
  return planWeight * remainingFraction;
}

export const WEEKLY_QUOTA_WINDOW_MS = 7 * 24 * 60 * 60 * 1000;
export const MIN_WEEKLY_PACING_REMAINING_MS = 6 * 60 * 60 * 1000;

export function weeklyTimePacingMultiplier(remainingMs: number | null | undefined): number {
  if (remainingMs === null || remainingMs === undefined || !Number.isFinite(remainingMs)) {
    return 1;
  }
  const clamped = Math.max(
    MIN_WEEKLY_PACING_REMAINING_MS,
    Math.min(WEEKLY_QUOTA_WINDOW_MS, remainingMs),
  );
  return WEEKLY_QUOTA_WINDOW_MS / clamped;
}

export function effectivePacedRemainingCapacity(params: {
  readonly planWeight: number;
  readonly shortUsedPercent: number | null | undefined;
  readonly weeklyUsedPercent: number | null | undefined;
  readonly weeklyRemainingMs: number | null | undefined;
}): number {
  if (
    params.weeklyUsedPercent === null ||
    params.weeklyUsedPercent === undefined ||
    !Number.isFinite(params.weeklyUsedPercent)
  ) {
    return effectiveRemainingCapacity(params.planWeight, params.shortUsedPercent);
  }
  const weeklyCap =
    effectiveRemainingCapacity(params.planWeight, params.weeklyUsedPercent) *
    weeklyTimePacingMultiplier(params.weeklyRemainingMs);
  if (
    params.shortUsedPercent === null ||
    params.shortUsedPercent === undefined ||
    !Number.isFinite(params.shortUsedPercent)
  ) {
    return weeklyCap;
  }
  const shortRemainingFraction = Math.max(0, Math.min(1, (100 - params.shortUsedPercent) / 100));
  return weeklyCap * (0.5 + 0.5 * shortRemainingFraction);
}

export function effectiveCapacityScore(
  remainingCapacity: number,
  inFlightWorkersOnAccount: number,
): number {
  return remainingCapacity / (1 + Math.max(0, inFlightWorkersOnAccount));
}
