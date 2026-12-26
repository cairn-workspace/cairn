import type { MachineAccountUsageWindow } from '@cairn/shared';

const CLAUDE_USAGE_TTL_MS = 15 * 60_000;
const ANTIGRAVITY_USAGE_TTL_MS = 60 * 60_000;
const DEFAULT_USAGE_TTL_MS = 5 * 60_000;
const EXHAUSTED_RESET_SETTLE_MS = 30_000;
const MAX_JITTER_MS = 2 * 60_000;
const MAX_JITTER_RATIO = 0.2;
const RATE_LIMIT_BACKOFF_LADDER_MS = [5 * 60_000, 15 * 60_000, 30 * 60_000, 60 * 60_000] as const;
const RATE_LIMIT_PATTERN =
  /\b429\b|too many requests|rate[ -]?limit(?:ed|ing)?|resource_exhausted/i;
const RETRY_AFTER_SECONDS_PATTERN = /retry[- ]after\s*[:=]\s*(\d+(?:\.\d+)?)/i;

export interface UsageBackoffEntry {
  readonly level: number;
  readonly untilMs: number;
}

export function vendorUsageTtlMs(vendor: string): number {
  if (vendor === 'claude') return CLAUDE_USAGE_TTL_MS;
  if (vendor === 'antigravity') return ANTIGRAVITY_USAGE_TTL_MS;
  return DEFAULT_USAGE_TTL_MS;
}

export function isRateLimitProbeError(error: unknown): boolean {
  const seen = new Set<unknown>();
  for (let cur: unknown = error; cur !== undefined && !seen.has(cur); ) {
    seen.add(cur);
    if (typeof cur === 'string') {
      if (RATE_LIMIT_PATTERN.test(cur)) return true;
      break;
    }
    if (cur instanceof Error) {
      if (RATE_LIMIT_PATTERN.test(cur.message)) return true;
      cur = cur.cause;
      continue;
    }
    if (cur !== null && typeof cur === 'object') {
      const status = Reflect.get(cur, 'status');
      if (status === 429) return true;
      const msg = Reflect.get(cur, 'message');
      if (typeof msg === 'string' && RATE_LIMIT_PATTERN.test(msg)) return true;
      cur = Reflect.get(cur, 'cause');
      continue;
    }
    break;
  }
  return false;
}

export function parseRetryAfterMs(error: unknown, nowMs: number): number | undefined {
  const seen = new Set<unknown>();
  for (let cur: unknown = error; cur !== undefined && !seen.has(cur); ) {
    seen.add(cur);
    if (cur !== null && typeof cur === 'object') {
      const direct = Reflect.get(cur, 'retryAfterMs');
      if (typeof direct === 'number' && Number.isFinite(direct) && direct > 0) {
        return Math.trunc(direct);
      }
      const headerVal = Reflect.get(cur, 'retryAfter');
      if (typeof headerVal === 'string') {
        const secs = Number(headerVal.trim());
        if (Number.isFinite(secs) && secs > 0) return Math.trunc(secs * 1000);
        const parsedDate = Date.parse(headerVal);
        if (Number.isFinite(parsedDate) && parsedDate > nowMs) return parsedDate - nowMs;
      }
    }
    const text = cur instanceof Error ? cur.message : typeof cur === 'string' ? cur : '';
    const match = RETRY_AFTER_SECONDS_PATTERN.exec(text);
    if (match?.[1] !== undefined) {
      const secs = Number.parseFloat(match[1]);
      if (Number.isFinite(secs) && secs > 0) return Math.trunc(secs * 1000);
    }
    cur = cur instanceof Error ? cur.cause : undefined;
  }
  return undefined;
}

