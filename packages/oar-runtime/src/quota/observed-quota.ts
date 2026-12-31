import type { RawEvent } from '@botiverse/oar';
import type { HarnessRuntime, MachineAccountUsageWindow } from '@cairn/shared';
import { extractAntigravityObservedQuota } from './observed-quota-antigravity.js';

export type ObservedQuotaVendor = 'claude' | 'codex' | 'antigravity';

export interface ObservedAccountQuota {
  readonly vendor: ObservedQuotaVendor;
  readonly windows: readonly MachineAccountUsageWindow[];
  readonly rateLimited?: boolean;
  readonly plan?: string;
}

const HOUR_MS = 3_600_000;
const DAY_MS = 24 * HOUR_MS;
const WEEK_MS = 7 * DAY_MS;

function asRecord(value: unknown): Record<string, unknown> | null {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : null;
}

function asFiniteNumber(value: unknown): number | null {
  return typeof value === 'number' && Number.isFinite(value) ? value : null;
}

function asTrimmedText(value: unknown, maxLen = 80): string | undefined {
  if (typeof value !== 'string') return undefined;
  const trimmed = value.trim();
  return trimmed.length > 0 && trimmed.length <= maxLen ? trimmed : undefined;
}

function roundOneDecimal(value: number): number {
  return Math.round(Math.max(0, Math.min(100, value)) * 10) / 10;
}

function normalizeResetIso(value: unknown): string | undefined {
  if (typeof value === 'number' && Number.isFinite(value)) {
    if (value <= 0) return undefined;
    const ms = value > 1_000_000_000_000 ? value : value * 1000;
    const date = new Date(ms);
    return Number.isFinite(date.getTime()) ? date.toISOString() : undefined;
  }
  if (typeof value === 'string') {
    const trimmed = value.trim();
    if (!trimmed) return undefined;
    const parsed = Date.parse(trimmed);
    if (!Number.isFinite(parsed) || parsed <= 0) return undefined;
    return new Date(parsed).toISOString();
  }
  return undefined;
}

function claudeWindowDurationMs(key: string): number | undefined {
  if (key === 'five_hour') return 5 * HOUR_MS;
  if (key === 'seven_day' || key === 'seven_day_opus' || key === 'seven_day_sonnet') {
    return WEEK_MS;
  }
  return undefined;
}

function claudeWindowScope(key: string): MachineAccountUsageWindow['scope'] {
  if (key === 'five_hour' || key === 'seven_day') return { kind: 'account' };
  if (key === 'seven_day_opus') return { kind: 'model', name: 'Opus' };
  if (key === 'seven_day_sonnet') return { kind: 'model', name: 'Sonnet' };
  return undefined;
}

function normalizeClaudeUtilizationPercent(raw: unknown): number | null {
  const num = asFiniteNumber(raw);
  if (num === null || num < 0) return null;
  const percent = num <= 1 ? num * 100 : num;
  return roundOneDecimal(percent);
}

function extractClaudeObservedQuota(native: Record<string, unknown>): ObservedAccountQuota | null {
  const info = asRecord(native.rate_limit_info);
  if (info === null) return null;

  const status = asTrimmedText(info.status, 32)?.toLowerCase();
  const overageStatus = asTrimmedText(info.overageStatus ?? info.overage_status, 32)?.toLowerCase();
  const rateLimited =
    status === 'rejected'
      ? overageStatus !== 'allowed'
      : status === 'allowed' || status === 'allowed_warning'
        ? false
        : undefined;

  const windows: MachineAccountUsageWindow[] = [];
  const unified = asRecord(info.unifiedWindows ?? info.unified_windows);
  if (unified !== null) {
    for (const key of ['five_hour', 'seven_day', 'seven_day_opus', 'seven_day_sonnet'] as const) {
      const entry = asRecord(unified[key]);
      if (entry === null) continue;
      const usedPercent = normalizeClaudeUtilizationPercent(entry.utilization);
      if (usedPercent === null) continue;
      const durationMs = claudeWindowDurationMs(key);
      const scope = claudeWindowScope(key);
      const resetsAt = normalizeResetIso(entry.resetsAt ?? entry.resets_at);
      windows.push({
        id: key,
        name: key,
        ...(durationMs !== undefined ? { durationMs } : {}),
        ...(scope !== undefined ? { scope } : {}),
        usedPercent,
        ...(resetsAt !== undefined ? { resetsAt } : {}),
      });
    }
  } else {
    const rateLimitType = asTrimmedText(info.rateLimitType ?? info.rate_limit_type, 64);
    if (rateLimitType !== undefined) {
      const rawPct = normalizeClaudeUtilizationPercent(info.utilization);
      const usedPercent = rawPct ?? (status === 'rejected' ? 100 : null);
      if (usedPercent !== null) {
        const durationMs = claudeWindowDurationMs(rateLimitType);
        const scope = claudeWindowScope(rateLimitType);
        const resetsAt = normalizeResetIso(info.resetsAt ?? info.resets_at);
        windows.push({
          id: rateLimitType,
          name: rateLimitType,
          ...(durationMs !== undefined ? { durationMs } : {}),
          ...(scope !== undefined ? { scope } : {}),
          usedPercent,
          ...(resetsAt !== undefined ? { resetsAt } : {}),
        });
      }
    }
  }

  if (windows.length === 0 && rateLimited === undefined) return null;
  return {
    vendor: 'claude',
    windows,
    ...(rateLimited !== undefined ? { rateLimited } : {}),
  };
}

