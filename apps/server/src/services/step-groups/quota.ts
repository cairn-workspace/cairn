import type { Db } from '../../db/client.js';
import type { QuotaWaitRow, StepFallbackRow, StepRanModel } from '../../db/schema.js';

export type StepQuota = {
  quotaBlock: QuotaWaitRow | null;
  fallback: StepFallbackRow | null;
  ranModel: StepRanModel | null;
};
type Reader = Pick<Db, 'select'>;

export function readQuota(_db: Reader, _stepId: string): StepQuota {
  return { quotaBlock: null, fallback: null, ranModel: null };
}
