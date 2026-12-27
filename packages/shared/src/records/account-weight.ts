import { z } from 'zod';

export const ACCOUNT_WEIGHT_MIN = 1;
export const ACCOUNT_WEIGHT_MAX = 100;
export const DEFAULT_ACCOUNT_WEIGHT = 1;

export const accountWeightSchema = z.number().int().min(ACCOUNT_WEIGHT_MIN).max(ACCOUNT_WEIGHT_MAX);

export const ACCOUNT_ROUTING_MODES = ['order', 'weight'] as const;
export type AccountRoutingMode = (typeof ACCOUNT_ROUTING_MODES)[number];
export const accountRoutingModeSchema = z.enum(ACCOUNT_ROUTING_MODES);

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
