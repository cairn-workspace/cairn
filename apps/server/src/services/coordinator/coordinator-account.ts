import { existsSync } from 'node:fs';
import { accountDirFor, accountEnvFor } from '@cairn/oar-runtime';
import {
  type AccountVendor,
  accountVendorOfHarnessRuntime,
  activeQuotaHoldUntil,
  type HarnessRuntime,
  type MachineAccountEntry,
  OAR_RUNNER_ACCOUNT_VENDORS,
  type OarRunnerAccountVendor,
  parseStoredCapabilities,
  quotaGroupOfModel,
  quotaWindowMetersModel,
  SSE_EVENT_TYPES,
} from '@cairn/shared';
import { and, eq, isNull } from 'drizzle-orm';
import type { Db } from '../../db/client.js';
import { machine } from '../../db/schema.js';
import { nowMs } from '../../lib/ids.js';
import {
  type AccountQuotaScope,
  isRunnerVendorAccountQuotaBlocked,
  isRunnerVendorAccountUsable,
  resolveNextRunnerVendorAccount,
} from '../machines/runner-account-eligibility.js';
import type { AccountSwitchHost } from '../providers/account-switch-effects.js';

type MachineRow = typeof machine.$inferSelect;

export interface CoordinatorAccountSelectionSelected {
  readonly kind: 'selected';
  readonly machineId: string;
  readonly vendor: AccountVendor;
  readonly account: MachineAccountEntry;
  readonly activeAccountId: string | null;
  readonly env: Readonly<Record<string, string>>;
  readonly missingAccountDir?: string;
}

export type CoordinatorAccountSelection =
  | { readonly kind: 'unmanaged' }
  | CoordinatorAccountSelectionSelected
  | {
      readonly kind: 'exhausted';
      readonly machineId: string;
      readonly vendor: AccountVendor;
      readonly retryAt: number | null;
      readonly pausedAlternatives: boolean;
    };

export function localMachineRow(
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

export function earliestResumeAt(
  accounts: readonly MachineAccountEntry[],
  now: number,
  scope: AccountQuotaScope,
  activeAccountId: string | null,
): number | null {
  let earliest: number | null = null;
  for (const entry of accounts) {
    if (
      (entry.paused && entry.id !== activeAccountId) ||
      entry.state === 'signed-out' ||
      entry.state === 'expired'
    )
      continue;
    const times: number[] = [];
    const group = quotaGroupOfModel(scope.vendor, scope.model);
    for (const kind of ['limitedUntil', 'cooldownUntil'] as const) {
      const held = activeQuotaHoldUntil(entry, kind, group, now);
      if (held !== undefined) times.push(held);
    }
    for (const window of entry.usage?.windows ?? []) {
      if (window.usedPercent < 100 || window.resetsAt === undefined) continue;
      if (!quotaWindowMetersModel(scope.vendor, window, scope.model)) continue;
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
  accountsHome: string | undefined,
  vendor: AccountVendor,
  account: MachineAccountEntry,
): { readonly env: Record<string, string>; readonly missingAccountDir?: string } {
  if (!isRunnerAccountVendor(vendor) || account.hostLogin === true) return { env: {} };
  if (accountsHome === undefined) return { env: {}, missingAccountDir: '(home not configured)' };
  const dir = accountDirFor(accountsHome, vendor, account.id);
  if (!existsSync(dir)) return { env: {}, missingAccountDir: dir };
  return { env: accountEnvFor(accountsHome, vendor, account.id) };
}

export function assertCoordinatorAccountLaunchEnv(
  selection: CoordinatorAccountSelection,
): Readonly<Record<string, string>> | undefined {
  if (selection.kind !== 'selected') return undefined;
  if (selection.missingAccountDir !== undefined) {
    throw new Error(
      `Isolated account directory missing for ${selection.vendor}/${selection.account.id} at ${selection.missingAccountDir}; refusing to fall back to host credentials`,
    );
  }
  return selection.env;
}

function isCoordinatorLaunchable(
  entry: MachineAccountEntry,
  now: number,
  scope: AccountQuotaScope,
): boolean {
  return (
    isRunnerVendorAccountUsable(entry, now, scope) ||
    (entry.state === 'unknown' && !isRunnerVendorAccountQuotaBlocked(entry, now, scope))
  );
}

export function selectCoordinatorAccount(
  deps: { readonly db: Db; readonly homeDir: string | undefined },
  input: {
    readonly teamId: string;
    readonly runtime: HarnessRuntime;
    readonly model?: string | undefined;
    readonly now?: number;
  },
): CoordinatorAccountSelection {
  const vendor = accountVendorOfHarnessRuntime(input.runtime);
  if (vendor === null) return { kind: 'unmanaged' };
  const row = localMachineRow(deps.db, input.teamId, vendor);
  const pool = parseStoredCapabilities(row?.capabilities)?.accounts?.[vendor];
  if (row === undefined || pool === undefined || pool.accounts.length === 0) {
    return { kind: 'unmanaged' };
  }
  const now = input.now ?? nowMs();
  const scope: AccountQuotaScope = { vendor, model: input.model };
  const active = pool.accounts.find((entry) => entry.id === pool.activeAccountId);
  const account =
    active !== undefined && isCoordinatorLaunchable(active, now, scope)
      ? active
      : resolveNextRunnerVendorAccount(pool, active?.id ?? '', now, scope);
  if (account === null) {
    if (!pool.accounts.some((entry) => isRunnerVendorAccountQuotaBlocked(entry, now, scope))) {
      return { kind: 'unmanaged' };
    }
    return {
      kind: 'exhausted',
      machineId: row.id,
      vendor,
      retryAt: earliestResumeAt(pool.accounts, now, scope, pool.activeAccountId),
      pausedAlternatives: pool.accounts.some(
        (entry) =>
          entry.paused && entry.id !== active?.id && isRunnerVendorAccountUsable(entry, now, scope),
      ),
    };
  }
  const resolvedEnv = accountLaunchEnv(deps.homeDir, vendor, account);
  return {
    kind: 'selected',
    machineId: row.id,
    vendor,
    account,
    activeAccountId: pool.activeAccountId,
    env: resolvedEnv.env,
    ...(resolvedEnv.missingAccountDir !== undefined
      ? { missingAccountDir: resolvedEnv.missingAccountDir }
      : {}),
  };
}

export function activateCoordinatorAccount(
  ctx: AccountSwitchHost,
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
    type: SSE_EVENT_TYPES.machinePresence,
    machineId: row.id,
    online: row.online,
    facets: ['accounts'],
  }));
}
