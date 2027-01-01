import {
  type AccountRoutingMode,
  type AccountVendor,
  activeQuotaHoldUntil,
  DEFAULT_ACCOUNT_ROUTING_MODE,
  type MachineAccountEntry,
  type MachineCapabilities,
  type MachineVendorAccounts,
  MODEL_FAMILY_QUOTA_GROUPS,
  normalizeAccountRoutingMode,
  normalizeModelHoldKey,
  quotaGroupOfModel,
  quotaRenewedSinceHold,
  quotaWindowMetersModel,
} from '@cairn/shared';
import { isAccountModelIneligible } from './account-model-ineligibility.js';
import {
  type AccountRoutingRole,
  hasHeadroomForRole,
  selectBalancedAccount,
} from './account-pool-routing.js';

export interface AccountQuotaScope {
  readonly vendor: AccountVendor;
  readonly model?: string | undefined;
}

export interface AccountSelectionOptions {
  readonly boundAccountId?: string | undefined;
  readonly now: number;
  readonly scope: AccountQuotaScope;
  readonly isUsable?: (
    entry: MachineAccountEntry,
    now: number,
    scope: AccountQuotaScope,
  ) => boolean;
  readonly role?: AccountRoutingRole | undefined;
  readonly selectionMode?: AccountRoutingMode | undefined;
  readonly machineId?: string | undefined;
  readonly inFlightByAccountId?: ReadonlyMap<string, number> | undefined;
  readonly excludeAccountIds?: ReadonlySet<string> | undefined;
}

export interface NextAccountSelectionOptions {
  readonly role?: AccountRoutingRole | undefined;
  readonly selectionMode?: AccountRoutingMode | undefined;
  readonly machineId?: string | undefined;
  readonly inFlightByAccountId?: ReadonlyMap<string, number> | undefined;
  readonly excludeAccountIds?: ReadonlySet<string> | undefined;
}

function hasExhaustedQuotaWindowFor(
  entry: MachineAccountEntry,
  scope: AccountQuotaScope | undefined,
  now: number,
): boolean {
  for (const w of entry.usage?.windows ?? []) {
    if (w.usedPercent < 100) continue;
    if (scope !== undefined && !quotaWindowMetersModel(scope.vendor, w, scope.model)) continue;
    if (w.resetsAt === undefined) return true;
    const resetMs = Date.parse(w.resetsAt);
    if (!Number.isFinite(resetMs) || resetMs > now) return true;
  }
  return false;
}

function hasElapsedQuotaWindowFor(
  entry: MachineAccountEntry,
  scope: AccountQuotaScope | undefined,
  now: number,
): boolean {
  return (entry.usage?.windows ?? []).some((w) => {
    if (w.usedPercent < 100 || w.resetsAt === undefined) return false;
    if (scope !== undefined && !quotaWindowMetersModel(scope.vendor, w, scope.model)) return false;
    const resetMs = Date.parse(w.resetsAt);
    return Number.isFinite(resetMs) && resetMs <= now;
  });
}

function isElapsedHoldTimestamp(value: number | undefined, now: number): boolean {
  return typeof value === 'number' && Number.isFinite(value) && value <= now;
}

function hasElapsedQuotaHoldFor(
  entry: MachineAccountEntry,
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
  const keys = group === null ? MODEL_FAMILY_QUOTA_GROUPS : [group];
  if (
    keys.some((key) => {
      const hold = entry.groupHolds?.[key];
      return (
        hold !== undefined &&
        (isElapsedHoldTimestamp(hold.limitedUntil, now) ||
          isElapsedHoldTimestamp(hold.cooldownUntil, now))
      );
    })
  ) {
    return true;
  }
  if (scope?.model !== undefined && scope.model.trim() !== '') {
    const modelHold = entry.modelHolds?.[normalizeModelHoldKey(scope.model)];
    if (
      modelHold !== undefined &&
      (isElapsedHoldTimestamp(modelHold.limitedUntil, now) ||
        isElapsedHoldTimestamp(modelHold.cooldownUntil, now))
    ) {
      return true;
    }
  }
  return false;
}

function limitedStateElapsed(
  entry: MachineAccountEntry,
  scope: AccountQuotaScope | undefined,
  now: number,
): boolean {
  return (
    entry.state === 'limited' &&
    !hasExhaustedQuotaWindowFor(entry, scope, now) &&
    (hasElapsedQuotaWindowFor(entry, scope, now) || hasElapsedQuotaHoldFor(entry, scope, now))
  );
}

function hasQuotaToSpare(
  entry: MachineAccountEntry,
  now: number,
  scope?: AccountQuotaScope,
  role: AccountRoutingRole = 'worker',
): boolean {
  return hasHeadroomForRole(entry, now, scope, role);
}

