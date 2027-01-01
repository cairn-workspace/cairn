import type {
  AccountVendor,
  MachineAccountEntry,
  MachineAccountUsageWindow,
  QuotaGroup,
} from '../protocol/machine-capabilities.js';
import { antigravityQuotaGroupOfWindow } from './quota-renewal.js';

export type AntigravityQuotaGroup = QuotaGroup;

const GEMINI_MODEL_ID = /^(?:(?:antigravity|google)\/)?(?:gemini|gemma)-|^tab_/i;
const THIRD_PARTY_MODEL_ID =
  /^(?:(?:antigravity|anthropic|openai)\/)?(?:claude-|gpt-|o[134](?:-|$))/i;

export function antigravityQuotaGroupOfModel(
  model: string | undefined,
): AntigravityQuotaGroup | null {
  const id = model?.trim();
  if (id === undefined || id === '') return null;
  if (GEMINI_MODEL_ID.test(id)) return 'gemini';
  if (THIRD_PARTY_MODEL_ID.test(id)) return '3p';
  return null;
}

export function quotaWindowMetersModel(
  vendor: AccountVendor,
  window: Pick<MachineAccountUsageWindow, 'id' | 'scope'>,
  model: string | undefined,
): boolean {
  if (vendor !== 'antigravity') return true;
  const modelGroup = antigravityQuotaGroupOfModel(model);
  const windowGroup = antigravityQuotaGroupOfWindow(window);
  return modelGroup === null || windowGroup === null || modelGroup === windowGroup;
}

const CODEBUDDY_FREE_MODEL_ID = /(?:^|\/)[^/]+-free$/i;
const PER_MODEL_QUOTA_HOLD_VENDORS: ReadonlySet<AccountVendor> = new Set(['codebuddy']);

export function usesPerModelQuotaHolds(vendor: AccountVendor): boolean {
  return PER_MODEL_QUOTA_HOLD_VENDORS.has(vendor);
}

export function normalizeModelHoldKey(model: string): string {
  const trimmed = model.trim().toLowerCase();
  const stripped = trimmed.replace(
    /^(?:acp:)?(?:codebuddy|doubao|opencode|opencode-go|cursor|kiro|qoder)\//,
    '',
  );
  return (stripped || trimmed).slice(0, 128);
}

export type QuotaHoldTarget =
  | { readonly kind: 'group'; readonly group: QuotaGroup }
  | { readonly kind: 'model'; readonly modelKey: string }
  | { readonly kind: 'account' };

export function quotaHoldTargetOfModel(
  vendor: AccountVendor,
  model: string | undefined,
): QuotaHoldTarget {
  if (vendor === 'antigravity') {
    const group = antigravityQuotaGroupOfModel(model);
    return group !== null ? { kind: 'group', group } : { kind: 'account' };
  }
  const trimmed = model?.trim();
  if (usesPerModelQuotaHolds(vendor) && trimmed !== undefined && trimmed !== '') {
    return { kind: 'model', modelKey: normalizeModelHoldKey(trimmed) };
  }
  return { kind: 'account' };
}

export function quotaGroupOfModel(
  vendor: AccountVendor,
  model: string | undefined,
): QuotaGroup | null {
  if (vendor === 'antigravity') return antigravityQuotaGroupOfModel(model);
  if (vendor === 'codebuddy' && CODEBUDDY_FREE_MODEL_ID.test(model?.trim() ?? '')) return 'free';
  return null;
}

/** Quota windows that gate a model with no scope of its own; the free pool never gates a paid model. */
export const MODEL_FAMILY_QUOTA_GROUPS = ['gemini', '3p'] as const;
export type ModelFamilyQuotaGroup = (typeof MODEL_FAMILY_QUOTA_GROUPS)[number];

export type QuotaHoldKind = 'limitedUntil' | 'cooldownUntil';

export function activeQuotaHoldUntil(
  entry: Pick<MachineAccountEntry, 'limitedUntil' | 'cooldownUntil' | 'groupHolds' | 'modelHolds'>,
  kind: QuotaHoldKind,
  group: QuotaGroup | null,
  now: number,
  model?: string | undefined,
): number | undefined {
  const times: number[] = [];
  const wide = entry[kind];
  if (typeof wide === 'number' && wide > now) times.push(wide);
  for (const key of group === null ? MODEL_FAMILY_QUOTA_GROUPS : [group]) {
    const held = entry.groupHolds?.[key]?.[kind];
    if (typeof held === 'number' && held > now) times.push(held);
  }
  if (model !== undefined && model.trim() !== '') {
    const modelHeld = entry.modelHolds?.[normalizeModelHoldKey(model)]?.[kind];
    if (typeof modelHeld === 'number' && modelHeld > now) times.push(modelHeld);
  }
  return times.length === 0 ? undefined : Math.max(...times);
}

export function hasActiveModelHolds(
  entry: Pick<MachineAccountEntry, 'modelHolds'>,
  now: number,
): boolean {
  if (entry.modelHolds === undefined) return false;
  for (const hold of Object.values(entry.modelHolds)) {
    if (
      (typeof hold.limitedUntil === 'number' && hold.limitedUntil > now) ||
      (typeof hold.cooldownUntil === 'number' && hold.cooldownUntil > now)
    ) {
      return true;
    }
  }
  return false;
}

export function everyQuotaGroupHeld(
  entry: Pick<MachineAccountEntry, 'limitedUntil' | 'groupHolds' | 'modelHolds'>,
  now: number,
): boolean {
  if (typeof entry.limitedUntil === 'number' && entry.limitedUntil > now) return true;
  return MODEL_FAMILY_QUOTA_GROUPS.every(
    (key) => (entry.groupHolds?.[key]?.limitedUntil ?? 0) > now,
  );
}
