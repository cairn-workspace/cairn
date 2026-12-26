import {
  type AccountVendor,
  activeQuotaHoldUntil,
  type MachineAccountEntry,
  type MachineCapabilities,
  type MachineVendorAccounts,
  quotaGroupOfModel,
  quotaWindowMetersModel,
} from '@cairn/shared';

export interface AccountQuotaScope {
  readonly vendor: AccountVendor;
  readonly model?: string | undefined;
}

function hasExhaustedQuotaWindowFor(
  entry: MachineAccountEntry,
  scope: AccountQuotaScope,
  now: number,
): boolean {
  for (const w of entry.usage?.windows ?? []) {
    if (w.usedPercent < 100) continue;
    if (!quotaWindowMetersModel(scope.vendor, w, scope.model)) continue;
    if (w.resetsAt === undefined) return true;
    const resetMs = Date.parse(w.resetsAt);
    if (!Number.isFinite(resetMs) || resetMs > now) return true;
  }
  return false;
}

function hasElapsedQuotaWindowFor(
  entry: MachineAccountEntry,
  scope: AccountQuotaScope,
  now: number,
): boolean {
  return (entry.usage?.windows ?? []).some((w) => {
    if (w.usedPercent < 100 || w.resetsAt === undefined) return false;
    if (!quotaWindowMetersModel(scope.vendor, w, scope.model)) return false;
    const resetMs = Date.parse(w.resetsAt);
    return Number.isFinite(resetMs) && resetMs <= now;
  });
}

function limitedStateElapsed(
  entry: MachineAccountEntry,
  scope: AccountQuotaScope,
  now: number,
): boolean {
  return (
    entry.state === 'limited' &&
    !hasExhaustedQuotaWindowFor(entry, scope, now) &&
    hasElapsedQuotaWindowFor(entry, scope, now)
  );
}

export function isRunnerVendorAccountQuotaBlocked(
  entry: MachineAccountEntry,
  now: number,
  scope: AccountQuotaScope,
): boolean {
  const group = quotaGroupOfModel(scope.vendor, scope.model);
  return (
    activeQuotaHoldUntil(entry, 'cooldownUntil', group, now) !== undefined ||
    activeQuotaHoldUntil(entry, 'limitedUntil', group, now) !== undefined ||
    hasExhaustedQuotaWindowFor(entry, scope, now) ||
    (entry.state === 'limited' && !limitedStateElapsed(entry, scope, now))
  );
}

export function isRunnerVendorAccountUsable(
  entry: MachineAccountEntry,
  now: number,
  scope: AccountQuotaScope,
): boolean {
  if (isRunnerVendorAccountQuotaBlocked(entry, now, scope)) return false;
  return entry.state === 'signed-in' || limitedStateElapsed(entry, scope, now);
}

export function isRunnerVendorAccountSwitchDestination(
  entry: MachineAccountEntry,
  now: number,
  scope: AccountQuotaScope,
  excludeAccountId?: string,
): boolean {
  if (excludeAccountId !== undefined && entry.id === excludeAccountId) return false;
  if (entry.paused) return false;
  return isRunnerVendorAccountUsable(entry, now, scope);
}

const NEARLY_USED_UP_PERCENT = 90;

function hasQuotaToSpare(
  entry: MachineAccountEntry,
  now: number,
  scope: AccountQuotaScope,
): boolean {
  return !(entry.usage?.windows ?? []).some((w) => {
    if (w.usedPercent < NEARLY_USED_UP_PERCENT) return false;
    if (!quotaWindowMetersModel(scope.vendor, w, scope.model)) return false;
    const resetMs = w.resetsAt === undefined ? Number.NaN : Date.parse(w.resetsAt);
    return !Number.isFinite(resetMs) || resetMs > now;
  });
}

export function chooseRunnerVendorAccount(
  vendorAccounts: MachineVendorAccounts,
  input: {
    readonly boundAccountId?: string | undefined;
    readonly now: number;
    readonly scope: AccountQuotaScope;
    readonly isUsable?: typeof isRunnerVendorAccountUsable;
  },
): MachineAccountEntry | null {
  const { now, scope } = input;
  const isUsable = input.isUsable ?? isRunnerVendorAccountUsable;
  const usableEntry = (id: string | null | undefined) =>
    vendorAccounts.accounts.find((entry) => entry.id === id && isUsable(entry, now, scope));
  const bound = usableEntry(input.boundAccountId);
  if (bound !== undefined && !bound.paused) return bound;
  const active = usableEntry(vendorAccounts.activeAccountId);
  if (active !== undefined && hasQuotaToSpare(active, now, scope)) return active;
  const next = resolveNextRunnerVendorAccount(
    vendorAccounts,
    vendorAccounts.activeAccountId ?? '',
    now,
    scope,
  );
  if (active === undefined) return next;
  return next !== null && hasQuotaToSpare(next, now, scope) ? next : active;
}

export function resolveNextRunnerVendorAccount(
  vendorAccounts: MachineVendorAccounts | undefined,
  fromAccountId: string,
  now: number,
  scope: AccountQuotaScope,
): MachineAccountEntry | null {
  if (!vendorAccounts || vendorAccounts.accounts.length === 0) return null;
  const list = vendorAccounts.accounts;
  const fromIdx = list.findIndex((a) => a.id === fromAccountId);
  const startIdx = (fromIdx + 1) % list.length;
  let nearlyUsedUp: MachineAccountEntry | null = null;
  for (let offset = 0; offset < list.length; offset += 1) {
    const candidate = list[(startIdx + offset) % list.length];
    if (candidate === undefined) continue;
    if (isRunnerVendorAccountSwitchDestination(candidate, now, scope, fromAccountId)) {
      if (hasQuotaToSpare(candidate, now, scope)) return candidate;
      nearlyUsedUp ??= candidate;
    }
  }
  return nearlyUsedUp;
}

export function runnerHasUsableVendorAccount(
  accountsMap: MachineCapabilities['accounts'] | undefined,
  vendor: AccountVendor,
  options: {
    readonly switchesAccounts: boolean;
    readonly model?: string | undefined;
    readonly now: number;
  },
): boolean | null {
  if (accountsMap === undefined) return null;
  const vendorState = accountsMap[vendor];
  if (vendorState === undefined) return null;
  const scope: AccountQuotaScope = { vendor, model: options.model };
  if (
    options.switchesAccounts &&
    chooseRunnerVendorAccount(vendorState, { now: options.now, scope }) !== null
  ) {
    return true;
  }
  const active = vendorState.accounts.find((entry) => entry.id === vendorState.activeAccountId);
  if (
    active === undefined ||
    (active.state !== 'signed-in' && active.state !== 'limited' && active.state !== 'suspended')
  ) {
    return false;
  }
  return isRunnerVendorAccountUsable(active, options.now, scope);
}
