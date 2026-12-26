import {
  accountVendorOfHarnessRuntime,
  type HarnessRuntime,
  parseStoredCapabilities,
  type UserRecord,
} from '@cairn/shared';
import type { Logger } from 'pino';
import { nowMs } from '../../lib/ids.js';
import { machineRowDisplayName } from '../machines/machine-display.js';
import {
  isRunnerVendorAccountSwitchDestination,
  isRunnerVendorAccountUsable,
  resolveNextRunnerVendorAccount,
} from '../machines/runner-account-eligibility.js';
import {
  type AccountSwitchHost,
  isTeamAutomaticAccountSwitchingEnabled,
  retireRunnerAccountOnQuota,
  writeCoordinatorAccountSwitchedNotice,
} from '../providers/account-switch-effects.js';
import { earliestResumeAt, localMachineRow } from './coordinator-account.js';

export type CoordinatorQuotaSettlement =
  | { readonly kind: 'switched'; readonly toAccountId: string }
  | {
      readonly kind: 'exhausted';
      readonly retryAt: number | null;
      readonly pausedAlternatives: boolean;
    };

export function settleCoordinatorQuotaFailure(
  ctx: AccountSwitchHost & {
    user: UserRecord;
    logger?: Pick<Logger, 'warn'>;
  },
  input: {
    readonly teamId: string;
    readonly runtime: HarnessRuntime;
    readonly fromAccountId: string;
    readonly boundAccountId: string | undefined;
    readonly model: string | undefined;
    readonly resetsAt: number | null;
  },
): CoordinatorQuotaSettlement {
  const vendor = accountVendorOfHarnessRuntime(input.runtime);
  const row = vendor === null ? undefined : localMachineRow(ctx.db, input.teamId, vendor);
  const caps = parseStoredCapabilities(row?.capabilities);
  const pool = vendor === null ? undefined : caps?.accounts?.[vendor];
  if (vendor === null || row === undefined || pool === undefined) {
    return { kind: 'exhausted', retryAt: input.resetsAt, pausedAlternatives: false };
  }
  const now = nowMs();
  const scope = { vendor, model: input.model };
  if (!isTeamAutomaticAccountSwitchingEnabled(ctx, input.teamId)) {
    return { kind: 'exhausted', retryAt: input.resetsAt, pausedAlternatives: false };
  }
  const bound = pool.accounts.find((entry) => entry.id === input.boundAccountId);
  const nextAccount =
    bound !== undefined &&
    isRunnerVendorAccountSwitchDestination(bound, now, scope, input.fromAccountId)
      ? bound
      : resolveNextRunnerVendorAccount(pool, input.fromAccountId, now, scope);
  retireRunnerAccountOnQuota(ctx, {
    machineRow: row,
    caps,
    vendor,
    fromAccountId: input.fromAccountId,
    nextAccount,
    model: input.model,
    resetsAt: input.resetsAt,
    now,
  });
  if (nextAccount === null) {
    const refreshed = parseStoredCapabilities(
      localMachineRow(ctx.db, input.teamId, vendor)?.capabilities,
    );
    return {
      kind: 'exhausted',
      retryAt: earliestResumeAt(
        refreshed?.accounts?.[vendor]?.accounts ?? [],
        now,
        scope,
        refreshed?.accounts?.[vendor]?.activeAccountId ?? null,
      ),
      pausedAlternatives: (refreshed?.accounts?.[vendor]?.accounts ?? []).some(
        (entry) =>
          entry.paused &&
          entry.id !== input.fromAccountId &&
          isRunnerVendorAccountUsable(entry, now, scope),
      ),
    };
  }
  try {
    const fromLabel = pool.accounts.find((a) => a.id === input.fromAccountId)?.label;
    writeCoordinatorAccountSwitchedNotice(ctx, {
      teamId: input.teamId,
      machineId: row.id,
      machineName: machineRowDisplayName(row),
      vendor,
      fromLabel: fromLabel ?? input.fromAccountId,
      toLabel: nextAccount.label || nextAccount.id,
      automatic: true,
      moved: 0,
      fromAccountId: input.fromAccountId,
      machineRow: row,
      nextAccount,
    });
  } catch (err) {
    ctx.logger?.warn({ err, machineId: row.id }, 'failed to write account_switched notice');
  }
  return { kind: 'switched', toAccountId: nextAccount.id };
}
