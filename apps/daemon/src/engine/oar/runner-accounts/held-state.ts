import type { AccountState } from '@cairn/shared';
import type { StoredAccountMeta } from './types.js';

function installationAnswered(installation: unknown): boolean {
  if (typeof installation !== 'object' || installation === null) return false;
  const { kind, code } = installation as { kind?: unknown; code?: unknown };
  return kind !== 'available' && code !== 'readiness_failed';
}

export function heldAccountState(input: {
  readonly probed: AccountState;
  readonly previous: AccountState | undefined;
  readonly meta: StoredAccountMeta | undefined;
  readonly installation: unknown;
  readonly disableHostProbes: boolean;
}): AccountState | null {
  if (input.probed !== 'unknown' || input.disableHostProbes) return null;
  if (installationAnswered(input.installation)) return null;
  const last = input.previous ?? (input.meta?.lastIdentity !== undefined ? 'signed-in' : undefined);
  return last === 'signed-in' || last === 'limited' ? last : null;
}
