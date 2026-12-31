import type {
  MachineAccountEntry,
  MachineAccountQuotaSync,
  MachineAccountUsage,
} from '@cairn/shared';
import type { AccountSnapshotOptions, RunnerAccountVendor, UsageProbeOutcome } from './types.js';

const DEFAULT_USAGE_PROBE_TTL_MS = 5 * 60_000;
const CLAUDE_USAGE_PROBE_TTL_MS = 15 * 60_000;
const ANTIGRAVITY_USAGE_PROBE_TTL_MS = 60 * 60_000;
const USAGE_RESET_SETTLE_MS = 30_000;

const RATE_LIMIT_BACKOFF_LADDER_MS = [5 * 60_000, 15 * 60_000, 30 * 60_000, 60 * 60_000] as const;
const MAX_BACKOFF_JITTER_MS = 2 * 60_000;
const BACKOFF_JITTER_RATIO = 0.2;

export type VendorQuotaRefreshMode = 'auto' | 'manual';

export function vendorQuotaRefreshMode(vendor: RunnerAccountVendor): VendorQuotaRefreshMode {
  return vendor === 'antigravity' || vendor === 'doubao' ? 'manual' : 'auto';
}

function vendorUsageProbeTtlMs(vendor: RunnerAccountVendor): number {
  if (vendor === 'claude') return CLAUDE_USAGE_PROBE_TTL_MS;
  if (vendor === 'antigravity') return ANTIGRAVITY_USAGE_PROBE_TTL_MS;
  return DEFAULT_USAGE_PROBE_TTL_MS;
}

const RATE_LIMIT_ERROR_RE =
  /\b429\b|too many requests|rate[- ]?limit(?:ed|s|ing)?|throttl(?:e|ed|ing)/i;

export function isUsageRateLimitError(error: unknown): boolean {
  const seen = new Set<unknown>();
  for (let cur: unknown = error; cur !== undefined && !seen.has(cur); ) {
    seen.add(cur);
    if (cur && typeof cur === 'object') {
      const rec = cur as {
        status?: unknown;
        statusCode?: unknown;
        message?: unknown;
        reason?: unknown;
        detail?: unknown;
        cause?: unknown;
      };
      if (rec.status === 429 || rec.statusCode === 429) return true;
      if (cur instanceof Error && RATE_LIMIT_ERROR_RE.test(cur.message)) return true;
      if (typeof rec.message === 'string' && RATE_LIMIT_ERROR_RE.test(rec.message)) return true;
      if (typeof rec.reason === 'string' && RATE_LIMIT_ERROR_RE.test(rec.reason)) return true;
      if (typeof rec.detail === 'string' && RATE_LIMIT_ERROR_RE.test(rec.detail)) return true;
      if (rec.cause !== undefined) {
        cur = rec.cause;
        continue;
      }
    } else if (typeof cur === 'string' && RATE_LIMIT_ERROR_RE.test(cur)) {
      return true;
    }
    break;
  }
  return false;
}

function parseRetryAfterHeader(raw: string, nowMs: number): number | undefined {
  const trimmed = raw.trim();
  if (!trimmed) return undefined;
  const seconds = Number(trimmed);
  if (Number.isFinite(seconds) && seconds >= 0) return Math.round(seconds * 1000);
  const dateMs = Date.parse(trimmed);
  if (Number.isFinite(dateMs)) return Math.max(0, dateMs - nowMs);
  return undefined;
}

export function extractRetryAfterMs(error: unknown, nowMs: number): number | undefined {
  const seen = new Set<unknown>();
  for (let cur: unknown = error; cur !== undefined && !seen.has(cur); ) {
    seen.add(cur);
    if (cur && typeof cur === 'object') {
      const rec = cur as {
        retryAfterMs?: unknown;
        retryAfter?: unknown;
        headers?: unknown;
      };
      if (typeof rec.retryAfterMs === 'number' && Number.isFinite(rec.retryAfterMs)) {
        return Math.max(0, Math.round(rec.retryAfterMs));
      }
      if (typeof rec.retryAfter === 'number' && Number.isFinite(rec.retryAfter)) {
        return Math.max(0, Math.round(rec.retryAfter * 1000));
      }
      if (typeof rec.retryAfter === 'string') {
        const parsed = parseRetryAfterHeader(rec.retryAfter, nowMs);
        if (parsed !== undefined) return parsed;
      }
      if (rec.headers && typeof rec.headers === 'object') {
        const headers = rec.headers as { get?: (name: string) => string | null } & Record<
          string,
          unknown
        >;
        let raw: unknown =
          typeof headers.get === 'function'
            ? headers.get('retry-after')
            : (headers['retry-after'] ?? headers['Retry-After']);
        if (raw === undefined && typeof headers.get !== 'function') {
          for (const [k, v] of Object.entries(headers)) {
            if (k.toLowerCase() === 'retry-after') {
              raw = v;
              break;
            }
          }
        }
        if (typeof raw === 'string') {
          const parsed = parseRetryAfterHeader(raw, nowMs);
          if (parsed !== undefined) return parsed;
        }
      }
      const cause = (cur as { cause?: unknown }).cause;
      if (cause !== undefined) {
        cur = cause;
        continue;
      }
    }
    break;
  }
  return undefined;
}

