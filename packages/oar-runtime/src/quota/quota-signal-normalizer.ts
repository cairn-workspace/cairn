import { antigravityQuotaGroupOfModel, type ModelFamilyQuotaGroup } from '@cairn/shared';
import type { AcpStreamRecordPart } from '../harnesses/acp/translate.js';

export const MIN_QUOTA_SIGNAL_COOLDOWN_MS = 60_000;

export type NormalizedQuotaGroup = ModelFamilyQuotaGroup | 'default';

export interface NormalizedQuotaSignal {
  readonly kind: 'rate_limited';
  readonly vendor: string;
  readonly quotaGroup: NormalizedQuotaGroup;
  readonly resetsAtMs: number;
  readonly reason: string;
}

export interface QuotaSignalInput {
  readonly vendor?: string | null | undefined;
  readonly model?: string | null | undefined;
  readonly text?: string | null | undefined;
  readonly code?: string | number | null | undefined;
  readonly status?: number | null | undefined;
  readonly resetsAt?: string | number | null | undefined;
  readonly retryAfterMs?: number | null | undefined;
  readonly quotaGroup?: string | null | undefined;
  readonly now?: number | undefined;
}

const RESETS_IN_RE =
  /resets?\s+in\s+(?:(\d+)\s*d(?:ays?)?\s*)?(?:(\d+)\s*h(?:ours?|rs?)?\s*)?(?:(\d+)\s*m(?:ins?|inutes?)?\s*)?(?:(\d+)\s*s(?:ecs?|econds?)?)?/i;

const RESETS_AT_ISO_RE =
  /resets?\s+at\s+(\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d+)?(?:Z|[+-]\d{2}:\d{2}))/i;

const QUOTA_LIMIT_TEXT_RE =
  /\b(?:third[- ]party\s+usage\s+limit(?:\s+reached)?|usage\s+limit(?:\s+reached)?|5-hour\s+(?:third[- ]party\s+)?(?:usage\s+)?limit|quota\s+(?:exceeded|exhausted|limit)|rate[\s_-]*limit(?:ed)?|too\s+many\s+requests)\b/i;

const THIRD_PARTY_POOL_RE = /\b(?:third[- ]party|3p\b|claude\s+and\s+gpt)\b/i;
const GEMINI_POOL_RE = /\bgemini\s+(?:usage\s+limit|quota|models?\s+limit)\b/i;

export function parseResetsInDurationMs(text: string): number | null {
  const match = RESETS_IN_RE.exec(text);
  if (!match) return null;
  const days = match[1] !== undefined ? Number.parseInt(match[1], 10) : 0;
  const hours = match[2] !== undefined ? Number.parseInt(match[2], 10) : 0;
  const mins = match[3] !== undefined ? Number.parseInt(match[3], 10) : 0;
  const secs = match[4] !== undefined ? Number.parseInt(match[4], 10) : 0;
  if (
    match[1] === undefined &&
    match[2] === undefined &&
    match[3] === undefined &&
    match[4] === undefined
  ) {
    return null;
  }
  return (((days * 24 + hours) * 60 + mins) * 60 + secs) * 1000;
}

export function parseResetsAtEpochMs(
  input: {
    readonly text?: string | null | undefined;
    readonly resetsAt?: string | number | null | undefined;
    readonly retryAfterMs?: number | null | undefined;
  },
  now: number,
): number | null {
  if (typeof input.resetsAt === 'number' && Number.isFinite(input.resetsAt)) {
    return input.resetsAt > 1e12 ? input.resetsAt : input.resetsAt * 1000;
  }
  if (typeof input.resetsAt === 'string' && input.resetsAt.trim() !== '') {
    const parsed = Date.parse(input.resetsAt);
    if (Number.isFinite(parsed)) return parsed;
  }
  if (typeof input.retryAfterMs === 'number' && Number.isFinite(input.retryAfterMs)) {
    return now + Math.trunc(input.retryAfterMs);
  }
  if (typeof input.text === 'string' && input.text !== '') {
    const durationMs = parseResetsInDurationMs(input.text);
    if (durationMs !== null) return now + durationMs;
    const isoMatch = RESETS_AT_ISO_RE.exec(input.text);
    if (isoMatch?.[1] !== undefined) {
      const parsed = Date.parse(isoMatch[1]);
      if (Number.isFinite(parsed)) return parsed;
    }
  }
  return null;
}

