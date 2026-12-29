import {
  accountVendorOfHarnessRuntime,
  activeQuotaHoldUntil,
  everyQuotaGroupHeld,
  HARNESS_AUTO_UPDATE_DISABLE_ENV,
  type MachineAccountEntry,
  type MachineAccountsCapabilities,
} from '@cairn/shared';
import {
  CLAUDE_STRIPPED_ENV_KEYS,
  CODEBUDDY_STRIPPED_ENV_KEYS,
  isRunnerAccountVendor,
  type RunnerAccountVendor,
  type StoredAccountMeta,
} from '../runner-accounts.js';

export interface HelperAccountManagerLike {
  activeAccountId(vendor: RunnerAccountVendor): string | null;
  listVendorAccounts(vendor: RunnerAccountVendor): readonly StoredAccountMeta[];
  cachedSnapshot(): MachineAccountsCapabilities;
  resolveLaunchEnv(
    vendor: RunnerAccountVendor,
    explicitAccountId?: string,
  ): { accountId: string; env: Record<string, string> } | null;
}

function hasUnexpiredExhaustedWindow(entry: MachineAccountEntry, now: number): boolean {
  for (const w of entry.usage?.windows ?? []) {
    if (w.usedPercent < 100) continue;
    if (w.resetsAt === undefined) return true;
    const resetMs = Date.parse(w.resetsAt);
    if (!Number.isFinite(resetMs) || resetMs > now) return true;
  }
  return false;
}

function hasElapsedExhaustedWindow(entry: MachineAccountEntry, now: number): boolean {
  return (entry.usage?.windows ?? []).some((w) => {
    if (w.usedPercent < 100 || w.resetsAt === undefined) return false;
    const resetMs = Date.parse(w.resetsAt);
    return Number.isFinite(resetMs) && resetMs <= now;
  });
}

function isStoredAccountUsableForHelper(
  meta: StoredAccountMeta,
  entry: MachineAccountEntry | undefined,
  now: number,
): boolean {
  if (meta.paused || meta.suspended !== undefined) return false;
  if (typeof meta.limitedUntil === 'number' && meta.limitedUntil > now) return false;
  if (typeof meta.cooldownUntil === 'number' && meta.cooldownUntil > now) return false;
  if (everyQuotaGroupHeld(meta, now)) return false;
  if (entry === undefined) return true;
  if (entry.paused) return false;
  if (entry.state === 'signed-out' || entry.state === 'expired' || entry.state === 'suspended') {
    return false;
  }
  if (
    activeQuotaHoldUntil(entry, 'limitedUntil', null, now) !== undefined ||
    activeQuotaHoldUntil(entry, 'cooldownUntil', null, now) !== undefined
  ) {
    return false;
  }
  const hasExhausted = hasUnexpiredExhaustedWindow(entry, now);
  if (hasExhausted) return false;
  if (entry.state === 'limited' && !hasElapsedExhaustedWindow(entry, now)) return false;
  return true;
}

function baseHelperLaunchEnv(vendor: RunnerAccountVendor): Record<string, string> {
  const env: Record<string, string> = { ...HARNESS_AUTO_UPDATE_DISABLE_ENV };
  if (vendor === 'claude') {
    for (const key of CLAUDE_STRIPPED_ENV_KEYS) {
      env[key] = '';
    }
  } else if (vendor === 'codebuddy') {
    for (const key of CODEBUDDY_STRIPPED_ENV_KEYS) {
      env[key] = '';
    }
  } else if (vendor === 'opencode') {
    env.OPENCODE_AUTH_CONTENT = '';
  } else if (vendor === 'antigravity') {
    env.AGY_CLI_FORCE_FILE_TOKEN_STORAGE = '1';
  }
  return env;
}

/**
 * Resolve isolated account launch env for a Helper session.
 * Under same-vendor and usability preconditions, the Helper inherits the parent Worker's
 * accountId; otherwise it falls back to the runner's healthy active/ordered account for
 * the Helper's own vendor.
 */
export function resolveHelperRuntimeEnv(input: {
  readonly accounts: HelperAccountManagerLike;
  readonly helperRuntime: string;
  readonly parentRuntime?: string | undefined;
  readonly parentAccountId?: string | undefined;
  readonly now?: number | undefined;
}): { readonly accountId: string; readonly env: Record<string, string> } | undefined {
  const helperVendor = accountVendorOfHarnessRuntime(input.helperRuntime);
  if (helperVendor === null || !isRunnerAccountVendor(helperVendor)) {
    return undefined;
  }
  const now = input.now ?? Date.now();
  const stored = input.accounts.listVendorAccounts(helperVendor);
  const snapshotEntries = input.accounts.cachedSnapshot()[helperVendor]?.accounts ?? [];
  const entryById = new Map(snapshotEntries.map((entry) => [entry.id, entry]));

  const isUsable = (accountId: string): boolean => {
    const meta = stored.find((m) => m.id === accountId);
    if (meta === undefined) return false;
    return isStoredAccountUsableForHelper(meta, entryById.get(accountId), now);
  };

  const parentVendor =
    input.parentRuntime !== undefined ? accountVendorOfHarnessRuntime(input.parentRuntime) : null;
  const trimmedParentAccountId = input.parentAccountId?.trim() || undefined;

  let chosenAccountId: string | undefined;
  if (
    parentVendor === helperVendor &&
    trimmedParentAccountId !== undefined &&
    isUsable(trimmedParentAccountId)
  ) {
    chosenAccountId = trimmedParentAccountId;
  } else {
    const activeId = input.accounts.activeAccountId(helperVendor);
    if (activeId !== null && isUsable(activeId)) {
      chosenAccountId = activeId;
    } else {
      chosenAccountId = stored.find((meta) => isUsable(meta.id))?.id;
    }
  }

  const launch =
    chosenAccountId !== undefined
      ? input.accounts.resolveLaunchEnv(helperVendor, chosenAccountId)
      : input.accounts.resolveLaunchEnv(helperVendor);
  if (launch === null) return undefined;

  const env = baseHelperLaunchEnv(helperVendor);
  Object.assign(env, launch.env);
  if (helperVendor === 'antigravity') {
    env.AGY_CLI_FORCE_FILE_TOKEN_STORAGE = '1';
  }
  return {
    accountId: launch.accountId,
    env,
  };
}
