import type { RawEvent } from '@botiverse/oar';
import {
  antigravityQuotaGroupOfModel,
  HAS_ZH_QUOTA_TIME_HINT_RE,
  type ModelFamilyQuotaGroup,
  parseQuotaResetsAtMs,
  QUOTA_EXHAUSTED_ZH_RE,
  STANDALONE_QUOTA_LEAD_ZH_RE,
} from '@cairn/shared';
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
  readonly standalone?: boolean | undefined;
  readonly now?: number | undefined;
}

const RESETS_IN_RE =
  /resets?\s+in\s+(?:(\d+)\s*d(?:ays?)?\s*)?(?:(\d+)\s*h(?:ours?|rs?)?\s*)?(?:(\d+)\s*m(?:ins?|inutes?)?\s*)?(?:(\d+)\s*s(?:ecs?|econds?)?)?/i;

const RESETS_AT_ISO_RE =
  /resets?\s+at\s+(\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d+)?(?:Z|[+-]\d{2}:\d{2}))/i;

const QUOTA_LIMIT_TEXT_RE =
  /\b(?:third[- ]party\s+(?:usage\s+limit|quota)(?:\s+reached)?|individual\s+quota\s+reached|usage\s+limit(?:\s+reached)?|5-hour\s+(?:third[- ]party\s+)?(?:usage\s+)?limit|quota\s+(?:reached|exceeded|exhausted|limit)|rate[\s_-]*limit(?:ed)?|too\s+many\s+requests)\b/i;

