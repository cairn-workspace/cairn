import {
  type AccountVendor,
  type CalibratedPoolWeight,
  calibratePoolQuotaWeights,
  isCleanQuotaDeltaSample,
  QUOTA_WEIGHT_MAX_SAMPLES_PER_POOL,
  QUOTA_WEIGHT_MIN_CLEAN_SAMPLES,
  type QuotaWeightDeltaSample,
} from '@cairn/shared';

function poolMapKey(vendor: string, quotaGroup: string): string {
  return `${vendor}:${quotaGroup}`;
}

function createAccountWeightCalibrationStore() {
  const samplesByPool = new Map<string, QuotaWeightDeltaSample[]>();

  function recordTurnQuotaDelta(sample: QuotaWeightDeltaSample): boolean {
    if (!isCleanQuotaDeltaSample(sample)) return false;
    const key = poolMapKey(sample.vendor, sample.quotaGroup);
    const existing = samplesByPool.get(key) ?? [];
    existing.push(sample);
    const perAccountCounts = new Map<string, number>();
    const trimmed: QuotaWeightDeltaSample[] = [];
    for (let i = existing.length - 1; i >= 0; i -= 1) {
      const item = existing[i];
      if (item === undefined) continue;
      const count = perAccountCounts.get(item.accountId) ?? 0;
      if (count < QUOTA_WEIGHT_MAX_SAMPLES_PER_POOL) {
        trimmed.push(item);
        perAccountCounts.set(item.accountId, count + 1);
      }
    }
    trimmed.reverse();
    samplesByPool.set(key, trimmed);
    return true;
  }

  function getCalibratedPoolWeights(
    vendor: AccountVendor,
    quotaGroup: string,
  ): ReadonlyMap<string, CalibratedPoolWeight> {
    const samples = samplesByPool.get(poolMapKey(vendor, quotaGroup));
    if (samples === undefined || samples.length === 0) {
      return new Map();
    }
    return calibratePoolQuotaWeights(samples, { vendor, quotaGroup });
  }

  function getCalibratedAccountWeight(
    accountId: string,
    vendor: AccountVendor,
    quotaGroup: string,
  ): number | undefined {
    const calibrated = getCalibratedPoolWeights(vendor, quotaGroup).get(accountId);
    if (calibrated === undefined || calibrated.cleanSampleCount < QUOTA_WEIGHT_MIN_CLEAN_SAMPLES) {
      return undefined;
    }
    return calibrated.relativeWeight;
  }

  function pruneCalibratedAccountWeights(accountId: string): void {
    for (const [key, samples] of samplesByPool) {
      const remaining = samples.filter((s) => s.accountId !== accountId);
      if (remaining.length === 0) {
        samplesByPool.delete(key);
      } else {
        samplesByPool.set(key, remaining);
      }
    }
  }

  function clearCalibratedAccountWeights(): void {
    samplesByPool.clear();
  }

  return {
    recordTurnQuotaDelta,
    getCalibratedPoolWeights,
    getCalibratedAccountWeight,
    pruneCalibratedAccountWeights,
    clearCalibratedAccountWeights,
  };
}

export const accountWeightCalibration = createAccountWeightCalibrationStore();
