import {
  ACCOUNT_CHANGE_ERRORS,
  type AccountVendor,
  type MachineAccountUsage,
  parseStoredCapabilities,
} from '@cairn/shared';
import { and, eq, isNull } from 'drizzle-orm';
import { machine } from '../../db/schema.js';
import { HttpError } from '../../lib/errors.js';
import type { AppContext } from '../../system/context.js';
import {
  requestRunnerAccountChange,
  requireAccountChangeRunner,
} from './runner-account-changes.js';

export interface MachineAccountQuotaRefreshResult {
  readonly ok: boolean;
  readonly retainedCache: boolean;
  readonly errorCode?: 'rate_limited' | 'timeout' | 'probe_failed';
  readonly detail?: string;
  readonly usage?: MachineAccountUsage;
}

const inFlightByHub = new WeakMap<object, Map<string, Promise<MachineAccountQuotaRefreshResult>>>();

function inFlightMapFor(hub: object): Map<string, Promise<MachineAccountQuotaRefreshResult>> {
  let map = inFlightByHub.get(hub);
  if (map === undefined) {
    map = new Map();
    inFlightByHub.set(hub, map);
  }
  return map;
}

function readCachedUsage(
  ctx: AppContext,
  teamId: string,
  machineId: string,
  vendor: AccountVendor,
  accountId: string,
): MachineAccountUsage | undefined {
  const row = ctx.db
    .select({ capabilities: machine.capabilities })
    .from(machine)
    .where(and(eq(machine.id, machineId), eq(machine.teamId, teamId), isNull(machine.retiredAt)))
    .get();
  if (!row) return undefined;
  const caps = parseStoredCapabilities(row.capabilities);
  const slot = caps?.accounts?.[vendor];
  return slot?.accounts.find((entry) => entry.id === accountId)?.usage;
}

export async function refreshMachineVendorAccountQuota(
  ctx: AppContext,
  input: {
    readonly teamId: string;
    readonly machineId: string;
    readonly vendor: AccountVendor;
    readonly accountId: string;
  },
): Promise<MachineAccountQuotaRefreshResult> {
  const row = requireAccountChangeRunner(ctx, {
    teamId: input.teamId,
    machineId: input.machineId,
    serverHostMessage: 'Per-account quota refresh is only available on connected runner computers.',
    serverHostErrorCode: ACCOUNT_CHANGE_ERRORS.quotaProbeFailed,
    outdatedMessage: 'Update Cairn on this runner before refreshing account quota.',
  });

  const inFlight = inFlightMapFor(ctx.machineHub);
  const key = `${input.teamId}:${input.machineId}:${input.vendor}:${input.accountId}`;
  const active = inFlight.get(key);
  if (active !== undefined) return active;

  const task = (async (): Promise<MachineAccountQuotaRefreshResult> => {
    const outcome = await requestRunnerAccountChange(ctx.machineHub, row.id, {
      type: 'machine.account.refresh_quota',
      vendor: input.vendor,
      accountId: input.accountId,
    });
    if (outcome.status === 'offline') {
      throw new HttpError(503, 'This computer is offline.');
    }
    const usage = readCachedUsage(
      ctx,
      input.teamId,
      input.machineId,
      input.vendor,
      input.accountId,
    );
    if (outcome.status === 'unconfirmed') {
      return {
        ok: false,
        retainedCache: usage !== undefined,
        errorCode: 'timeout',
        detail: 'The runner did not confirm the quota refresh.',
        ...(usage !== undefined ? { usage } : {}),
      };
    }
    if (outcome.status === 'refused') {
      if (outcome.refusal === 'not-applied') {
        throw new HttpError(404, outcome.detail, ACCOUNT_CHANGE_ERRORS.notApplied);
      }
      const errorCode =
        outcome.refusal === 'quota-rate-limited'
          ? 'rate_limited'
          : outcome.refusal === 'quota-timeout'
            ? 'timeout'
            : 'probe_failed';
      return {
        ok: false,
        retainedCache: usage !== undefined,
        errorCode,
        detail: outcome.detail,
        ...(usage !== undefined ? { usage } : {}),
      };
    }
    return {
      ok: true,
      retainedCache: false,
      ...(usage !== undefined ? { usage } : {}),
    };
  })();

  inFlight.set(key, task);
  try {
    return await task;
  } finally {
    if (inFlight.get(key) === task) {
      inFlight.delete(key);
    }
  }
}
