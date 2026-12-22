import type {
  AccountVendor,
  MachineAccountEntry,
  MachineAccountUsage,
  MachineAccountUsageWindow,
  QuotaGroup,
  QuotaGroupHold,
} from './records/machine-capabilities.js';

export type AntigravityQuotaGroup = QuotaGroup;

const GEMINI_MODEL_ID = /^(?:google\/)?(?:gemini|gemma)-|^tab_/i;
const THIRD_PARTY_MODEL_ID = /^(?:anthropic\/|openai\/)?(?:claude-|gpt-|o[134](?:-|$))/i;

const GROUP_OF_SCOPE_NAME: Readonly<Record<string, AntigravityQuotaGroup>> = {
  'gemini models': 'gemini',
  'claude and gpt models': '3p',
};

export function antigravityQuotaGroupOfModel(
  model: string | undefined,
): AntigravityQuotaGroup | null {
  const id = model?.trim();
  if (id === undefined || id === '') return null;
  if (GEMINI_MODEL_ID.test(id)) return 'gemini';
  if (THIRD_PARTY_MODEL_ID.test(id)) return '3p';
  return null;
}

function antigravityQuotaGroupOfWindow(
  window: Pick<MachineAccountUsageWindow, 'id' | 'scope'>,
): AntigravityQuotaGroup | null {
  if (window.id?.startsWith('gemini-')) return 'gemini';
  if (window.id?.startsWith('3p-')) return '3p';
  const scope = window.scope;
  if (scope === undefined || scope.kind === 'account') return null;
  return GROUP_OF_SCOPE_NAME[scope.name.trim().toLowerCase()] ?? null;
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

export function quotaGroupOfModel(
  vendor: AccountVendor,
  model: string | undefined,
): QuotaGroup | null {
  if (vendor === 'antigravity') return antigravityQuotaGroupOfModel(model);
  if (vendor === 'codebuddy' && CODEBUDDY_FREE_MODEL_ID.test(model?.trim() ?? '')) return 'free';
  return null;
}

/** Quota windows that gate a model with no scope of its own; the free pool never gates a paid model. */
const MODEL_FAMILY_QUOTA_GROUPS: readonly QuotaGroup[] = ['gemini', '3p'];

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

const RESET_MATCH_MS = 10 * 60_000;

function windowStartedAt(window: MachineAccountUsageWindow, readAt: number): number | undefined {
  if (window.resetsAt === undefined) return window.usedPercent === 0 ? readAt : undefined;
  const resetsAt = Date.parse(window.resetsAt);
  if (!Number.isFinite(resetsAt) || window.durationMs === undefined) return undefined;
  return resetsAt - window.durationMs;
}

export function quotaRenewedSinceHold(
  hold: QuotaGroupHold,
  usage: MachineAccountUsage | undefined,
  group: QuotaGroup | null,
  now: number,
): boolean {
  const { heldAt } = hold;
  if (heldAt === undefined || usage === undefined || usage.updatedAt <= heldAt) return false;
  const until = Math.max(hold.limitedUntil ?? 0, hold.cooldownUntil ?? 0);
  const windows = usage.windows.filter(
    (window) => group === null || antigravityQuotaGroupOfWindow(window) === group,
  );
  let renewed = false;
  for (const window of windows) {
    const resetsAt = window.resetsAt === undefined ? Number.NaN : Date.parse(window.resetsAt);
    if (window.usedPercent >= 100 && !(resetsAt <= now)) return false;
    const startedAt = windowStartedAt(window, usage.updatedAt);
    if (startedAt !== undefined && startedAt > heldAt) {
      if ((window.durationMs ?? 0) >= until - heldAt) renewed = true;
    } else if (Math.abs(resetsAt - until) <= RESET_MATCH_MS) {
      return false;
    }
  }
  return renewed;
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
