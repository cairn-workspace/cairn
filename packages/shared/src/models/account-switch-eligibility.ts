import type { QuotaGroup } from '../protocol/machine-capabilities.js';
import type { QuotaGroupHold, QuotaGroupHolds } from './account-limit-resets.js';
import {
  activeQuotaHoldUntil,
  MODEL_FAMILY_QUOTA_GROUPS,
  normalizeModelHoldKey,
  quotaGroupOfModel,
  quotaWindowMetersModel,
} from './account-quota-scope.js';
import { quotaRenewedSinceHold } from './quota-renewal.js';
import { type AccountVendor, accountVendorSignsInOncePerRunner } from './runner-accounts.js';

export interface AccountQuotaScope {
  readonly vendor: AccountVendor;
  readonly model?: string | undefined;
}

export interface AccountEligibilityUsageWindow {
  readonly id?: string | undefined;
  readonly name?: string | undefined;
  readonly durationMs?: number | undefined;
  readonly scope?:
    | { readonly kind?: string | undefined; readonly name?: string | undefined }
    | undefined;
  readonly usedPercent?: number | undefined;
  readonly resetsAt?: string | undefined;
}

export interface AccountEligibilityEntry {
  readonly id: string;
  readonly state?: string | undefined;
  readonly paused?: boolean | undefined;
  readonly limitedUntil?: number | undefined;
  readonly cooldownUntil?: number | undefined;
  readonly heldAt?: number | undefined;
  readonly groupHolds?:
    | {
        readonly gemini?: QuotaGroupHold | undefined;
        readonly '3p'?: QuotaGroupHold | undefined;
        readonly free?: QuotaGroupHold | undefined;
      }
    | undefined;
  readonly modelHolds?: Readonly<Record<string, QuotaGroupHold>> | undefined;
  readonly usage?:
    | {
        readonly windows?: readonly AccountEligibilityUsageWindow[] | undefined;
        readonly updatedAt?: number | undefined;
      }
    | null
    | undefined;
}

export type AccountSwitchUnavailableReason =
  | 'offline'
  | 'single-os-login'
  | 'no-other-account'
  | 'all-cooling-down'
  | 'all-paused'
  | 'all-paused-or-cooling'
  | 'all-unavailable';

export interface AccountSwitchAvailabilityCounts {
  readonly otherTotal: number;
  readonly eligible: number;
  readonly quotaBlocked: number;
  readonly paused: number;
  readonly unavailable: number;
}

export interface AccountSwitchAvailability<T extends AccountEligibilityEntry> {
  readonly eligibleSpares: T[];
  readonly unavailableReason: AccountSwitchUnavailableReason | null;
  readonly counts: AccountSwitchAvailabilityCounts;
}

function normalizeWindowScope(
  scope: AccountEligibilityUsageWindow['scope'],
): { kind: 'account' } | { kind: 'model' | 'models'; name: string } | undefined {
  if (scope?.kind === 'account') return { kind: 'account' };
  if ((scope?.kind === 'model' || scope?.kind === 'models') && typeof scope.name === 'string') {
    return { kind: scope.kind, name: scope.name };
  }
  return undefined;
}

function windowMetersScope(
  vendor: AccountVendor,
  window: AccountEligibilityUsageWindow,
  model: string | undefined,
): boolean {
  return quotaWindowMetersModel(
    vendor,
    { id: window.id ?? '', scope: normalizeWindowScope(window.scope) },
    model,
  );
}

function normalizeGroupHolds(
  holds: AccountEligibilityEntry['groupHolds'],
): QuotaGroupHolds | undefined {
  if (holds === undefined) return undefined;
  const out: QuotaGroupHolds = {};
  if (holds.gemini !== undefined) out.gemini = holds.gemini;
  if (holds['3p'] !== undefined) out['3p'] = holds['3p'];
  if (holds.free !== undefined) out.free = holds.free;
  return out;
}

function hasExhaustedQuotaWindowFor(
  entry: AccountEligibilityEntry,
  scope: AccountQuotaScope | undefined,
  now: number,
): boolean {
  for (const w of entry.usage?.windows ?? []) {
    if (typeof w.usedPercent !== 'number' || w.usedPercent < 100) continue;
    if (scope !== undefined && !windowMetersScope(scope.vendor, w, scope.model)) continue;
    if (w.resetsAt === undefined) return true;
    const resetMs = Date.parse(w.resetsAt);
    if (!Number.isFinite(resetMs) || resetMs > now) return true;
  }
  return false;
}

function hasElapsedQuotaWindowFor(
  entry: AccountEligibilityEntry,
  scope: AccountQuotaScope | undefined,
  now: number,
): boolean {
  return (entry.usage?.windows ?? []).some((w) => {
    if (typeof w.usedPercent !== 'number' || w.usedPercent < 100 || w.resetsAt === undefined) {
      return false;
    }
    if (scope !== undefined && !windowMetersScope(scope.vendor, w, scope.model)) return false;
    const resetMs = Date.parse(w.resetsAt);
    return Number.isFinite(resetMs) && resetMs <= now;
  });
}