const STANDALONE_QUOTA_LEAD_RE =
  /^(?:(?:individual|third[- ]party)\s+quota\s+reached|(?:5-hour\s+)?(?:third[- ]party\s+)?usage\s+limit(?:\s+reached)?|(?:gemini\s+)?(?:usage\s+limit|quota\s+(?:reached|exceeded|exhausted|limit))|rate[\s_-]*limit(?:ed)?|too\s+many\s+requests|you(?:'ve| have)\s+(?:hit|reached|exceeded)\s+(?:your\s+)?(?:[\p{L}\p{N}_-]+\s+){0,3}(?:usage\s+)?(?:limit|quota))\b/iu;

const STANDALONE_QUOTA_MAX_CHARS = 320;
const THIRD_PARTY_POOL_RE = /\b(?:third[- ]party|3p\b|claude\s+and\s+gpt)\b/i;
const GEMINI_POOL_RE = /\bgemini\s+(?:usage\s+limit|quota|models?\s+limit)\b/i;

export function isStandaloneQuotaNoticeText(text: string): boolean {
  const trimmed = text.trim();
  if (trimmed === '' || trimmed.length > STANDALONE_QUOTA_MAX_CHARS) return false;
  if (trimmed.includes('```') || /\n\s*\n/.test(trimmed)) return false;
  const cleaned = trimmed.replace(/^(?:\u26a0\ufe0f?|\u26a0|!)\s*/u, '').trimStart();
  return STANDALONE_QUOTA_LEAD_RE.test(cleaned) || STANDALONE_QUOTA_LEAD_ZH_RE.test(cleaned);
}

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
    const timeZone = HAS_ZH_QUOTA_TIME_HINT_RE.test(input.text) ? 'Asia/Shanghai' : undefined;
    const sharedParsed = parseQuotaResetsAtMs(input.text, now, timeZone);
    if (sharedParsed !== null) return sharedParsed;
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
  const textMatches =
    text !== '' &&
    (QUOTA_LIMIT_TEXT_RE.test(text) || QUOTA_EXHAUSTED_ZH_RE.test(text)) &&
    (input.standalone !== true || isStandaloneQuotaNoticeText(text));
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
        standalone: isAssistantText,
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

export interface NativeOarQuotaTurnNormalizer {
  resetTurn(): void;
  processRawEvent(record: RawEvent): RawEvent | null;
}

function acpQuotaErrorSignalOf(
  record: RawEvent,
  options: { readonly vendor: string; readonly model: string | undefined; readonly now: number },
): NormalizedQuotaSignal | null {
  if (record.kind !== 'frame' || record.body.type !== 'acp/record') return null;
  const native = record.body.native;
  if (typeof native !== 'object' || native === null) return null;
  const part = native as { readonly kind?: unknown; readonly payload?: unknown };
  if (part.kind !== 'error' || typeof part.payload !== 'object' || part.payload === null) {
    return null;
  }
  const payload = part.payload as Record<string, unknown>;
  if (
    payload.event !== 'rate_limited' &&
    payload.failure !== 'rate_limited' &&
    payload.failure !== 'quota'
  ) {
    return null;
  }
  const reason =
    typeof payload.message === 'string' && payload.message.trim() !== ''
      ? payload.message.trim()
      : typeof payload.text === 'string' && payload.text.trim() !== ''
        ? payload.text.trim()
        : 'Upstream quota throttled.';
  const vendor =
    typeof payload.vendor === 'string' && payload.vendor.trim() !== ''
      ? payload.vendor.trim().toLowerCase()
      : options.vendor.trim().toLowerCase() || 'unknown';
  const quotaGroup = resolveNormalizedQuotaGroup(
    vendor,
    options.model,
    reason,
    typeof payload.quotaGroup === 'string' ? payload.quotaGroup : undefined,
  );
  const parsedResetsAt = parseResetsAtEpochMs(
    {
      text: reason,
      resetsAt:
        typeof payload.resetsAt === 'number' || typeof payload.resetsAt === 'string'
          ? payload.resetsAt
          : undefined,
    },
    options.now,
  );
  return {
    kind: 'rate_limited',
    vendor,
    quotaGroup,
    resetsAtMs:
      parsedResetsAt !== null && parsedResetsAt > options.now
        ? parsedResetsAt
        : options.now + MIN_QUOTA_SIGNAL_COOLDOWN_MS,
    reason,
  };
}

export function createNativeOarQuotaTurnNormalizer(options: {
  readonly vendor: string;
  readonly model?: string | undefined;
  readonly getModel?: () => string | undefined;
  readonly now?: () => number;
}): NativeOarQuotaTurnNormalizer {
  const nowFn = options.now ?? Date.now;
  let stepText = '';
  let detectedSignal: NormalizedQuotaSignal | null = null;

  const resetStep = (): void => {
    stepText = '';
    detectedSignal = null;
  };

  return {
    resetTurn: resetStep,
    processRawEvent(record: RawEvent): RawEvent | null {
      if (record.kind !== 'frame' || record.agentPath.length > 0) return record;
      const eventNow =
        typeof record.receivedAt === 'number' &&
        Number.isFinite(record.receivedAt) &&
        record.receivedAt > 0
          ? record.receivedAt
          : nowFn();
      const activeModel = options.getModel?.() ?? options.model;
      const events = record.body.events;
      if (events.length === 0) {
        if (record.body.type === 'session/prompt') {
          resetStep();
        } else {
          const acpSignal = acpQuotaErrorSignalOf(record, {
            vendor: options.vendor,
            model: activeModel,
            now: eventNow,
          });
          if (acpSignal !== null) detectedSignal ??= acpSignal;
        }
        return record;
      }

      let changed = false;
      const outEvents: Array<(typeof events)[number]> = [];
      for (const event of events) {
        if (
          event.kind === 'tool_call_started' ||
          event.kind === 'tool_call_ended' ||
          event.kind === 'retry'
        ) {
          resetStep();
          outEvents.push(event);
          continue;
        }
        if (event.kind === 'text_delta') {
          if (detectedSignal !== null) {
            const dupSignal = normalizeQuotaSignal({
              vendor: options.vendor,
              model: activeModel,
              text: event.text,
              standalone: true,
              now: eventNow,
            });
            if (dupSignal !== null) {
              changed = true;
              continue;
            }
          }
          stepText += event.text;
          const signal = normalizeQuotaSignal({
            vendor: options.vendor,
            model: activeModel,
            text: stepText,
            standalone: true,
            now: eventNow,
          });
          if (signal !== null) {
            detectedSignal ??= signal;
            changed = true;
            continue;
          }
          outEvents.push(event);
          continue;
        }
        if (event.kind === 'turn_ended') {
          const finalSignal =
            event.outcome.kind === 'completed'
              ? (detectedSignal ??
                normalizeQuotaSignal({
                  vendor: options.vendor,
                  model: activeModel,
                  text: stepText,
                  standalone: true,
                  now: eventNow,
                }))
              : null;
          resetStep();
          if (finalSignal !== null) {
            changed = true;
            const failedOutcome = {
              kind: 'failed' as const,
              failure: 'quota' as const,
              reason: finalSignal.reason,
              resetsAt: new Date(finalSignal.resetsAtMs).toISOString(),
              ...(finalSignal.quotaGroup !== 'default'
                ? { quotaGroup: finalSignal.quotaGroup }
                : {}),
            };
            outEvents.push({
              ...event,
              outcome: failedOutcome as typeof event.outcome,
            });
            continue;
          }
          outEvents.push(event);
          continue;
        }
        outEvents.push(event);
      }

      if (!changed) return record;
      if (outEvents.length === 0) return null;
      return {
        ...record,
        body: {
          ...record.body,
          events: outEvents,
        },
      };
    },
  };
}