function hasExhaustedWindowResetPassed(
  usage: MachineAccountUsage | undefined,
  nowMs: number,
  sinceMs: number | undefined,
): boolean {
  if (usage === undefined) return false;
  for (const window of usage.windows) {
    if (window.usedPercent < 100 || window.resetsAt === undefined) continue;
    const resetMs = Date.parse(window.resetsAt);
    if (!Number.isFinite(resetMs) || resetMs <= 0) continue;
    const settledAt = resetMs + USAGE_RESET_SETTLE_MS;
    if (nowMs >= settledAt && (sinceMs === undefined || sinceMs < settledAt)) {
      return true;
    }
  }
  return false;
}

export function shouldProbeAccountUsage(input: {
  readonly vendor: RunnerAccountVendor;
  readonly forceRefresh: boolean;
  readonly manualRefresh?: boolean;
  readonly nowMs: number;
  readonly lastActiveProbeAt: number | undefined;
  readonly cachedUsage: MachineAccountUsage | undefined;
  readonly rateLimitBlockedUntil: number | undefined;
}): boolean {
  if (vendorQuotaRefreshMode(input.vendor) === 'manual') {
    return input.manualRefresh === true;
  }
  if (input.forceRefresh) return true;
  if (input.rateLimitBlockedUntil !== undefined && input.nowMs < input.rateLimitBlockedUntil) {
    return false;
  }
  if (input.cachedUsage === undefined || input.lastActiveProbeAt === undefined) return true;
  if (hasExhaustedWindowResetPassed(input.cachedUsage, input.nowMs, input.lastActiveProbeAt)) {
    return true;
  }
  return input.nowMs - input.lastActiveProbeAt >= vendorUsageProbeTtlMs(input.vendor);
}

interface RateLimitState {
  strikes: number;
  blockedUntilMs: number;
}

export class QuotaRateLimitTracker {
  private readonly states = new Map<string, RateLimitState>();

  blockedUntil(accountKey: string): number | undefined {
    return this.states.get(accountKey)?.blockedUntilMs;
  }

  recordRateLimit(
    accountKey: string,
    nowMs: number,
    retryAfterMs?: number,
    random: () => number = Math.random,
  ): { strikes: number; delayMs: number; blockedUntilMs: number } {
    const prev = this.states.get(accountKey);
    const strikes = Math.min(RATE_LIMIT_BACKOFF_LADDER_MS.length, (prev?.strikes ?? 0) + 1);
    const maxDelayMs =
      RATE_LIMIT_BACKOFF_LADDER_MS[RATE_LIMIT_BACKOFF_LADDER_MS.length - 1] ?? 60 * 60_000;
    const baseMs = RATE_LIMIT_BACKOFF_LADDER_MS[strikes - 1] ?? maxDelayMs;
    const maxJitter = Math.min(MAX_BACKOFF_JITTER_MS, Math.round(baseMs * BACKOFF_JITTER_RATIO));
    const jitterMs = Math.max(0, Math.min(maxJitter, Math.round(random() * maxJitter)));
    const ladderDelayMs = baseMs + jitterMs;
    const boundedRetryAfterMs =
      retryAfterMs !== undefined && Number.isFinite(retryAfterMs)
        ? Math.min(maxDelayMs, Math.max(0, Math.round(retryAfterMs)))
        : 0;
    const delayMs = Math.max(ladderDelayMs, boundedRetryAfterMs);
    const blockedUntilMs = nowMs + delayMs;
    this.states.set(accountKey, { strikes, blockedUntilMs });
    return { strikes, delayMs, blockedUntilMs };
  }

  recordSuccess(accountKey: string): void {
    const prev = this.states.get(accountKey);
    if (prev === undefined) return;
    const nextStrikes = prev.strikes - 1;
    if (nextStrikes <= 0) {
      this.states.delete(accountKey);
    } else {
      this.states.set(accountKey, { strikes: nextStrikes, blockedUntilMs: 0 });
    }
  }

