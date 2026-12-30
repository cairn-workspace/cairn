import {
  ACCOUNT_WEIGHT_MAX,
  ACCOUNT_WEIGHT_MIN,
  DEFAULT_ACCOUNT_WEIGHT,
  normalizeAccountWeight,
} from './account-weight.js';

export const QUOTA_WEIGHT_MIN_DELTA_PERCENT = 2;
export const QUOTA_WEIGHT_MIN_CLEAN_SAMPLES = 3;
export const QUOTA_WEIGHT_MAX_SAMPLES_PER_POOL = 24;
export const QUOTA_WEIGHT_EMA_ALPHA = 0.35;

export interface QuotaWeightPoolKey {
  readonly vendor: string;
  readonly quotaGroup: string;
}

export interface QuotaWeightDeltaSample {
  readonly accountId: string;
  readonly vendor: string;
  readonly quotaGroup: string;
  readonly deltaCairnTokens: number;
  readonly deltaUsedPercent: number;
  readonly hasConcurrentOutsideUsage?: boolean | undefined;
  readonly observedAtMs?: number | undefined;
}

export interface CalibratedPoolWeight {
  readonly accountId: string;
  readonly vendor: string;
  readonly quotaGroup: string;
  readonly tokensPerPercent: number;
  readonly cleanSampleCount: number;
  readonly relativeWeight: number;
}

export function isCleanQuotaDeltaSample(sample: QuotaWeightDeltaSample): boolean {
  if (sample.hasConcurrentOutsideUsage === true) return false;
  if (!Number.isFinite(sample.deltaCairnTokens) || sample.deltaCairnTokens <= 0) return false;
  if (
    !Number.isFinite(sample.deltaUsedPercent) ||
    sample.deltaUsedPercent < QUOTA_WEIGHT_MIN_DELTA_PERCENT
  ) {
    return false;
  }
  return (
    sample.accountId.trim() !== '' && sample.vendor.trim() !== '' && sample.quotaGroup.trim() !== ''
  );
}

function medianOf(values: readonly number[]): number {
  if (values.length === 0) return 0;
  const sorted = [...values].sort((a, b) => a - b);
  const mid = Math.floor(sorted.length / 2);
  if (sorted.length % 2 === 1) {
    return sorted[mid] ?? 0;
  }
  return ((sorted[mid - 1] ?? 0) + (sorted[mid] ?? 0)) / 2;
}

export function computeSmoothedTokensPerPercent(rates: readonly number[]): number {
  const valid = rates.filter((rate) => Number.isFinite(rate) && rate > 0);
  if (valid.length === 0) return 0;
  const med = medianOf(valid);
  const capped = valid.map((rate) => Math.min(rate, med * 3));
  let ema = med;
  for (const rate of capped) {
    ema = QUOTA_WEIGHT_EMA_ALPHA * rate + (1 - QUOTA_WEIGHT_EMA_ALPHA) * ema;
  }
  return ema;
}

function clampCalibratedWeight(weight: number): number {
  if (!Number.isFinite(weight)) return DEFAULT_ACCOUNT_WEIGHT;
  return Math.max(ACCOUNT_WEIGHT_MIN, Math.min(ACCOUNT_WEIGHT_MAX, weight));
}

export function calibratePoolQuotaWeights(
  samples: readonly QuotaWeightDeltaSample[],
  pool: QuotaWeightPoolKey,
): ReadonlyMap<string, CalibratedPoolWeight> {
  const ratesByAccount = new Map<string, number[]>();
  for (const sample of samples) {
    if (sample.vendor !== pool.vendor || sample.quotaGroup !== pool.quotaGroup) continue;
    if (!isCleanQuotaDeltaSample(sample)) continue;
    const rate = sample.deltaCairnTokens / sample.deltaUsedPercent;
    const existing = ratesByAccount.get(sample.accountId);
    if (existing !== undefined) {
      existing.push(rate);
      if (existing.length > QUOTA_WEIGHT_MAX_SAMPLES_PER_POOL) {
        existing.shift();
      }
    } else {
      ratesByAccount.set(sample.accountId, [rate]);
    }
  }

  const smoothedByAccount = new Map<string, { readonly tpp: number; readonly count: number }>();
  let baselineTpp = Number.POSITIVE_INFINITY;
  let eligibleAccounts = 0;

  for (const [accountId, rates] of ratesByAccount) {
    const tpp = computeSmoothedTokensPerPercent(rates);
    const count = rates.length;
    smoothedByAccount.set(accountId, { tpp, count });
    if (count >= QUOTA_WEIGHT_MIN_CLEAN_SAMPLES && tpp > 0) {
      eligibleAccounts += 1;
      if (tpp < baselineTpp) {
        baselineTpp = tpp;
      }
    }
  }

  const out = new Map<string, CalibratedPoolWeight>();
  for (const [accountId, stats] of smoothedByAccount) {
    const canDeviate =
      stats.count >= QUOTA_WEIGHT_MIN_CLEAN_SAMPLES &&
      eligibleAccounts >= 2 &&
      Number.isFinite(baselineTpp) &&
      baselineTpp > 0;
    const relativeWeight = canDeviate
      ? clampCalibratedWeight(stats.tpp / baselineTpp)
      : DEFAULT_ACCOUNT_WEIGHT;
    out.set(accountId, {
      accountId,
      vendor: pool.vendor,
      quotaGroup: pool.quotaGroup,
      tokensPerPercent: stats.tpp,
      cleanSampleCount: stats.count,
      relativeWeight,
    });
  }
  return out;
}

export function resolveEffectiveAccountWeight(input: {
  readonly manualWeight?: number | undefined;
  readonly weight?: number | undefined;
  readonly calibratedWeight?: number | undefined;
}): number {
  if (typeof input.manualWeight === 'number' && Number.isFinite(input.manualWeight)) {
    return normalizeAccountWeight(input.manualWeight);
  }
  if (typeof input.weight === 'number' && Number.isFinite(input.weight)) {
    return normalizeAccountWeight(input.weight);
  }
  if (typeof input.calibratedWeight === 'number' && Number.isFinite(input.calibratedWeight)) {
    return clampCalibratedWeight(input.calibratedWeight);
  }
  return DEFAULT_ACCOUNT_WEIGHT;
}
