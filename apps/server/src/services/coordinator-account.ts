import { existsSync } from 'node:fs';
import { accountDirFor, accountEnvFor } from '@cairn/oar-runtime';
import {
  type AccountVendor,
  accountVendorOfHarnessRuntime,
  type HarnessRuntime,
  type MachineAccountEntry,
  OAR_RUNNER_ACCOUNT_VENDORS,
  type OarRunnerAccountVendor,
  parseStoredCapabilities,
} from '@cairn/shared';
import { and, eq, isNull } from 'drizzle-orm';
import type { AppContext } from '../context.js';
import type { Db } from '../db/client.js';
import { machine } from '../db/schema.js';
import { nowMs } from '../lib/ids.js';
import {
  isRunnerVendorAccountEligible,
  isTeamAutomaticAccountSwitchingEnabled,
  resolveNextRunnerVendorAccount,
  retireRunnerAccountOnQuota,
  writeCoordinatorAccountSwitchedNotice,
} from './automatic-account-switch.js';
import { machineRowDisplayName } from './machine-display.js';

type MachineRow = typeof machine.$inferSelect;

export interface CoordinatorAccountSelectionSelected {
  readonly kind: 'selected';
  readonly machineId: string;
  readonly vendor: AccountVendor;
  readonly account: MachineAccountEntry;
  readonly activeAccountId: string | null;
  readonly env: Readonly<Record<string, string>>;
}

export type CoordinatorAccountSelection =
  | { readonly kind: 'unmanaged' }
  | CoordinatorAccountSelectionSelected
  | {
      readonly kind: 'exhausted';
      readonly machineId: string;
      readonly vendor: AccountVendor;
      readonly retryAt: number | null;
    };

function localMachineRow(
  db: Pick<Db, 'select'>,
  teamId: string,
  vendor: AccountVendor,
): MachineRow | undefined {
  return db
    .select()
    .from(machine)
    .where(and(eq(machine.teamId, teamId), eq(machine.kind, 'local'), isNull(machine.retiredAt)))
    .all()
    .find(
      (row) =>
        (parseStoredCapabilities(row.capabilities)?.accounts?.[vendor]?.accounts.length ?? 0) > 0,
    );
}

function earliestResumeAt(accounts: readonly MachineAccountEntry[], now: number): number | null {
  let earliest: number | null = null;
  for (const entry of accounts) {
    if (entry.paused || entry.state === 'signed-out' || entry.state === 'expired') continue;
    const times: number[] = [];
    if (typeof entry.limitedUntil === 'number' && entry.limitedUntil > now) {
      times.push(entry.limitedUntil);
    }
    if (typeof entry.cooldownUntil === 'number' && entry.cooldownUntil > now) {
      times.push(entry.cooldownUntil);
    }
    for (const window of entry.usage?.windows ?? []) {
      if (window.usedPercent < 100 || window.resetsAt === undefined) continue;
      const resetMs = Date.parse(window.resetsAt);
      if (Number.isFinite(resetMs) && resetMs > now) times.push(resetMs);
    }
    if (times.length === 0) continue;
    const at = Math.max(...times);
    earliest = earliest === null ? at : Math.min(earliest, at);
  }
  return earliest;
}

function isRunnerAccountVendor(vendor: AccountVendor): vendor is OarRunnerAccountVendor {
  return (OAR_RUNNER_ACCOUNT_VENDORS as readonly string[]).includes(vendor);
}

function accountLaunchEnv(
  dataDir: string | undefined,
  vendor: AccountVendor,
  accountId: string,
): Record<string, string> {
  if (dataDir === undefined || !isRunnerAccountVendor(vendor)) return {};
  if (!existsSync(accountDirFor(dataDir, vendor, accountId))) return {};
  return accountEnvFor(dataDir, vendor, accountId);
}

export function selectCoordinatorAccount(
  deps: { readonly db: Db; readonly dataDir?: string },
  input: { readonly teamId: string; readonly runtime: HarnessRuntime; readonly now?: number },
): CoordinatorAccountSelection {
  const vendor = accountVendorOfHarnessRuntime(input.runtime);
  if (vendor === null) return { kind: 'unmanaged' };
  const row = localMachineRow(deps.db, input.teamId, vendor);
  const pool = parseStoredCapabilities(row?.capabilities)?.accounts?.[vendor];
  if (row === undefined || pool === undefined || pool.accounts.length === 0) {
    return { kind: 'unmanaged' };
  }
  const now = input.now ?? nowMs();
  const active = pool.accounts.find((entry) => entry.id === pool.activeAccountId);
  const account =
    active !== undefined && isRunnerVendorAccountEligible(active, now)
      ? active
      : resolveNextRunnerVendorAccount(pool, active?.id ?? '', now);
  if (account === null) {
    return {
      kind: 'exhausted',
      machineId: row.id,
      vendor,
      retryAt: earliestResumeAt(pool.accounts, now),
    };
  }
  return {
    kind: 'selected',
    machineId: row.id,
    vendor,
    account,
    activeAccountId: pool.activeAccountId,
    env: accountLaunchEnv(deps.dataDir, vendor, account.id),
  };
}

export type CoordinatorQuotaSettlement =
  | { readonly kind: 'switched'; readonly toAccountId: string }
  | { readonly kind: 'exhausted'; readonly retryAt: number | null };

export function settleCoordinatorQuotaFailure(
  ctx: Pick<AppContext, 'db' | 'hub' | 'user'> & {
    machineHub: Pick<AppContext['machineHub'], 'sendToMachine'>;
    logger?: Pick<NonNullable<AppContext['logger']>, 'warn'>;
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

export function activateCoordinatorAccount(
  ctx: Pick<AppContext, 'db' | 'hub'> & {
    machineHub: Pick<AppContext['machineHub'], 'sendToMachine'>;
  },
  input: { readonly teamId: string; readonly selection: CoordinatorAccountSelectionSelected },
): void {
  const { selection } = input;
  if (selection.account.id === selection.activeAccountId) return;
  const row = localMachineRow(ctx.db, input.teamId, selection.vendor);
  const caps = parseStoredCapabilities(row?.capabilities);
  const pool = caps?.accounts?.[selection.vendor];
  if (row === undefined || caps === null || caps === undefined || pool === undefined) return;
  const sent = ctx.machineHub.sendToMachine(row.id, {
    type: 'machine.account.set_active',
    vendor: selection.vendor,
    accountId: selection.account.id,
  });
  if (!sent) return;
  ctx.db
    .update(machine)
    .set({
      capabilities: {
        ...caps,
        accounts: {
          ...caps.accounts,
          [selection.vendor]: { ...pool, activeAccountId: selection.account.id },
        },
      },
    })
    .where(eq(machine.id, row.id))
    .run();
  ctx.hub.publish(input.teamId, () => ({
    type: 'machine_presence',
    machineId: row.id,
    online: row.online,
    facets: ['accounts'],
  }));
}