function codexBuckets(
  historical: Record<string, unknown> | null,
  indexed: Record<string, unknown> | null,
): Record<string, unknown>[] {
  const primaryLimitId = asTrimmedText(historical?.limitId);
  const buckets = historical === null ? [] : [historical];
  if (indexed === null) return buckets;
  for (const [limitId, value] of Object.entries(indexed)) {
    const bucket = asRecord(value);
    if (bucket === null) continue;
    if (
      primaryLimitId !== undefined &&
      (primaryLimitId === limitId || primaryLimitId === asTrimmedText(bucket.limitId))
    ) {
      continue;
    }
    buckets.push(bucket);
  }
  return buckets;
}

function extractCodexObservedQuota(native: Record<string, unknown>): ObservedAccountQuota | null {
  const historical = asRecord(native.rateLimits);
  const indexed = asRecord(native.rateLimitsByLimitId);
  const buckets = codexBuckets(historical, indexed);
  if (buckets.length === 0) return null;

  const accountBucket =
    buckets.find((bucket) => bucket.limitId === 'codex') ??
    (asTrimmedText(historical?.limitId) === undefined &&
    asTrimmedText(historical?.limitName) === undefined
      ? historical
      : undefined) ??
    asRecord(indexed?.codex) ??
    null;

  const credits = asRecord(accountBucket?.credits);
  const creditsAvailable = credits?.hasCredits === true || credits?.unlimited === true;
  const rateLimited =
    accountBucket !== null &&
    accountBucket.rateLimitReachedType !== null &&
    accountBucket.rateLimitReachedType !== undefined &&
    !creditsAvailable;

  let plan: string | undefined;
  const windows: MachineAccountUsageWindow[] = [];
  for (const bucket of buckets) {
    plan ??= asTrimmedText(bucket.planType, 64);
    const limitId = asTrimmedText(bucket.limitId, 48);
    const modelName = asTrimmedText(bucket.limitName, 64);
    const scope: MachineAccountUsageWindow['scope'] =
      modelName !== undefined
        ? { kind: 'model', name: modelName }
        : limitId === 'codex' || bucket === accountBucket
          ? { kind: 'account' }
          : undefined;
    for (const kind of ['primary', 'secondary'] as const) {
      const candidate = asRecord(bucket[kind]);
      if (candidate === null) continue;
      const used = asFiniteNumber(candidate.usedPercent);
      if (used === null || used < 0 || used > 100) continue;
      const minutes = asFiniteNumber(candidate.windowDurationMins);
      const durationMs = minutes !== null && minutes > 0 ? Math.round(minutes * 60_000) : undefined;
      const id = limitId !== undefined ? `${limitId}:${kind}` : undefined;
      const resetsAt = normalizeResetIso(candidate.resetsAt);
      windows.push({
        name: id ?? (kind === 'primary' ? 'primary' : 'secondary'),
        ...(id !== undefined ? { id } : {}),
        ...(durationMs !== undefined ? { durationMs } : {}),
        ...(scope !== undefined ? { scope } : {}),
        usedPercent: roundOneDecimal(used),
        ...(resetsAt !== undefined ? { resetsAt } : {}),
      });
    }
  }

  if (windows.length === 0) return null;
  return {
    vendor: 'codex',
    windows,
    rateLimited,
    ...(plan !== undefined ? { plan } : {}),
  };
}

/**
 * Extract live account quota windows from an OAR session RawEvent frame.
 * Harness-agnostic single entry point: runtimes that emit live quota frames
 * register their frame parser here; others return null.
 */
export function extractObservedAccountQuota(
  runtime: HarnessRuntime | string,
  record: RawEvent,
  options?: { readonly model?: string | undefined },
): ObservedAccountQuota | null {
  if (record.kind !== 'frame') return null;
  const body = asRecord(record.body);
  if (body === null) return null;
  const type = asTrimmedText(body.type, 128);
  if (type === undefined) return null;
  if (runtime === 'antigravity') {
    return extractAntigravityObservedQuota(type, body, record.receivedAt, options?.model);
  }
  const native = asRecord(body.native);
  if (native === null) return null;

  if (runtime === 'claude' && type === 'rate_limit_event') {
    return extractClaudeObservedQuota(native);
  }
  if (runtime === 'codex' && type === 'account/rateLimits/updated') {
    return extractCodexObservedQuota(native);
  }
  return null;
}