function isElapsedHoldTimestamp(value: number | undefined, now: number): boolean {
  return typeof value === 'number' && Number.isFinite(value) && value <= now;
}

function hasElapsedQuotaHoldFor(
  entry: AccountEligibilityEntry,
  scope: AccountQuotaScope | undefined,
  now: number,
): boolean {
  if (
    isElapsedHoldTimestamp(entry.limitedUntil, now) ||
    isElapsedHoldTimestamp(entry.cooldownUntil, now)
  ) {
    return true;
  }
  const group = scope !== undefined ? quotaGroupOfModel(scope.vendor, scope.model) : null;
  const keys: readonly QuotaGroup[] = group === null ? MODEL_FAMILY_QUOTA_GROUPS : [group];
  const holds = keys.map((key) => entry.groupHolds?.[key]);
  if (scope?.model !== undefined && scope.model.trim() !== '') {
    holds.push(entry.modelHolds?.[normalizeModelHoldKey(scope.model)]);
  }
  return holds.some(
    (hold) =>
      hold !== undefined &&
      (isElapsedHoldTimestamp(hold.limitedUntil, now) ||
        isElapsedHoldTimestamp(hold.cooldownUntil, now)),
  );
}

function limitedStateElapsed(
  entry: AccountEligibilityEntry,
  scope: AccountQuotaScope | undefined,
  now: number,
): boolean {
  return (
    entry.state === 'limited' &&
    !hasExhaustedQuotaWindowFor(entry, scope, now) &&
    (hasElapsedQuotaWindowFor(entry, scope, now) || hasElapsedQuotaHoldFor(entry, scope, now))
  );
}

function effectiveQuotaHoldUntil(
  entry: AccountEligibilityEntry,
  kind: 'cooldownUntil' | 'limitedUntil',
  group: QuotaGroup | null,
  now: number,
  model?: string | undefined,
): number | undefined {
  const raw = activeQuotaHoldUntil(
    {
      limitedUntil: entry.limitedUntil,
      cooldownUntil: entry.cooldownUntil,
      groupHolds: normalizeGroupHolds(entry.groupHolds),
      modelHolds: entry.modelHolds,
    },
    kind,
    group,
    now,
    model,
  );
  if (raw === undefined) return undefined;
  const modelHeld =
    model !== undefined && model.trim() !== ''
      ? entry.modelHolds?.[normalizeModelHoldKey(model)]?.[kind]
      : undefined;
  if (group !== null && !(typeof modelHeld === 'number' && modelHeld > now)) {
    const hold = entry.groupHolds?.[group];
    const wide = entry[kind];
    const wideActive = typeof wide === 'number' && wide > now;
    if (
      !wideActive &&
      hold !== undefined &&
      typeof entry.usage?.updatedAt === 'number' &&
      quotaRenewedSinceHold(
        hold,
        {
          updatedAt: entry.usage.updatedAt,
          windows: (entry.usage.windows ?? []).map((w) => ({
            id: w.id,
            durationMs: w.durationMs,
            scope:
              w.scope?.kind !== undefined ? { kind: w.scope.kind, name: w.scope.name } : undefined,
            usedPercent: w.usedPercent ?? 0,
            resetsAt: w.resetsAt,
          })),
        },
        group,
        now,
      )
    ) {
      return undefined;
    }
  }
  return raw;
}

function limitedByAnotherQuotaGroup(
  entry: AccountEligibilityEntry,
  scope: AccountQuotaScope | undefined,
  group: QuotaGroup | null,
  now: number,
): boolean {
  if (entry.state !== 'limited' || scope === undefined || group === null) return false;
  if (hasExhaustedQuotaWindowFor(entry, scope, now)) return false;
  if (effectiveQuotaHoldUntil(entry, 'cooldownUntil', group, now, scope?.model) !== undefined)
    return false;
  if (effectiveQuotaHoldUntil(entry, 'limitedUntil', group, now, scope?.model) !== undefined)
    return false;
  const windows = entry.usage?.windows ?? [];
  const otherWindowExhausted = windows.some((w) => {
    if (typeof w.usedPercent !== 'number' || w.usedPercent < 100) return false;
    if (windowMetersScope(scope.vendor, w, scope.model)) return false;
    if (w.resetsAt === undefined) return true;
    const resetMs = Date.parse(w.resetsAt);
    return !Number.isFinite(resetMs) || resetMs > now;
  });
  if (otherWindowExhausted) return true;
  const otherGroupHeld = Object.entries(entry.groupHolds ?? {}).some(([otherGroup, hold]) => {
    if (otherGroup === group || hold === undefined) return false;
    return (
      (typeof hold.limitedUntil === 'number' && hold.limitedUntil > now) ||
      (typeof hold.cooldownUntil === 'number' && hold.cooldownUntil > now)
    );
  });
  if (otherGroupHeld) return true;
  return windows.some((w) => {
    if (!windowMetersScope(scope.vendor, w, scope.model)) return false;
    if (w.resetsAt === undefined) return true;
    const resetMs = Date.parse(w.resetsAt);
    return !Number.isFinite(resetMs) || resetMs > now;
  });
}

