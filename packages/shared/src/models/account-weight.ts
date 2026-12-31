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
const WEEKLY_URGENCY_MAX_BONUS = 3.0;
const WEEKLY_PACING_SURPLUS_HALF_SATURATION = 2.0;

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
  const weeklyRemainingFraction = Math.max(0, Math.min(1, (100 - params.weeklyUsedPercent) / 100));
  const hasWeeklyReset =
    params.weeklyRemainingMs !== null &&
    params.weeklyRemainingMs !== undefined &&
    Number.isFinite(params.weeklyRemainingMs);
  const weeklyCap = hasWeeklyReset
    ? (() => {
        const paceRatio =
          weeklyRemainingFraction * weeklyTimePacingMultiplier(params.weeklyRemainingMs);
        const surplus = paceRatio - 1;
        const pacedWeekly =
          paceRatio < 1
            ? paceRatio ** 2
            : 1 +
              (WEEKLY_URGENCY_MAX_BONUS * surplus) /
                (surplus + WEEKLY_PACING_SURPLUS_HALF_SATURATION);
        return params.planWeight * pacedWeekly;
      })()
    : params.planWeight * weeklyRemainingFraction;
  if (
    params.shortUsedPercent === null ||
    params.shortUsedPercent === undefined ||
    !Number.isFinite(params.shortUsedPercent)
  ) {
    return weeklyCap;
  }
  const shortRemainingFraction = Math.max(0, Math.min(1, (100 - params.shortUsedPercent) / 100));
  const shortFactor =
    shortRemainingFraction >= 0.5
      ? shortRemainingFraction ** 0.8
      : 0.5 ** 0.8 * (shortRemainingFraction / 0.5) ** 2;
  return weeklyCap * shortFactor;
}

export function effectiveCapacityScore(
  remainingCapacity: number,
  inFlightWorkersOnAccount: number,
): number {
  return remainingCapacity / (1 + Math.max(0, inFlightWorkersOnAccount));
}

const SHORT_WINDOW_DEFAULT_DURATION_MS = 5 * 3_600_000;
const WEEKLY_WINDOW_DEFAULT_DURATION_MS = 7 * 24 * 3_600_000;
const SHORT_CAPACITY_EXPONENT = 0.35;
const WEEKLY_CAPACITY_EXPONENT = 0.65;
const WEEKLY_URGENCY_SCALE = 0.55;
const WEEKLY_URGENCY_SOFTENING = 0.12;
const SHORT_URGENCY_MAX_BONUS = 1.0;
const SHORT_URGENCY_SCALE = 0.35;
const SHORT_URGENCY_SOFTENING = 0.15;
const COMBINED_SECONDARY_URGENCY_WEIGHT = 0.15;

export interface SeparatedQuotaWindowInput {
  readonly usedPercent: number;
  readonly resetsAtMs?: number | null | undefined;
  readonly durationMs?: number | undefined;
}

export interface SeparatedQuotaWindows {
  readonly short?: SeparatedQuotaWindowInput | undefined;
  readonly weekly?: SeparatedQuotaWindowInput | undefined;
}

function clampFraction(value: number): number {
  if (!Number.isFinite(value)) return 0;
  return Math.max(0, Math.min(1, value));
}

function remainingFractionOf(usedPercent: number): number {
  return Number.isFinite(usedPercent) ? clampFraction((100 - usedPercent) / 100) : 1;
}

