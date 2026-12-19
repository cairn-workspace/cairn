import {
  type AccountVendor,
  activeQuotaHoldUntil,
  type MachineAccountEntry,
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
  const group = quotaGroupOfModel(scope.vendor, scope.model);
  if (activeQuotaHoldUntil(entry, 'cooldownUntil', group, now) !== undefined) return false;
  if (entry.state !== 'signed-in' && !limitedStateElapsed(entry, scope, now)) return false;
  if (activeQuotaHoldUntil(entry, 'limitedUntil', group, now) !== undefined) return false;
  return !hasExhaustedQuotaWindowFor(entry, scope, now);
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
  for (let offset = 0; offset < list.length; offset += 1) {
    const candidate = list[(startIdx + offset) % list.length];
    if (candidate === undefined) continue;
    if (isRunnerVendorAccountSwitchDestination(candidate, now, scope, fromAccountId)) {
      return candidate;
    }
  }
  return null;
}