export function computeRateLimitBackoffMs(
  nextLevel: number,
  opts?: { retryAfterMs?: number; random?: () => number },
): number {
  const idx = Math.max(
    0,
    Math.min(RATE_LIMIT_BACKOFF_LADDER_MS.length - 1, Math.trunc(nextLevel) - 1),
  );
  const baseMs = RATE_LIMIT_BACKOFF_LADDER_MS[idx] ?? RATE_LIMIT_BACKOFF_LADDER_MS[0];
  const jitterCap = Math.min(Math.trunc(baseMs * MAX_JITTER_RATIO), MAX_JITTER_MS);
  const rand = Math.max(0, Math.min(1, opts?.random ? opts.random() : Math.random()));
  const jittered = baseMs + Math.trunc(jitterCap * rand);
  const retryAfter =
    opts?.retryAfterMs !== undefined && Number.isFinite(opts.retryAfterMs) && opts.retryAfterMs > 0
      ? Math.trunc(opts.retryAfterMs)
      : 0;
  return Math.max(jittered, retryAfter);
}

export function shouldRunActiveUsageProbe(input: {
  readonly vendor: string;
  readonly nowMs: number;
  readonly lastProbedAt?: number;
  readonly cachedWindows?: readonly MachineAccountUsageWindow[];
  readonly backoffUntil?: number;
  readonly forceRefresh?: boolean;
}): boolean {
  if (input.forceRefresh === true) return true;
  if (input.backoffUntil !== undefined && input.nowMs < input.backoffUntil) return false;
  if (input.lastProbedAt === undefined) return true;
  for (const w of input.cachedWindows ?? []) {
    if (w.usedPercent >= 100 && w.resetsAt !== undefined) {
      const resetsAtMs = Date.parse(w.resetsAt);
      if (Number.isFinite(resetsAtMs) && input.nowMs >= resetsAtMs + EXHAUSTED_RESET_SETTLE_MS) {
        return true;
      }
    }
  }
  return input.nowMs - input.lastProbedAt >= vendorUsageTtlMs(input.vendor);
}

function isAccountScopedWindow(window: MachineAccountUsageWindow): boolean {
  return window.scope === undefined || window.scope.kind === 'account';
}

function accountWindowKey(window: MachineAccountUsageWindow): string {
  return `${window.id ?? ''}:${window.name}:${window.durationMs ?? ''}`;
}

export function mergeObservedUsageWindows(
  existing: readonly MachineAccountUsageWindow[],
  observed: readonly MachineAccountUsageWindow[],
): MachineAccountUsageWindow[] {
  const existingAccount = existing.filter(isAccountScopedWindow);
  const existingModels = existing.filter((w) => !isAccountScopedWindow(w));
  const mergedAccount = [...existingAccount];
  for (const incoming of observed) {
    if (!isAccountScopedWindow(incoming)) continue;
    const key = accountWindowKey(incoming);
    const idx = mergedAccount.findIndex((w) => accountWindowKey(w) === key);
    if (idx >= 0) {
      mergedAccount[idx] = { ...incoming };
    } else {
      mergedAccount.push({ ...incoming });
    }
  }
  return [...mergedAccount, ...existingModels.map((w) => ({ ...w }))];
}

export function mergeActiveProbeWindows(
  existing: readonly MachineAccountUsageWindow[] | undefined,
  probed: readonly MachineAccountUsageWindow[],
  opts: { readonly probeStartedAt: number; readonly lastObservedAt?: number },
): MachineAccountUsageWindow[] {
  if (
    existing !== undefined &&
    existing.length > 0 &&
    opts.lastObservedAt !== undefined &&
    opts.probeStartedAt < opts.lastObservedAt
  ) {
    const newerLiveAccount = existing.filter(isAccountScopedWindow).map((w) => ({ ...w }));
    const probedModels = probed.filter((w) => !isAccountScopedWindow(w)).map((w) => ({ ...w }));
    if (newerLiveAccount.length > 0) {
      return [...newerLiveAccount, ...probedModels];
    }
  }
  return probed.map((w) => ({ ...w }));
}
