import type { MachineAccountEntry, MachineVendorAccounts } from '@cairn/shared';

function candidateHasExhaustedQuotaWindow(entry: MachineAccountEntry, now: number): boolean {
  const windows = entry.usage?.windows;
  if (!windows || windows.length === 0) return false;
  for (const w of windows) {
    if (w.usedPercent < 100) continue;
    if (w.resetsAt === undefined) return true;
    const resetMs = Date.parse(w.resetsAt);
    if (!Number.isFinite(resetMs) || resetMs > now) return true;
  }
  return false;
}

export function isRunnerVendorAccountEligible(
  entry: MachineAccountEntry,
  now: number,
  excludeAccountId?: string,
): boolean {
  if (excludeAccountId !== undefined && entry.id === excludeAccountId) return false;
  if (entry.paused) return false;
  if (typeof entry.cooldownUntil === 'number' && entry.cooldownUntil > now) return false;
  if (entry.state !== 'signed-in') return false;
  if (typeof entry.limitedUntil === 'number' && entry.limitedUntil > now) return false;
  if (candidateHasExhaustedQuotaWindow(entry, now)) return false;
  return true;
}

/**
 * Orca `next-account-resolution.ts`: walk the vendor's accounts on this runner in the owner's
 * configured order (starting after `fromAccountId` and wrapping in order) and pick the first
 * account that is not paused, not in cooldown, signed-in, and has available quota.
 */
export function resolveNextRunnerVendorAccount(
  vendorAccounts: MachineVendorAccounts | undefined,
  fromAccountId: string,
  now: number,
): MachineAccountEntry | null {
  if (!vendorAccounts || vendorAccounts.accounts.length === 0) return null;
  const list = vendorAccounts.accounts;
  const fromIdx = list.findIndex((a) => a.id === fromAccountId);
  const startIdx = (fromIdx + 1) % list.length;
  for (let offset = 0; offset < list.length; offset += 1) {
    const candidate = list[(startIdx + offset) % list.length];
    if (candidate === undefined) continue;
    if (isRunnerVendorAccountEligible(candidate, now, fromAccountId)) {
      return candidate;
    }
  }
  return null;
}