function resolveNormalizedQuotaGroup(
  vendor: string,
  model: string | null | undefined,
  text: string,
  explicitGroup: string | null | undefined,
): NormalizedQuotaGroup {
  if (explicitGroup === '3p' || explicitGroup === 'gemini') return explicitGroup;
  if (THIRD_PARTY_POOL_RE.test(text)) return '3p';
  if (GEMINI_POOL_RE.test(text)) return 'gemini';
  if (vendor === 'antigravity') {
    const fromModel = antigravityQuotaGroupOfModel(model ?? undefined);
    if (fromModel === '3p' || fromModel === 'gemini') return fromModel;
  }
  return 'default';
}

export function normalizeQuotaSignal(input: QuotaSignalInput): NormalizedQuotaSignal | null {
  const now = input.now ?? Date.now();
  const text = typeof input.text === 'string' ? input.text.trim() : '';
  const statusIs429 = input.status === 429 || input.code === 429 || input.code === '429';
  const textMatches = text !== '' && QUOTA_LIMIT_TEXT_RE.test(text);
  if (!statusIs429 && !textMatches) return null;

  const vendor =
    typeof input.vendor === 'string' && input.vendor.trim() !== ''
      ? input.vendor.trim().toLowerCase()
      : 'unknown';
  const quotaGroup = resolveNormalizedQuotaGroup(vendor, input.model, text, input.quotaGroup);
  const parsedResetsAt = parseResetsAtEpochMs(
    { text, resetsAt: input.resetsAt, retryAfterMs: input.retryAfterMs },
    now,
  );
  const resetsAtMs =
    parsedResetsAt !== null && parsedResetsAt > now
      ? parsedResetsAt
      : now + MIN_QUOTA_SIGNAL_COOLDOWN_MS;

  return {
    kind: 'rate_limited',
    vendor,
    quotaGroup,
    resetsAtMs,
    reason: text !== '' ? text : 'Upstream quota throttled.',
  };
}

export interface QuotaSignalTurnNormalizer {
  resetTurn(): void;
  processRecord(record: AcpStreamRecordPart): AcpStreamRecordPart | null;
}

export function createQuotaSignalTurnNormalizer(options: {
  readonly vendor: string;
  readonly model?: string | undefined;
  readonly getModel?: () => string | undefined;
  readonly now?: () => number;
}): QuotaSignalTurnNormalizer {
  let emittedInTurn = false;
  const nowFn = options.now ?? Date.now;

  return {
    resetTurn(): void {
      emittedInTurn = false;
    },
    processRecord(record: AcpStreamRecordPart): AcpStreamRecordPart | null {
      const payload = record.payload;
      const isAssistantText =
        record.kind === 'assistant' &&
        typeof payload === 'object' &&
        payload !== null &&
        typeof (payload as { text?: unknown }).text === 'string';
      const isErrorRecord =
        record.kind === 'error' && typeof payload === 'object' && payload !== null;
      if (!isAssistantText && !isErrorRecord) return record;

      const text = isAssistantText
        ? (payload as { text: string }).text
        : typeof (payload as { message?: unknown }).message === 'string'
          ? (payload as { message: string }).message
          : typeof (payload as { error?: unknown }).error === 'string'
            ? (payload as { error: string }).error
            : '';

      const signal = normalizeQuotaSignal({
        vendor: options.vendor,
        model: options.getModel?.() ?? options.model,
        text,
        code: isErrorRecord
          ? ((payload as { code?: string | number }).code ?? undefined)
          : undefined,
        status: isErrorRecord ? ((payload as { status?: number }).status ?? undefined) : undefined,
        now: nowFn(),
      });
      if (signal === null) return record;
      if (emittedInTurn) return null;
      emittedInTurn = true;
      return {
        at: record.at,
        kind: 'error',
        payload: {
          ...(typeof payload === 'object' && payload !== null ? payload : {}),
          event: 'rate_limited',
          failure: 'rate_limited',
          vendor: signal.vendor,
          quotaGroup: signal.quotaGroup,
          resetsAt: signal.resetsAtMs,
          message: signal.reason,
        },
      };
    },
  };
}
