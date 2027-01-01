import {
  type AccountVendor,
  everyQuotaGroupHeld,
  type MachineAccountEntry,
  type MachineCapabilities,
  type MachineStreamEvent,
  type ModelHolds,
  normalizeModelHoldKey,
  type QuotaGroup,
  type QuotaGroupHold,
  quotaRenewedSinceHold,
  SSE_EVENT_TYPES,
} from '@cairn/shared';
import { and, eq, isNull, ne } from 'drizzle-orm';
import type { Db } from '../../db/client.js';
import { machine } from '../../db/schema.js';
import type { MachinePresenceFacet, TeamStreamHub } from '../../system/events.js';

export interface SharedCooldownHost {
  readonly db: Db;
  readonly hub: TeamStreamHub;
  readonly machineHub?: { sendToMachine(machineId: string, ev: MachineStreamEvent): boolean };
}

export function normalizeAccountIdentity(identity: string | null | undefined): string | null {
  if (typeof identity !== 'string') return null;
  const normalized = identity.trim().toLowerCase();
  return normalized === '' ? null : normalized;
}

export function sharedCooldownKey(input: {
  readonly vendor: AccountVendor;
  readonly identity?: string | null | undefined;
  readonly machineId: string;
  readonly accountId: string;
  readonly quotaGroup: QuotaGroup | null;
  readonly modelKey?: string | null | undefined;
}): string {
  const normalized = normalizeAccountIdentity(input.identity);
  const scopeKey =
    input.modelKey !== undefined && input.modelKey !== null && input.modelKey !== ''
      ? `model:${normalizeModelHoldKey(input.modelKey)}`
      : (input.quotaGroup ?? '*');
  if (normalized !== null) {
    return `id:${input.vendor}:${normalized}:${scopeKey}`;
  }
  return `acct:${input.vendor}:${input.machineId}:${input.accountId}:${scopeKey}`;
}

export function applyQuotaHoldToAccount(
  acc: MachineAccountEntry,
  quotaGroup: QuotaGroup | null,
  limitedUntil: number,
  cooldownUntil: number,
  now: number,
  modelKey?: string | null | undefined,
): MachineAccountEntry {
  const normalizedModel =
    quotaGroup === null && modelKey !== undefined && modelKey !== null && modelKey.trim() !== ''
      ? normalizeModelHoldKey(modelKey)
      : null;
  if (normalizedModel !== null) {
    const nextModelHolds: ModelHolds = {
      ...acc.modelHolds,
      [normalizedModel]: { limitedUntil, cooldownUntil, heldAt: now },
    };
    return { ...acc, modelHolds: nextModelHolds };
  }
  const held: MachineAccountEntry =
    quotaGroup === null
      ? { ...acc, limitedUntil, cooldownUntil, heldAt: now }
      : {
          ...acc,
          groupHolds: {
            ...acc.groupHolds,
            [quotaGroup]: { limitedUntil, cooldownUntil, heldAt: now },
          },
        };
  return everyQuotaGroupHeld(held, now) ? { ...held, state: 'limited' } : held;
}

function isHoldActive(hold: QuotaGroupHold | undefined, now: number): boolean {
  if (hold === undefined) return false;
  return (
    (hold.limitedUntil !== undefined && hold.limitedUntil > now) ||
    (hold.cooldownUntil !== undefined && hold.cooldownUntil > now)
  );
}

function clearAccountHoldForGroup(
  acc: MachineAccountEntry,
  quotaGroup: QuotaGroup | null,
  now: number,
): MachineAccountEntry {
  if (quotaGroup === null) {
    const { limitedUntil: _l, cooldownUntil: _c, heldAt: _h, ...rest } = acc;
    const nextState =
      rest.state === 'limited' && !everyQuotaGroupHeld(rest, now) ? 'signed-in' : rest.state;
    return { ...rest, state: nextState };
  }
  const existingGroups = acc.groupHolds;
  if (existingGroups === undefined || existingGroups[quotaGroup] === undefined) return acc;
  const remaining: Partial<Record<QuotaGroup, QuotaGroupHold>> = {};
  for (const [k, v] of Object.entries(existingGroups) as Array<
    [QuotaGroup, QuotaGroupHold | undefined]
  >) {
    if (k !== quotaGroup && v !== undefined) remaining[k] = v;
  }
  const { groupHolds: _prev, ...rest } = acc;
  const nextEntry: MachineAccountEntry =
    Object.keys(remaining).length > 0 ? { ...rest, groupHolds: remaining } : rest;
  const nextState =
    nextEntry.state === 'limited' && !everyQuotaGroupHeld(nextEntry, now)
      ? 'signed-in'
      : nextEntry.state;
  return { ...nextEntry, state: nextState };
}

