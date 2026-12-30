import type {
  MachineAccountEntry,
  MachineAccountUsage,
  RunnerAccountChangeRefusal,
} from '@cairn/shared';
import type {
  AccountSnapshotOptions,
  RunnerAccountVendor,
  StoredAccountMeta,
  UsageProbeOutcome,
} from './types.js';

export interface AccountQuotaRefreshResult {
  readonly ok: boolean;
  readonly retainedCache: boolean;
  readonly errorCode?: 'rate_limited' | 'timeout' | 'probe_failed';
  readonly detail?: string;
  readonly usage?: MachineAccountUsage;
}

export class AccountQuotaRefreshRefusalError extends Error {
  readonly refusal: RunnerAccountChangeRefusal;

  constructor(refusal: RunnerAccountChangeRefusal, message: string) {
    super(message);
    this.name = 'AccountQuotaRefreshRefusalError';
    this.refusal = refusal;
  }
}

export interface RefreshAccountQuotaContext {
  readonly owner: object;
  getAccount(vendor: RunnerAccountVendor, accountId: string): StoredAccountMeta | undefined;
  probeAccount(
    vendor: RunnerAccountVendor,
    meta: StoredAccountMeta,
    installation?: unknown,
    prefetchedAuth?: unknown,
    options?: AccountSnapshotOptions,
  ): Promise<MachineAccountEntry>;
  patchAccount(
    vendor: RunnerAccountVendor,
    accountId: string,
    updater: (entry: MachineAccountEntry) => MachineAccountEntry,
  ): void;
  notifyObserved(): void;
}

const inFlightByOwner = new WeakMap<object, Map<string, Promise<AccountQuotaRefreshResult>>>();

function inFlightMapFor(owner: object): Map<string, Promise<AccountQuotaRefreshResult>> {
  let map = inFlightByOwner.get(owner);
  if (map === undefined) {
    map = new Map();
    inFlightByOwner.set(owner, map);
  }
  return map;
}

export function refreshRunnerAccountQuota(
  ctx: RefreshAccountQuotaContext,
  vendor: RunnerAccountVendor,
  accountId: string,
): Promise<AccountQuotaRefreshResult> {
  const inFlight = inFlightMapFor(ctx.owner);
  const key = `${vendor}:${accountId}`;
  const active = inFlight.get(key);
  if (active !== undefined) return active;

  const task = (async (): Promise<AccountQuotaRefreshResult> => {
    const meta = ctx.getAccount(vendor, accountId);
    if (meta === undefined) {
      throw new AccountQuotaRefreshRefusalError(
        'not-applied',
        `Account ${accountId} was not found for ${vendor}.`,
      );
    }
    let outcome: UsageProbeOutcome | undefined;
    const entry = await ctx.probeAccount(vendor, meta, undefined, undefined, {
      forceRefresh: true,
      manualRefresh: true,
      onUsageOutcome: (next) => {
        outcome = next;
      },
    });
    ctx.patchAccount(vendor, meta.id, () => entry);
    ctx.notifyObserved();
    if (outcome !== undefined && !outcome.ok) {
      return {
        ok: false,
        retainedCache: entry.usage !== undefined,
        errorCode: outcome.errorCode ?? 'probe_failed',
        ...(outcome.detail !== undefined ? { detail: outcome.detail } : {}),
        ...(entry.usage !== undefined ? { usage: entry.usage } : {}),
      };
    }
    return {
      ok: true,
      retainedCache: false,
      ...(entry.usage !== undefined ? { usage: entry.usage } : {}),
    };
  })();

  inFlight.set(key, task);
  return task.finally(() => {
    if (inFlight.get(key) === task) {
      inFlight.delete(key);
    }
  });
}

export function refusalForQuotaRefreshResult(
  result: AccountQuotaRefreshResult,
): RunnerAccountChangeRefusal {
  if (result.errorCode === 'rate_limited') return 'quota-rate-limited';
  if (result.errorCode === 'timeout') return 'quota-timeout';
  return 'quota-probe-failed';
}