function effectiveQuotaHoldUntil(
  entry: MachineAccountEntry,
  kind: 'cooldownUntil' | 'limitedUntil',
  group: ReturnType<typeof quotaGroupOfModel>,
  now: number,
  model?: string | undefined,
): number | undefined {
  const raw = activeQuotaHoldUntil(entry, kind, group, now, model);
  if (raw === undefined) return undefined;
  const modelHeld =
    model !== undefined && model.trim() !== ''
      ? entry.modelHolds?.[normalizeModelHoldKey(model)]?.[kind]
      : undefined;
  if (group !== null && !(typeof modelHeld === 'number' && modelHeld > now)) {
    const hold = entry.groupHolds?.[group];
    const wide = entry[kind];
    const wideActive = typeof wide === 'number' && wide > now;
    if (!wideActive && hold !== undefined && quotaRenewedSinceHold(hold, entry.usage, group, now)) {
      return undefined;
    }
  }
  return raw;
}

function limitedByAnotherQuotaGroup(
  entry: MachineAccountEntry,
  scope: AccountQuotaScope | undefined,
  group: ReturnType<typeof quotaGroupOfModel>,
  now: number,
): boolean {
  if (entry.state !== 'limited' || scope === undefined || group === null) return false;
  if (hasExhaustedQuotaWindowFor(entry, scope, now)) return false;
  if (effectiveQuotaHoldUntil(entry, 'cooldownUntil', group, now, scope.model) !== undefined) {
    return false;
  }
  if (effectiveQuotaHoldUntil(entry, 'limitedUntil', group, now, scope.model) !== undefined) {
    return false;
  }
  const windows = entry.usage?.windows ?? [];
  const otherWindowExhausted = windows.some((w) => {
    if (w.usedPercent < 100) return false;
    if (quotaWindowMetersModel(scope.vendor, w, scope.model)) return false;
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
    if (!quotaWindowMetersModel(scope.vendor, w, scope.model)) return false;
    if (w.resetsAt === undefined) return true;
    const resetMs = Date.parse(w.resetsAt);
    return !Number.isFinite(resetMs) || resetMs > now;
  });
}

export function isRunnerVendorAccountQuotaBlocked(
  entry: MachineAccountEntry,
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
  entry: MachineAccountEntry,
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
  entry: MachineAccountEntry,
  now: number,
  scope?: AccountQuotaScope,
  fromAccountId?: string,
): boolean {
  if (fromAccountId !== undefined && entry.id === fromAccountId) return false;
  if (entry.paused) return false;
  return isRunnerVendorAccountUsable(entry, now, scope);
}

function hasKnownQuota(entry: MachineAccountEntry): boolean {
  return (entry.usage?.windows?.length ?? 0) > 0;
}

function pickFromTier(
  tier: readonly MachineAccountEntry[],
  options: {
    readonly activeAccountId: string | null;
    readonly selectionMode: AccountRoutingMode;
    readonly role: AccountRoutingRole;
    readonly now: number;
    readonly machineId: string;
    readonly scope?: AccountQuotaScope | undefined;
    readonly inFlightByAccountId?: ReadonlyMap<string, number> | undefined;
    readonly preferActive: boolean;
  },
): MachineAccountEntry | null {
  if (tier.length === 0) return null;
  if (options.selectionMode === 'balanced') {
    return selectBalancedAccount(tier, {
      now: options.now,
      scope: options.scope,
      inFlightByAccountId: options.inFlightByAccountId,
      activeAccountId: options.activeAccountId,
      preferActive: options.preferActive,
    });
  }
  if (options.selectionMode === 'manual') {
    if (options.activeAccountId !== null) {
      const active = tier.find((entry) => entry.id === options.activeAccountId);
      if (active !== undefined) return active;
    }
    return tier[0] ?? null;
  }
  if (
    options.role === 'worker' &&
    options.inFlightByAccountId !== undefined &&
    tier.length > 1 &&
    tier.every((entry) => !hasKnownQuota(entry))
  ) {
    let minInFlight = Number.POSITIVE_INFINITY;
    for (const entry of tier) {
      const count = options.inFlightByAccountId.get(entry.id) ?? 0;
      if (count < minInFlight) minInFlight = count;
    }
    const leastLoaded = tier.filter(
      (entry) => (options.inFlightByAccountId?.get(entry.id) ?? 0) === minInFlight,
    );
    if (options.preferActive && options.activeAccountId !== null) {
      const active = leastLoaded.find((entry) => entry.id === options.activeAccountId);
      if (active !== undefined) return active;
    }
    return leastLoaded[0] ?? null;
  }
  if (options.preferActive && options.activeAccountId !== null) {
    const active = tier.find((entry) => entry.id === options.activeAccountId);
    if (active !== undefined) return active;
  }
  return tier[0] ?? null;
}