function topLevelHoldOf(acc: MachineAccountEntry): QuotaGroupHold | undefined {
  if (acc.limitedUntil === undefined && acc.cooldownUntil === undefined) return undefined;
  return {
    ...(acc.limitedUntil !== undefined ? { limitedUntil: acc.limitedUntil } : {}),
    ...(acc.cooldownUntil !== undefined ? { cooldownUntil: acc.cooldownUntil } : {}),
    ...(acc.heldAt !== undefined ? { heldAt: acc.heldAt } : {}),
  };
}

export function propagateSharedIdentityHold(
  ctx: SharedCooldownHost,
  input: {
    readonly teamId: string;
    readonly sourceMachineId: string;
    readonly vendor: AccountVendor;
    readonly normalizedIdentity: string;
    readonly quotaGroup: QuotaGroup | null;
    readonly modelKey?: string | null | undefined;
    readonly limitedUntil: number;
    readonly cooldownUntil: number;
    readonly now: number;
  },
): void {
  const siblings = ctx.db
    .select()
    .from(machine)
    .where(
      and(
        eq(machine.teamId, input.teamId),
        ne(machine.id, input.sourceMachineId),
        isNull(machine.retiredAt),
      ),
    )
    .all();

  for (const sibling of siblings) {
    const caps = sibling.capabilities;
    const vendorSlot = caps?.accounts?.[input.vendor];
    if (caps === null || caps === undefined || vendorSlot === undefined) continue;
    let changed = false;
    const patchedAccountIds: string[] = [];
    const nextAccounts = vendorSlot.accounts.map((acc) => {
      if (normalizeAccountIdentity(acc.identity) !== input.normalizedIdentity) return acc;
      changed = true;
      patchedAccountIds.push(acc.id);
      return applyQuotaHoldToAccount(
        acc,
        input.quotaGroup,
        input.limitedUntil,
        input.cooldownUntil,
        input.now,
        input.modelKey,
      );
    });
    if (!changed) continue;
    const updatedCaps: MachineCapabilities = {
      ...caps,
      accounts: {
        ...caps.accounts,
        [input.vendor]: { ...vendorSlot, accounts: nextAccounts },
      },
    };
    ctx.db
      .update(machine)
      .set({ capabilities: updatedCaps })
      .where(eq(machine.id, sibling.id))
      .run();
    for (const accountId of patchedAccountIds) {
      ctx.machineHub?.sendToMachine(sibling.id, {
        type: 'machine.account.patch',
        vendor: input.vendor,
        accountId,
        limitedUntil: input.limitedUntil,
        cooldownUntil: input.cooldownUntil,
        ...(input.quotaGroup !== null ? { quotaGroup: input.quotaGroup } : {}),
        ...(input.quotaGroup === null && input.modelKey
          ? { model: normalizeModelHoldKey(input.modelKey) }
          : {}),
      });
    }
    ctx.hub.publish(sibling.teamId, () => ({
      type: SSE_EVENT_TYPES.machinePresence,
      machineId: sibling.id,
      online: sibling.online,
      facets: ['accounts'] satisfies MachinePresenceFacet[],
    }));
  }
}

