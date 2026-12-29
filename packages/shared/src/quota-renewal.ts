import type { ModelFamilyQuotaGroup } from './account-quota-scope.js';

type WindowGroup = ModelFamilyQuotaGroup;

interface QuotaWindow {
  readonly id?: string | undefined;
  readonly durationMs?: number | undefined;
  readonly scope?: { readonly kind: string; readonly name?: string } | undefined;
  readonly usedPercent: number;
  readonly resetsAt?: string | undefined;
}

interface QuotaHold {
  readonly limitedUntil?: number | undefined;
  readonly cooldownUntil?: number | undefined;
  readonly heldAt?: number | undefined;
}

const GROUP_OF_SCOPE_NAME: Readonly<Record<string, WindowGroup>> = {
  'gemini models': 'gemini',
  'claude and gpt models': '3p',
};

export function antigravityQuotaGroupOfWindow(
  window: Pick<QuotaWindow, 'id' | 'scope'>,
): WindowGroup | null {
  if (window.id?.startsWith('gemini-')) return 'gemini';
  if (window.id?.startsWith('3p-')) return '3p';
  const scope = window.scope;
  if (scope?.name === undefined || scope.kind === 'account') return null;
  return GROUP_OF_SCOPE_NAME[scope.name.trim().toLowerCase()] ?? null;
}

const RESET_MATCH_MS = 10 * 60_000;

function windowStartedAt(window: QuotaWindow, readAt: number): number | undefined {
  if (window.resetsAt === undefined) return window.usedPercent === 0 ? readAt : undefined;
  const resetsAt = Date.parse(window.resetsAt);
  if (!Number.isFinite(resetsAt) || window.durationMs === undefined) return undefined;
  return resetsAt - window.durationMs;
}

export function quotaRenewedSinceHold(
  hold: QuotaHold,
  usage: { readonly windows: readonly QuotaWindow[]; readonly updatedAt: number } | undefined,
  group: string | null,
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