export function isRunnerVendorAccountQuotaBlocked(
  entry: AccountEligibilityEntry,
  now: number,
  scope?: AccountQuotaScope,
): boolean {
  const group = scope !== undefined ? quotaGroupOfModel(scope.vendor, scope.model) : null;
  const hasExhausted = hasExhaustedQuotaWindowFor(entry, scope, now);
  const elapsed = limitedStateElapsed(entry, scope, now);
  const isolatedFromOtherGroup = limitedByAnotherQuotaGroup(entry, scope, group, now);
  return (
    effectiveQuotaHoldUntil(entry, 'cooldownUntil', group, now, scope?.model) !== undefined ||
    effectiveQuotaHoldUntil(entry, 'limitedUntil', group, now, scope?.model) !== undefined ||
    hasExhausted ||
    (entry.state === 'limited' && !elapsed && !isolatedFromOtherGroup)
  );
}

export function isRunnerVendorAccountUsable(
  entry: AccountEligibilityEntry,
  now: number,
  scope?: AccountQuotaScope,
): boolean {
  if (isRunnerVendorAccountQuotaBlocked(entry, now, scope)) return false;
  const group = scope !== undefined ? quotaGroupOfModel(scope.vendor, scope.model) : null;
  return (
    entry.state === 'signed-in' ||
    limitedStateElapsed(entry, scope, now) ||
    (scope !== undefined && limitedByAnotherQuotaGroup(entry, scope, group, now))
  );
}

export function isRunnerVendorAccountSwitchDestination(
  entry: AccountEligibilityEntry,
  now: number,
  scope?: AccountQuotaScope,
  fromAccountId?: string,
): boolean {
  if (fromAccountId !== undefined && entry.id === fromAccountId) return false;
  if (entry.paused) return false;
  return isRunnerVendorAccountUsable(entry, now, scope);
}

export function filterEligibleSpareAccounts<T extends AccountEligibilityEntry>(
  accounts: readonly T[],
  now: number = Date.now(),
  scope?: AccountQuotaScope,
  fromAccountId?: string,
): T[] {
  return accounts.filter((account) =>
    isRunnerVendorAccountSwitchDestination(account, now, scope, fromAccountId),
  );
}

export function evaluateAccountSwitchAvailability<T extends AccountEligibilityEntry>(input: {
  readonly vendor: AccountVendor | null;
  readonly model?: string | undefined;
  readonly online: boolean;
  readonly accounts: readonly T[];
  readonly currentAccountId: string | null;
  readonly now?: number | undefined;
}): AccountSwitchAvailability<T> {
  const now = input.now ?? Date.now();
  const scope: AccountQuotaScope | undefined =
    input.vendor !== null ? { vendor: input.vendor, model: input.model } : undefined;
  const others =
    input.currentAccountId !== null
      ? input.accounts.filter((entry) => entry.id !== input.currentAccountId)
      : [...input.accounts];
  const eligibleSpares: T[] = [];
  let quotaBlocked = 0;
  let paused = 0;
  let unavailable = 0;

  for (const entry of others) {
    if (
      isRunnerVendorAccountSwitchDestination(entry, now, scope, input.currentAccountId ?? undefined)
    ) {
      eligibleSpares.push(entry);
      continue;
    }
    if (entry.state === 'suspended' || entry.state === 'expired' || entry.state === 'signed-out') {
      unavailable += 1;
    } else if (entry.paused && isRunnerVendorAccountUsable(entry, now, scope)) {
      paused += 1;
    } else if (isRunnerVendorAccountQuotaBlocked(entry, now, scope)) {
      quotaBlocked += 1;
    } else if (entry.paused) {
      paused += 1;
    } else {
      unavailable += 1;
    }
  }

  let unavailableReason: AccountSwitchUnavailableReason | null = null;
  if (!input.online) {
    return {
      eligibleSpares: [],
      unavailableReason: 'offline',
      counts: {
        otherTotal: others.length,
        eligible: 0,
        quotaBlocked,
        paused,
        unavailable,
      },
    };
  }
  if (eligibleSpares.length === 0) {
    if (others.length === 0) {
      unavailableReason =
        input.vendor !== null && accountVendorSignsInOncePerRunner(input.vendor)
          ? 'single-os-login'
          : 'no-other-account';
    } else if (quotaBlocked > 0 && paused === 0) {
      unavailableReason = 'all-cooling-down';
    } else if (paused > 0 && quotaBlocked === 0) {
      unavailableReason = 'all-paused';
    } else if (paused > 0 && quotaBlocked > 0) {
      unavailableReason = 'all-paused-or-cooling';
    } else {
      unavailableReason = 'all-unavailable';
    }
  }

  return {
    eligibleSpares,
    unavailableReason,
    counts: {
      otherTotal: others.length,
      eligible: eligibleSpares.length,
      quotaBlocked,
      paused,
      unavailable,
    },
  };
}
