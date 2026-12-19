import type { MachineAccountEntry, MachineAccountsCapabilities } from './machine-capabilities.js';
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

export function accountSyncFit(
  accounts: MachineAccountsCapabilities | null | undefined,
  vendor: AccountVendor,
  identityKey: string,
): AccountSyncFit {
  const held = accountWithIdentity(accounts, vendor, identityKey);
  if (held !== undefined && !accountNeedsSignIn(held)) return 'has';
  if (accounts?.[vendor] === undefined) return 'not-installed';
  return held === undefined ? 'ready' : 'stale';
}
