import type { RawEvent } from '@botiverse/oar';
import type { MachineAccountUsageWindow } from '@cairn/shared';

export interface ObservedQuotaUpdate {
  readonly windows: readonly MachineAccountUsageWindow[];
  readonly observedAt: number;
}

function asRecord(value: unknown): Record<string, unknown> | null {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : null;
}

function clampPercent(raw: unknown): number | null {
  if (typeof raw !== 'number' || !Number.isFinite(raw)) return null;
  const pct = raw > 0 && raw <= 1 ? raw * 100 : raw;
  return Math.max(0, Math.min(100, Math.round(pct * 100) / 100));
}

function normalizeResetsAt(raw: unknown): string | undefined {
  if (typeof raw === 'string' && raw.trim() !== '') {
    const parsed = Date.parse(raw);
    return Number.isFinite(parsed) ? new Date(parsed).toISOString() : undefined;
  }
  if (typeof raw === 'number' && Number.isFinite(raw) && raw > 0) {
    const ms = raw < 10_000_000_000 ? raw * 1000 : raw;
    return new Date(Math.trunc(ms)).toISOString();
  }
  return undefined;
}

function claudeWindowMeta(rateLimitType: string): {
  id: string;
  name: string;
  durationMs?: number;
} {
  const lower = rateLimitType.toLowerCase();
  if (lower.includes('five_hour') || lower.includes('5h') || lower.includes('session')) {
    return { id: 'five_hour', name: '5h', durationMs: 5 * 3_600_000 };
  }
  if (lower.includes('seven_day') || lower.includes('7d') || lower.includes('week')) {
    return { id: 'seven_day', name: '7d', durationMs: 7 * 86_400_000 };
  }
  return { id: rateLimitType, name: rateLimitType };
}

function extractClaudeRateLimit(
  body: Record<string, unknown>,
  observedAt: number,
): ObservedQuotaUpdate | null {
  if (body.type !== 'rate_limit_event') return null;
  const info = asRecord(body.rate_limit_info) ?? asRecord(body.rateLimitInfo) ?? body;
  const usedPercent =
    clampPercent(info.utilization) ??
    clampPercent(info.usedPercent) ??
    clampPercent(info.used_percent);
  if (usedPercent === null) return null;
  const rawType =
    typeof info.rateLimitType === 'string'
      ? info.rateLimitType
      : typeof info.rate_limit_type === 'string'
        ? info.rate_limit_type
        : typeof info.window === 'string'
          ? info.window
          : 'five_hour';
  const meta = claudeWindowMeta(rawType);
  const resetsAt = normalizeResetsAt(info.resetsAt ?? info.resets_at);
  return {
    observedAt,
    windows: [
      {
        id: meta.id,
        name: meta.name,
        usedPercent,
        ...(meta.durationMs !== undefined ? { durationMs: meta.durationMs } : {}),
        ...(resetsAt !== undefined ? { resetsAt } : {}),
        scope: { kind: 'account' },
      },
    ],
  };
}

function parseCodexBucket(
  id: 'primary' | 'secondary',
  raw: unknown,
): MachineAccountUsageWindow | null {
  const bucket = asRecord(raw);
  if (!bucket) return null;
  const usedPercent = clampPercent(bucket.usedPercent ?? bucket.used_percent);
  if (usedPercent === null) return null;
  const minsRaw = bucket.windowDurationMins ?? bucket.window_duration_mins ?? bucket.window_minutes;
  const durationMs =
    typeof minsRaw === 'number' && Number.isFinite(minsRaw) && minsRaw > 0
      ? Math.trunc(minsRaw * 60_000)
      : undefined;
  const resetsAt = normalizeResetsAt(bucket.resetsAt ?? bucket.resets_at);
  const name =
    durationMs === 5 * 3_600_000
      ? '5h'
      : durationMs === 7 * 86_400_000
        ? '7d'
        : id === 'primary'
          ? 'Primary'
          : 'Secondary';
  return {
    id,
    name,
    usedPercent,
    ...(durationMs !== undefined ? { durationMs } : {}),
    ...(resetsAt !== undefined ? { resetsAt } : {}),
    scope: { kind: 'account' },
  };
}

function extractCodexRateLimits(
  body: Record<string, unknown>,
  observedAt: number,
): ObservedQuotaUpdate | null {
  const method =
    typeof body.method === 'string' ? body.method : typeof body.type === 'string' ? body.type : '';
  if (method !== 'account/rateLimits/updated') return null;
  const params = asRecord(body.params) ?? body;
  const rateLimits = asRecord(params.rateLimits ?? params.rate_limits) ?? params;
  const windows: MachineAccountUsageWindow[] = [];
  const primary = parseCodexBucket('primary', rateLimits.primary);
  if (primary) windows.push(primary);
  const secondary = parseCodexBucket('secondary', rateLimits.secondary);
  if (secondary) windows.push(secondary);
  if (windows.length === 0) return null;
  return { observedAt, windows };
}

export function extractObservedQuota(record: RawEvent): ObservedQuotaUpdate | null {
  const envelope = asRecord(record);
  if (!envelope) return null;
  const rec = asRecord(envelope.record) ?? envelope;
  const body = asRecord(rec.body) ?? asRecord(rec.params) ?? asRecord(rec.payload) ?? rec;
  const rawAt = envelope.at ?? envelope.ts ?? rec.at ?? rec.ts;
  const observedAt =
    typeof rawAt === 'number' && Number.isFinite(rawAt) ? Math.trunc(rawAt) : Date.now();
  return extractClaudeRateLimit(body, observedAt) ?? extractCodexRateLimits(body, observedAt);
}
