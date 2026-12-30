import {
  type AccountQuotaRefreshResult,
  type RefreshAccountQuotaContext,
  refreshRunnerAccountQuota,
} from './quota-refresh.js';
import type { RunnerAccountVendor } from './types.js';

export class QuotaRefreshCoordinator {
  constructor(private readonly context: RefreshAccountQuotaContext) {}

  refreshAccountQuota(
    vendor: RunnerAccountVendor,
    accountId: string,
  ): Promise<AccountQuotaRefreshResult> {
    return refreshRunnerAccountQuota(this.context, vendor, accountId);
  }
}
