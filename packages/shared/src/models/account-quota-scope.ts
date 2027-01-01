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

/** CodeBuddy limits single models while the account keeps its credits, so its own answer to a turn is the only signal. */
export function quotaGatesDispatch(vendor: AccountVendor): boolean {
  return vendor !== 'codebuddy';
}

export function quotaGroupOfModel(
  vendor: AccountVendor,
  model: string | undefined,
): QuotaGroup | null {
  if (vendor === 'antigravity') return antigravityQuotaGroupOfModel(model);
  return null;
}

/** Quota windows that gate a model with no scope of its own. */
export const MODEL_FAMILY_QUOTA_GROUPS = ['gemini', '3p'] as const;
export type ModelFamilyQuotaGroup = (typeof MODEL_FAMILY_QUOTA_GROUPS)[number];

export type QuotaHoldKind = 'limitedUntil' | 'cooldownUntil';

export function activeQuotaHoldUntil(
  entry: Pick<MachineAccountEntry, 'limitedUntil' | 'cooldownUntil' | 'groupHolds'>,
  kind: QuotaHoldKind,
  group: QuotaGroup | null,
  now: number,
): number | undefined {
  const times: number[] = [];
  const wide = entry[kind];
  if (typeof wide === 'number' && wide > now) times.push(wide);
  for (const key of group === null ? MODEL_FAMILY_QUOTA_GROUPS : [group]) {
    const held = entry.groupHolds?.[key]?.[kind];
    if (typeof held === 'number' && held > now) times.push(held);
  }
  return times.length === 0 ? undefined : Math.max(...times);
}

export function everyQuotaGroupHeld(
  entry: Pick<MachineAccountEntry, 'limitedUntil' | 'groupHolds'>,
  now: number,
): boolean {
  if (typeof entry.limitedUntil === 'number' && entry.limitedUntil > now) return true;
  return MODEL_FAMILY_QUOTA_GROUPS.every(
    (key) => (entry.groupHolds?.[key]?.limitedUntil ?? 0) > now,
  );
}