export function reconcileSharedIdentityCooldownsOnPresence(
  ctx: SharedCooldownHost,
  input: {
    readonly teamId: string;
    readonly machineId: string;
    readonly merged: MachineCapabilities;
    readonly now: number;
  },
): MachineCapabilities {
  const reportedAccounts = input.merged.accounts;
  if (reportedAccounts === undefined) return input.merged;
  const siblings = ctx.db
    .select()
    .from(machine)
    .where(
      and(
        eq(machine.teamId, input.teamId),
        ne(machine.id, input.machineId),
        isNull(machine.retiredAt),
      ),
    )
    .all();
  if (siblings.length === 0) return input.merged;

  let mergedAccounts = reportedAccounts;
  let mergedChanged = false;

  for (const [vendor, slot] of Object.entries(reportedAccounts) as Array<
    [AccountVendor, NonNullable<MachineCapabilities['accounts']>[AccountVendor]]
  >) {
    if (slot === undefined) continue;
    const identityEntries = slot.accounts.filter(
      (acc) => normalizeAccountIdentity(acc.identity) !== null,
    );
    if (identityEntries.length === 0) continue;

    const inheritedById = new Map<string, MachineAccountEntry>();

    for (const sibling of siblings) {
      const sibCaps = sibling.capabilities;
      const sibSlot = sibCaps?.accounts?.[vendor];
      if (sibCaps === null || sibCaps === undefined || sibSlot === undefined) continue;
      let sibChanged = false;
      const nextSibAccounts = sibSlot.accounts.map((sibAcc) => {
        const sibIdentity = normalizeAccountIdentity(sibAcc.identity);
        if (sibIdentity === null) return sibAcc;
        const matchingReported = identityEntries.find(
          (r) => normalizeAccountIdentity(r.identity) === sibIdentity,
        );
        if (matchingReported === undefined) return sibAcc;

        let updatedSib = sibAcc;
        const topHold = topLevelHoldOf(updatedSib);
        if (isHoldActive(topHold, input.now) && topHold !== undefined) {
          if (quotaRenewedSinceHold(topHold, matchingReported.usage, null, input.now)) {
            updatedSib = clearAccountHoldForGroup(updatedSib, null, input.now);
            sibChanged = true;
          } else {
            const base = inheritedById.get(matchingReported.id) ?? matchingReported;
            const currentTop = topLevelHoldOf(base);
            const nextLim = Math.max(currentTop?.limitedUntil ?? 0, topHold.limitedUntil ?? 0);
            const nextCool = Math.max(currentTop?.cooldownUntil ?? 0, topHold.cooldownUntil ?? 0);
            if (
              nextLim > (currentTop?.limitedUntil ?? 0) ||
              nextCool > (currentTop?.cooldownUntil ?? 0)
            ) {
              inheritedById.set(
                matchingReported.id,
                applyQuotaHoldToAccount(
                  base,
                  null,
                  nextLim || nextCool,
                  nextCool || nextLim,
                  topHold.heldAt ?? input.now,
                ),
              );
            }
          }
        }

        if (updatedSib.groupHolds !== undefined) {
          for (const [group, gHold] of Object.entries(updatedSib.groupHolds) as Array<
            [QuotaGroup, QuotaGroupHold | undefined]
          >) {
            if (!isHoldActive(gHold, input.now) || gHold === undefined) continue;
            if (quotaRenewedSinceHold(gHold, matchingReported.usage, group, input.now)) {
              updatedSib = clearAccountHoldForGroup(updatedSib, group, input.now);
              sibChanged = true;
            } else {
              const base = inheritedById.get(matchingReported.id) ?? matchingReported;
              const currentG = base.groupHolds?.[group];
              const nextLim = Math.max(currentG?.limitedUntil ?? 0, gHold.limitedUntil ?? 0);
              const nextCool = Math.max(currentG?.cooldownUntil ?? 0, gHold.cooldownUntil ?? 0);
              if (
                nextLim > (currentG?.limitedUntil ?? 0) ||
                nextCool > (currentG?.cooldownUntil ?? 0)
              ) {
                inheritedById.set(
                  matchingReported.id,
                  applyQuotaHoldToAccount(
                    base,
                    group,
                    nextLim || nextCool,
                    nextCool || nextLim,
                    gHold.heldAt ?? input.now,
                  ),
                );
              }
            }
          }
        }

        if (updatedSib.modelHolds !== undefined) {
          for (const [modelKey, mHold] of Object.entries(updatedSib.modelHolds)) {
            if (!isHoldActive(mHold, input.now)) continue;
            const base = inheritedById.get(matchingReported.id) ?? matchingReported;
            const currentM = base.modelHolds?.[modelKey];
            const nextLim = Math.max(currentM?.limitedUntil ?? 0, mHold.limitedUntil ?? 0);
            const nextCool = Math.max(currentM?.cooldownUntil ?? 0, mHold.cooldownUntil ?? 0);
            if (
              nextLim > (currentM?.limitedUntil ?? 0) ||
              nextCool > (currentM?.cooldownUntil ?? 0)
            ) {
              inheritedById.set(
                matchingReported.id,
                applyQuotaHoldToAccount(
                  base,
                  null,
                  nextLim || nextCool,
                  nextCool || nextLim,
                  mHold.heldAt ?? input.now,
                  modelKey,
                ),
              );
            }
          }
        }

        return updatedSib;
      });

      if (sibChanged) {
        const updatedSibCaps: MachineCapabilities = {
          ...sibCaps,
          accounts: {
            ...sibCaps.accounts,
            [vendor]: { ...sibSlot, accounts: nextSibAccounts },
          },
        };
        ctx.db
          .update(machine)
          .set({ capabilities: updatedSibCaps })
          .where(eq(machine.id, sibling.id))
          .run();
        ctx.hub.publish(sibling.teamId, () => ({
          type: SSE_EVENT_TYPES.machinePresence,
          machineId: sibling.id,
          online: sibling.online,
          facets: ['accounts'] satisfies MachinePresenceFacet[],
        }));
      }
    }

    if (inheritedById.size > 0) {
      mergedChanged = true;
      mergedAccounts = {
        ...mergedAccounts,
        [vendor]: {
          ...slot,
          accounts: slot.accounts.map((acc) => inheritedById.get(acc.id) ?? acc),
        },
      };
    }
  }

  return mergedChanged ? { ...input.merged, accounts: mergedAccounts } : input.merged;
}
