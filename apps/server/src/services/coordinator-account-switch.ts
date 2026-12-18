import {
  accountVendorOfHarnessRuntime,
  type HarnessRuntime,
  parseStoredCapabilities,
  type UserRecord,
} from '@cairn/shared';
import type { Logger } from 'pino';
import { nowMs } from '../lib/ids.js';
import {
  type AccountSwitchHost,
  isTeamAutomaticAccountSwitchingEnabled,
  retireRunnerAccountOnQuota,
  writeCoordinatorAccountSwitchedNotice,
} from './account-switch-effects.js';
import { earliestResumeAt, localMachineRow } from './coordinator-account.js';
import { machineRowDisplayName } from './machine-display.js';
import { resolveNextRunnerVendorAccount } from './runner-account-eligibility.js';

export type CoordinatorQuotaSettlement =
  | { readonly kind: 'switched'; readonly toAccountId: string }
  | { readonly kind: 'exhausted'; readonly retryAt: number | null };

export function settleCoordinatorQuotaFailure(
  ctx: AccountSwitchHost & {
    user: UserRecord;
    logger?: Pick<Logger, 'warn'>;
  },
  input: {
    readonly teamId: string;
    readonly runtime: HarnessRuntime;
    readonly fromAccountId: string;
    readonly resetsAt: number | null;
  },
): CoordinatorQuotaSettlement {
  const vendor = accountVendorOfHarnessRuntime(input.runtime);
  const row = vendor === null ? undefined : localMachineRow(ctx.db, input.teamId, vendor);
  const caps = parseStoredCapabilities(row?.capabilities);
  const pool = vendor === null ? undefined : caps?.accounts?.[vendor];
  if (vendor === null || row === undefined || pool === undefined) {
    return { kind: 'exhausted', retryAt: input.resetsAt };
  }
  const now = nowMs();
  if (!isTeamAutomaticAccountSwitchingEnabled(ctx, input.teamId)) {
    return { kind: 'exhausted', retryAt: input.resetsAt };
  }
  const nextAccount = resolveNextRunnerVendorAccount(pool, input.fromAccountId, now);
  const retired = retireRunnerAccountOnQuota(ctx, {
    machineRow: row,
    caps,
    vendor,
    fromAccountId: input.fromAccountId,
    nextAccount,
    resetsAt: input.resetsAt,
    now,
  });
  if (nextAccount === null || !retired) {
    const refreshed = parseStoredCapabilities(
      localMachineRow(ctx.db, input.teamId, vendor)?.capabilities,
    );
    return {
      kind: 'exhausted',
      retryAt: earliestResumeAt(refreshed?.accounts?.[vendor]?.accounts ?? [], now),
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
    });
  } catch (err) {
    ctx.logger?.warn({ err, machineId: row.id }, 'failed to write account_switched notice');
  }
  return { kind: 'switched', toAccountId: nextAccount.id };
}
