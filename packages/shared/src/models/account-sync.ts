import type {
  MachineAccountEntry,
  MachineAccountsCapabilities,
  MachineCapabilities,
} from '../protocol/machine-capabilities.js';
import { type AccountVendor, accountIdentityKey } from './runner-accounts.js';

export const accountNeedsSignIn = (account: Pick<MachineAccountEntry, 'state'>) =>
  account.state === 'signed-out' || account.state === 'expired';

export function accountWithIdentity(
  accounts: MachineAccountsCapabilities | null | undefined,
  vendor: AccountVendor,
  identityKey: string,
): MachineAccountEntry | undefined {
  return accounts?.[vendor]?.accounts.find(
    (account) => accountIdentityKey(account) === identityKey,
  );
}

export type AccountSyncFit = 'has' | 'stale' | 'not-installed' | 'ready';

export function runnerRunsVendor(
  runner: Pick<MachineCapabilities, 'accounts' | 'runtimes'> | null | undefined,
  vendor: AccountVendor,
): boolean {
  if (runner?.accounts?.[vendor] === undefined) return false;
  const runtime = runner.runtimes?.find((entry) => entry.runtime === vendor);
  return runtime === undefined || runtime.installState === 'available';
}

export function accountSyncFit(
  runner: Pick<MachineCapabilities, 'accounts' | 'runtimes'> | null | undefined,
  vendor: AccountVendor,
  identityKey: string,
): AccountSyncFit {
  const held = accountWithIdentity(runner?.accounts, vendor, identityKey);
  if (held !== undefined && !accountNeedsSignIn(held)) return 'has';
  if (!runnerRunsVendor(runner, vendor)) return 'not-installed';
  return held === undefined ? 'ready' : 'stale';
}