function windowResetUrgencyMultiplier(input: {
  readonly remainingFraction: number;
  readonly remainingMs: number | null;
  readonly durationMs: number;
  readonly kind: 'short' | 'weekly';
}): number {
  const { remainingFraction, remainingMs, durationMs, kind } = input;
  if (
    remainingFraction <= 0 ||
    remainingMs === null ||
    !Number.isFinite(remainingMs) ||
    remainingMs <= 0 ||
    !Number.isFinite(durationMs) ||
    durationMs <= 0
  ) {
    return 1;
  }
  const timeRemainingFraction = clampFraction(remainingMs / durationMs);
  const expiringSurplus = Math.max(0, remainingFraction - timeRemainingFraction);
  if (expiringSurplus <= 0) return 1;
  if (kind === 'weekly') {
    const bonus = Math.min(
      WEEKLY_URGENCY_MAX_BONUS,
      (WEEKLY_URGENCY_SCALE * expiringSurplus) / (timeRemainingFraction + WEEKLY_URGENCY_SOFTENING),
    );
    return 1 + bonus;
  }
  const bonus = Math.min(
    SHORT_URGENCY_MAX_BONUS,
    (SHORT_URGENCY_SCALE * expiringSurplus) / (timeRemainingFraction + SHORT_URGENCY_SOFTENING),
  );
  return 1 + bonus;
}

function resolveWindowDurationMs(durationMs: number | undefined, fallbackMs: number): number {
  return typeof durationMs === 'number' && Number.isFinite(durationMs) && durationMs > 0
    ? durationMs
    : fallbackMs;
}

function resolveRemainingMs(resetsAtMs: number | null | undefined, now: number): number | null {
  if (typeof resetsAtMs !== 'number' || !Number.isFinite(resetsAtMs)) return null;
  const remaining = resetsAtMs - now;
  return remaining > 0 ? remaining : null;
}

/**
 * Compute balanced routing capacity with separated short-term (5h) and long-term (weekly)
 * quota windows and bounded imminent-reset urgency weighting (use-it-or-lose-it surplus).
 */
export function separatedEffectiveCapacity(
  planWeight: number,
  windows: SeparatedQuotaWindows | null | undefined,
  now: number,
): number {
  const shortWin = windows?.short;
  const weeklyWin = windows?.weekly;
  if (shortWin === undefined && weeklyWin === undefined) {
    return planWeight;
  }

  const shortRemaining = shortWin !== undefined ? remainingFractionOf(shortWin.usedPercent) : null;
  const weeklyRemaining =
    weeklyWin !== undefined ? remainingFractionOf(weeklyWin.usedPercent) : null;

  const shortUrgency =
    shortWin !== undefined && shortRemaining !== null
      ? windowResetUrgencyMultiplier({
          remainingFraction: shortRemaining,
          remainingMs: resolveRemainingMs(shortWin.resetsAtMs, now),
          durationMs: resolveWindowDurationMs(
            shortWin.durationMs,
            SHORT_WINDOW_DEFAULT_DURATION_MS,
          ),
          kind: 'short',
        })
      : 1;
  const weeklyUrgency =
    weeklyWin !== undefined && weeklyRemaining !== null
      ? windowResetUrgencyMultiplier({
          remainingFraction: weeklyRemaining,
          remainingMs: resolveRemainingMs(weeklyWin.resetsAtMs, now),
          durationMs: resolveWindowDurationMs(
            weeklyWin.durationMs,
            WEEKLY_WINDOW_DEFAULT_DURATION_MS,
          ),
          kind: 'weekly',
        })
      : 1;

  if (shortRemaining !== null && weeklyRemaining !== null) {
    if (shortRemaining <= 0 || weeklyRemaining <= 0) return 0;
    const baseRemaining =
      shortRemaining ** SHORT_CAPACITY_EXPONENT * weeklyRemaining ** WEEKLY_CAPACITY_EXPONENT;
    const primaryUrgency = Math.max(weeklyUrgency, shortUrgency);
    const secondaryBonus = Math.min(weeklyUrgency - 1, shortUrgency - 1);
    return (
      planWeight *
      baseRemaining *
      (primaryUrgency + COMBINED_SECONDARY_URGENCY_WEIGHT * secondaryBonus)
    );
  }
  if (weeklyRemaining !== null) {
    return planWeight * weeklyRemaining * weeklyUrgency;
  }
  return planWeight * (shortRemaining ?? 1) * shortUrgency;
}