export function chooseRunnerVendorAccount(
  vendorAccounts: MachineVendorAccounts | undefined,
  options: AccountSelectionOptions,
): MachineAccountEntry | null {
  const list = vendorAccounts?.accounts;
  if (vendorAccounts === undefined || list === undefined || list.length === 0) return null;
  const usable = options.isUsable ?? isRunnerVendorAccountUsable;
  const role: AccountRoutingRole = options.role ?? 'worker';
  const selectionMode: AccountRoutingMode = normalizeAccountRoutingMode(
    options.selectionMode ?? vendorAccounts.routingMode ?? DEFAULT_ACCOUNT_ROUTING_MODE,
  );
  const machineId = options.machineId ?? 'default';
  const excluded = options.excludeAccountIds;

  const isModelBlocked = (entry: MachineAccountEntry): boolean =>
    options.scope !== undefined &&
    isAccountModelIneligible({
      machineId,
      vendor: options.scope.vendor,
      accountId: entry.id,
      model: options.scope.model,
      now: options.now,
    });
  const unpausedUsable = list.filter(
    (entry) =>
      !entry.paused &&
      !(excluded?.has(entry.id) ?? false) &&
      !isModelBlocked(entry) &&
      usable(entry, options.now, options.scope),
  );
  const activeEntry =
    vendorAccounts.activeAccountId !== null &&
    !(excluded?.has(vendorAccounts.activeAccountId) ?? false)
      ? list.find(
          (entry) =>
            entry.id === vendorAccounts.activeAccountId &&
            !isModelBlocked(entry) &&
            usable(entry, options.now, options.scope),
        )
      : undefined;
  const preferred = unpausedUsable.filter((entry) =>
    hasQuotaToSpare(entry, options.now, options.scope, role),
  );
  const fallback = unpausedUsable.filter(
    (entry) => !hasQuotaToSpare(entry, options.now, options.scope, role),
  );
  if (unpausedUsable.length === 0 && activeEntry !== undefined && activeEntry.paused) {
    if (hasQuotaToSpare(activeEntry, options.now, options.scope, role)) {
      preferred.push(activeEntry);
    } else {
      fallback.push(activeEntry);
    }
  }

  if (options.boundAccountId !== undefined && !(excluded?.has(options.boundAccountId) ?? false)) {
    const bound = list.find((entry) => entry.id === options.boundAccountId);
    if (
      bound !== undefined &&
      (!bound.paused || unpausedUsable.length === 0) &&
      !isModelBlocked(bound) &&
      usable(bound, options.now, options.scope)
    ) {
      if (role === 'coordinator') {
        return bound;
      }
      if (hasQuotaToSpare(bound, options.now, options.scope, role) || preferred.length === 0) {
        return bound;
      }
    }
  }

  const chosenTier = preferred.length > 0 ? preferred : fallback;
  return pickFromTier(chosenTier, {
    activeAccountId: vendorAccounts.activeAccountId,
    selectionMode,
    now: options.now,
    role,
    machineId,
    scope: options.scope,
    inFlightByAccountId: options.inFlightByAccountId,
    preferActive: true,
  });
}

export function resolveNextRunnerVendorAccount(
  vendorAccounts: MachineVendorAccounts | undefined,
  fromAccountId: string,
  now: number,
  scope?: AccountQuotaScope,
  options?: NextAccountSelectionOptions,
): MachineAccountEntry | null {
  const list = vendorAccounts?.accounts;
  if (vendorAccounts === undefined || list === undefined || list.length === 0) return null;
  const role: AccountRoutingRole = options?.role ?? 'worker';
  const selectionMode: AccountRoutingMode = normalizeAccountRoutingMode(
    options?.selectionMode ?? vendorAccounts.routingMode ?? DEFAULT_ACCOUNT_ROUTING_MODE,
  );
  const machineId = options?.machineId ?? 'default';
  const excluded = options?.excludeAccountIds;

  const fromIdx = list.findIndex((a) => a.id === fromAccountId);
  const startIdx = (fromIdx + 1) % list.length;
  const orderedCandidates: MachineAccountEntry[] = [];
  for (let offset = 0; offset < list.length; offset += 1) {
    const candidate = list[(startIdx + offset) % list.length];
    if (candidate === undefined) continue;
    if (excluded?.has(candidate.id)) continue;
    if (
      scope !== undefined &&
      isAccountModelIneligible({
        machineId,
        vendor: scope.vendor,
        accountId: candidate.id,
        model: scope.model,
        now,
      })
    ) {
      continue;
    }
    if (isRunnerVendorAccountSwitchDestination(candidate, now, scope, fromAccountId)) {
      orderedCandidates.push(candidate);
    }
  }
  if (orderedCandidates.length === 0) return null;

  const preferred = orderedCandidates.filter((c) => hasQuotaToSpare(c, now, scope, role));
  const tier = preferred.length > 0 ? preferred : orderedCandidates;
  return pickFromTier(tier, {
    activeAccountId: null,
    selectionMode,
    now,
    role,
    machineId,
    scope,
    inFlightByAccountId: options?.inFlightByAccountId,
    preferActive: false,
  });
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