  clear(accountKey: string): void {
    this.states.delete(accountKey);
  }
}

type AutoProbeQuotaSyncError = NonNullable<MachineAccountQuotaSync['lastError']>;

const AUTH_DETAIL_RE =
  /requires sign-in|reauth|credentials_(?:missing|rejected)|not_authenticated/i;
const UNSUPPORTED_DETAIL_RE = /\bunsupported\b/i;

function classifyAutoProbeError(outcome: UsageProbeOutcome): AutoProbeQuotaSyncError {
  if (outcome.errorCode === 'rate_limited') return 'rate_limited';
  if (outcome.errorCode === 'timeout') return 'timeout';
  if (outcome.detail !== undefined) {
    if (AUTH_DETAIL_RE.test(outcome.detail)) return 'auth';
    if (UNSUPPORTED_DETAIL_RE.test(outcome.detail)) return 'unsupported';
  }
  return 'failed';
}

interface AutoProbeSyncRecord {
  readonly lastAttemptAt: number;
  readonly lastError?: AutoProbeQuotaSyncError;
}

export class AutoProbeQuotaSyncTracker {
  private readonly records = new Map<string, AutoProbeSyncRecord>();

  recordOutcome(accountKey: string, nowMs: number, outcome: UsageProbeOutcome): void {
    const lastAttemptAt = Number.isFinite(nowMs) ? Math.max(0, Math.trunc(nowMs)) : 0;
    if (outcome.ok) {
      const prev = this.records.get(accountKey);
      if (prev !== undefined && prev.lastError === undefined) return;
      this.records.set(accountKey, { lastAttemptAt });
      return;
    }
    this.records.set(accountKey, { lastAttemptAt, lastError: classifyAutoProbeError(outcome) });
  }

  getQuotaSync(
    accountKey: string,
    nowMs: number,
    rateLimitBlockedUntil: number | undefined,
  ): MachineAccountQuotaSync | undefined {
    const rec = this.records.get(accountKey);
    const blocked =
      rateLimitBlockedUntil !== undefined && rateLimitBlockedUntil > nowMs
        ? rateLimitBlockedUntil
        : undefined;
    if (rec === undefined && blocked === undefined) return undefined;
    const lastError = blocked !== undefined ? 'rate_limited' : rec?.lastError;
    return {
      refreshing: false,
      ...(rec !== undefined ? { lastAttemptAt: rec.lastAttemptAt } : {}),
      ...(blocked !== undefined ? { nextRetryAt: blocked } : {}),
      ...(lastError !== undefined ? { lastError } : {}),
    };
  }

  clear(accountKey: string): void {
    this.records.delete(accountKey);
  }
}

export function withAutoProbeSyncOptions(
  vendor: RunnerAccountVendor,
  accountId: string,
  tracker: AutoProbeQuotaSyncTracker,
  now: () => number,
  options?: AccountSnapshotOptions,
): AccountSnapshotOptions | undefined {
  if (vendorQuotaRefreshMode(vendor) === 'manual') return options;
  const key = `${vendor}:${accountId}`;
  const upstream = options?.onUsageOutcome;
  return {
    ...options,
    onUsageOutcome: (outcome) => {
      tracker.recordOutcome(key, now(), outcome);
      upstream?.(outcome);
    },
  };
}

export function attachVendorQuotaSync(
  vendor: RunnerAccountVendor,
  accounts: readonly MachineAccountEntry[],
  eventSyncOf: (vendor: RunnerAccountVendor, accountId: string) => MachineAccountQuotaSync,
  autoProbeSync: AutoProbeQuotaSyncTracker,
  rateLimitTracker: QuotaRateLimitTracker,
  nowMs: number,
): MachineAccountEntry[] {
  if (vendorQuotaRefreshMode(vendor) === 'manual') {
    return accounts.map((entry) => ({
      ...entry,
      quotaSync: eventSyncOf(vendor, entry.id),
    }));
  }
  return accounts.map((entry) => {
    if (entry.state === 'signed-out' || entry.state === 'expired' || entry.state === 'suspended') {
      return entry;
    }
    const key = `${vendor}:${entry.id}`;
    const quotaSync = autoProbeSync.getQuotaSync(key, nowMs, rateLimitTracker.blockedUntil(key));
    return quotaSync !== undefined ? { ...entry, quotaSync } : entry;
  });
}
