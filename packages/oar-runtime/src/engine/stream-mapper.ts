import type {
  FailureClass,
  Frame,
  RawEvent,
  RequestRecord,
  ResponseRecord,
  RuntimeEventBody,
} from '@botiverse/oar';
import { appRequestKind, appRequestText, approvalOf, userQuestionOf } from '@botiverse/oar/observe';
import {
  ALLOWANCE_BILLING_ERROR_RE,
  ALLOWANCE_QUOTA_ERROR_RE,
  ALLOWANCE_RATE_LIMIT_ERROR_RE,
  isFastModeServiceTier,
  isStandaloneAntigravityQuotaNotice,
  type StreamRecordInput,
  type StreamRecordKind,
} from '@cairn/shared';

const CONCRETE_FAILURE_CLASSES: ReadonlySet<FailureClass> = new Set([
  'auth',
  'quota',
  'rate_limited',
  'billing',
  'model_unavailable',
  'overloaded',
  'provider',
  'runtime_exited',
  'invalid_request',
  'output_schema',
  'input_too_large',
  'model_refused',
  'limit_reached',
]);

export interface FailureClassInput {
  readonly failure?: string | null;
  readonly reason?: string | null;
  readonly event?: string | null;
  readonly code?: string | number | null;
}

const REASON_PATTERNS: ReadonlyArray<readonly [FailureClass, RegExp]> = [
  ['billing', ALLOWANCE_BILLING_ERROR_RE],
  ['quota', new RegExp(`${ALLOWANCE_QUOTA_ERROR_RE.source}|\\b(?:exhausted|resets? at)\\b`, 'iu')],
  [
    'rate_limited',
    new RegExp(`${ALLOWANCE_RATE_LIMIT_ERROR_RE.source}|\\b(?:429|retry[\\s_-]*after)\\b`, 'i'),
  ],
  [
    'auth',
    /\b(?:unauthorized|invalid[\s_-]*api[\s_-]*key|authentication|401|forbidden|403|not logged in|expired token)\b/i,
  ],
  [
    'model_unavailable',
    /(?:invalid value\s+['"]?[^'"]+['"]?\s+for config option\s+['"]?model['"]?|model[\s_-]*not[\s_-]*found|unknown model|unsupported model|model unavailable|model\s+['"]?[^'"]+['"]?\s+does not exist)/i,
  ],
  [
    'input_too_large',
    /\b(?:context[\s_-]*length|prompt(?: is)? too long|too many tokens|input_too_large|maximum context)\b/i,
  ],
  [
    'invalid_request',
    /\b(?:invalid params|-32602|invalid_request|bad request|400|workspace prepare failed|git clone failed)\b/i,
  ],
  ['overloaded', /\b(?:overloaded|529|503|service unavailable|capacity)\b/i],
  [
    'provider',
    /\b(?:econnrefused|etimedout|econnreset|enotfound|fetch failed|502|504|500|internal server error|network)\b/i,
  ],
  [
    'runtime_exited',
    /\b(?:exited|runtime_exit|enoent|sigterm|sigkill|eaddrinuse|spawn\b.+\bfailed|history[- ]only|stop_unconfirmed|execution could not be confirmed stopped|descendant cleanup could not be verified)\b/i,
  ],
];

export function classifyOarFailureClass(input: FailureClassInput): FailureClass {
  const explicit = typeof input.failure === 'string' ? input.failure.trim() : '';
  if (explicit !== '' && CONCRETE_FAILURE_CLASSES.has(explicit as FailureClass)) {
    return explicit as FailureClass;
  }
  const reason = typeof input.reason === 'string' ? input.reason.trim() : '';
  if (reason !== '') {
    for (const [cls, pattern] of REASON_PATTERNS) {
      if (pattern.test(reason)) return cls;
    }
  }
  const event = typeof input.event === 'string' ? input.event.trim() : '';
  const code = input.code !== undefined && input.code !== null ? String(input.code).trim() : '';
  if (
    event === 'exited' ||
    event === 'opening_timeout' ||
    code === 'runtime_exit' ||
    code === 'runtime_exited' ||
    code === 'host_tools_unavailable'
  ) {
    return 'runtime_exited';
  }
  if (event === 'runner_refused') {
    return 'invalid_request';
  }
  return 'unknown';
}

export type OarStreamRecordPart = Omit<StreamRecordInput, 'oarSeq'>;

type Payload = Record<string, unknown>;

function sourceOf(record: RawEvent): Payload {
  return {
    sourceSeq: record.seq,
    runtimeSessionId: record.sessionId,
    agentPath: [...record.agentPath],
    ...(record.spanId !== undefined ? { spanId: record.spanId } : {}),
  };
}

function part(record: RawEvent, kind: StreamRecordKind, payload: Payload): OarStreamRecordPart {
  return {
    at: record.receivedAt,
    kind,
    payload: { ...sourceOf(record), ...payload },
  };
}

function detailsOf(value: { readonly kind: string }): Payload {
  return Object.fromEntries(Object.entries(value).filter(([key]) => key !== 'kind'));
}

function optionalText(payload: Payload, key: string, value: string | undefined): Payload {
  return value === undefined ? payload : { ...payload, [key]: value };
}

function numberAt(value: unknown, key: string): number | null {
  const field = (value as Record<string, unknown> | null)?.[key];
  return typeof field === 'number' && Number.isFinite(field) && field >= 0 ? field : null;
}

function requestTokensOf(
  native: unknown,
  event: Extract<RuntimeEventBody, { kind: 'usage' }>,
): Payload {
  const update = (native as { update?: { sessionUpdate?: unknown; _meta?: { usage?: unknown } } })
    ?.update;
  const usage = update?.sessionUpdate === 'usage_update' ? update._meta?.usage : undefined;
  const prompt = numberAt(usage, 'prompt_tokens');
  const completion = numberAt(usage, 'completion_tokens');
  if (prompt === null || completion === null) return {};
  const cacheRead = numberAt(usage, 'prompt_cache_hit_tokens') ?? 0;
  const cacheWrite = numberAt(usage, 'prompt_cache_write_tokens') ?? 0;
  return {
    usage: {
      ...event.usage,
      input: Math.max(0, prompt - cacheRead - cacheWrite),
      output: completion,
      cacheRead,
      cacheWrite,
    },
  };
}

function mapRuntimeEvent(record: Frame, event: RuntimeEventBody): OarStreamRecordPart {
  const frameType = record.body.type;
  switch (event.kind) {
    case 'user_message':
      return part(record, 'user', { event: event.kind, frameType, ...detailsOf(event) });
    case 'text_delta':
      if (
        frameType === 'agent_message_chunk' &&
        typeof event.text === 'string' &&
        isStandaloneAntigravityQuotaNotice(event.text)
      ) {
        return part(record, 'lifecycle', {
          event: 'quota_notice',
          frameType,
          text: event.text,
        });
      }
      return part(record, 'assistant', { frameType, ...detailsOf(event) });
    case 'reasoning':
      return part(record, 'thinking', { frameType, ...detailsOf(event) });
    case 'tool_call_started':
      return part(record, 'tool', { frameType, stage: 'started', ...detailsOf(event) });
    case 'tool_call_input':
      return part(record, 'tool', { frameType, stage: 'input', ...detailsOf(event) });
    case 'tool_call_input_delta':
      return part(record, 'tool', { frameType, stage: 'input_delta', ...detailsOf(event) });
    case 'tool_call_progress':
      return part(record, 'tool', { frameType, stage: 'progress', ...detailsOf(event) });
    case 'tool_call_ended':
      return part(record, 'tool', { frameType, stage: 'ended', ...detailsOf(event) });
    case 'usage':
      return part(record, 'usage', {
        frameType,
        ...detailsOf(event),
        ...requestTokensOf(record.body.native, event),
      });
    case 'turn_ended': {
      const { kind: eventKind, outcome, ...eventDetails } = event;
      const { kind: outcomeKind, ...outcomeDetails } = outcome;
      if (outcomeKind === 'failed') {
        const failure = classifyOarFailureClass({
          failure:
            typeof (outcomeDetails as { failure?: unknown }).failure === 'string'
              ? (outcomeDetails as { failure: string }).failure
              : null,
          reason:
            typeof (outcomeDetails as { reason?: unknown }).reason === 'string'
              ? (outcomeDetails as { reason: string }).reason
              : null,
          event: eventKind,
        });
        return part(record, 'error', {
          event: eventKind,
          frameType,
          ...eventDetails,
          outcome: outcomeKind,
          ...outcomeDetails,
          failure,
        });
      }
      return part(record, 'lifecycle', {
        event: eventKind,
        frameType,
        ...eventDetails,
        outcome: outcomeKind,
        ...outcomeDetails,
      });
    }
    case 'service_tier':
      return part(record, 'lifecycle', {
        event: event.kind,
        frameType,
        ...detailsOf(event),
        fastMode: isFastModeServiceTier(event.serviceTier),
      });
    case 'input_dropped':
      return part(record, 'error', { event: event.kind, frameType, ...detailsOf(event) });
    default:
      return part(record, 'lifecycle', { event: event.kind, frameType, ...detailsOf(event) });
  }
}

function mapFrame(record: Frame): OarStreamRecordPart[] {
  if (record.body.events.length === 0) {
    return [
      part(record, 'raw', {
        frameType: record.body.type,
        native: record.body.native,
        ...(record.body.elided !== undefined ? { elided: record.body.elided } : {}),
      }),
    ];
  }
  return record.body.events.map((event) => mapRuntimeEvent(record, event));
}

export interface MapOarRawEventOptions {
  readonly hostAnsweredApprovals?: boolean;
}

function mapToAppRequest(
  record: RequestRecord,
  options?: MapOarRawEventOptions,
): OarStreamRecordPart {
  if (record.body.kind !== 'native') {
    return part(record, 'lifecycle', {
      event: 'app_control_request',
      requestId: record.id,
      direction: record.direction,
      control: record.body.kind,
    });
  }
  const type = record.body.type;
  const native = record.body.native;
  const classification = appRequestKind(type, native);
  const payload = optionalText(
    {
      requestId: record.id,
      type,
      native,
    },
    'text',
    appRequestText(type, native),
  );
  if (classification === 'question') {
    const prompt = userQuestionOf(type, native);
    return part(record, 'question', prompt !== undefined ? { ...payload, prompt } : payload);
  }
  if (classification === 'approval') {
    const autoAnswered =
      options?.hostAnsweredApprovals === false ? { stage: 'answered' as const } : {};
    const prompt = approvalOf(type, native);
    if (prompt !== null && prompt.options.length > 0) {
      const rawInput =
        prompt.action.input !== null &&
        typeof prompt.action.input === 'object' &&
        !Array.isArray(prompt.action.input)
          ? (prompt.action.input as Record<string, unknown>)
          : undefined;
      const input =
        rawInput !== undefined
          ? {
              ...(typeof rawInput.command === 'string' ? { command: rawInput.command } : {}),
              ...(typeof rawInput.path === 'string' ? { path: rawInput.path } : {}),
            }
          : undefined;
      const action = {
        title:
          prompt.action.title ?? prompt.action.toolName ?? appRequestText(type, native) ?? type,
        kind: prompt.action.kind ?? 'approval',
        ...(prompt.action.toolCallId !== undefined ? { toolCallId: prompt.action.toolCallId } : {}),
        ...(prompt.action.toolName !== undefined ? { toolName: prompt.action.toolName } : {}),
        ...(input !== undefined && Object.keys(input).length > 0 ? { input } : {}),
      };
      const options = prompt.options.map((opt) => ({
        optionId: opt.optionId,
        label:
          opt.label !== undefined && opt.label.trim().length > 0 ? opt.label.trim() : opt.optionId,
        kind: opt.kind,
      }));
      return part(record, 'approval', { ...payload, ...autoAnswered, action, options });
    }
    return part(record, 'approval', { ...payload, ...autoAnswered });
  }
  if (classification === 'service') {
    return part(record, 'lifecycle', { ...payload, event: 'app_service_request' });
  }
  return part(record, 'raw', payload);
}

function mapRequest(record: RequestRecord, options?: MapOarRawEventOptions): OarStreamRecordPart[] {
  if (record.direction === 'toApp') return [mapToAppRequest(record, options)];
  const { body } = record;
  if (body.kind === 'prompt' || body.kind === 'steer' || body.kind === 'queue') {
    return [
      part(record, 'user', {
        requestId: record.id,
        control: body.kind,
        input: body.input,
        ...(body.inputId !== undefined ? { inputId: body.inputId } : {}),
        ...(body.origin !== undefined ? { origin: body.origin } : {}),
      }),
    ];
  }
  if (body.kind === 'open') {
    return [
      part(record, 'lifecycle', {
        event: 'open_requested',
        requestId: record.id,
        placement: body.placement,
      }),
    ];
  }
  return [
    part(record, 'lifecycle', {
      event: `${body.kind}_requested`,
      requestId: record.id,
      control: body.kind,
      ...detailsOf(body),
    }),
  ];
}

function mapResponse(record: ResponseRecord): OarStreamRecordPart[] {
  const { body } = record;
  const requestId = record.requestId;
  switch (body.kind) {
    case 'opened':
      return [
        part(record, 'lifecycle', {
          event: 'opened',
          requestId,
          placement: body.placement,
        }),
      ];
    case 'cleanup':
      return [
        part(record, body.result.kind === 'failed' ? 'error' : 'lifecycle', {
          event: 'cleanup',
          requestId,
          result: body.result,
        }),
      ];
    case 'released':
      return [
        part(record, 'lifecycle', {
          event: 'released',
          requestId,
          reason: body.reason,
          nativeTurnMayContinue: body.nativeTurnMayContinue,
          workStartedAfterCleanupMayContinue: body.workStartedAfterCleanupMayContinue,
        }),
      ];
    case 'accepted':
      return [part(record, 'lifecycle', { event: 'control_accepted', requestId })];
    case 'rejected': {
      if (isNoActiveTurnRejection(body.code)) {
        return [
          part(record, 'lifecycle', {
            event: 'control_settled',
            requestId,
            code: body.code,
            reason: body.reason,
          }),
        ];
      }
      const failure = classifyOarFailureClass({
        failure: body.failure ?? null,
        reason: body.reason ?? null,
        event: 'control_rejected',
        code: body.code,
      });
      return [
        part(record, 'error', {
          event: 'control_rejected',
          requestId,
          code: body.code,
          reason: body.reason,
          failure,
        }),
      ];
    }
    case 'answered':
      return [part(record, 'lifecycle', { event: 'app_answered', requestId })];
    case 'exited': {
      const failed = body.code !== 0;
      return [
        part(record, failed ? 'error' : 'lifecycle', {
          event: 'exited',
          requestId,
          code: body.code,
          ...(failed ? { failure: 'runtime_exited' } : {}),
          ...(body.reason !== undefined ? { reason: body.reason } : {}),
        }),
      ];
    }
  }
}

/** Convert one OAR raw stream record into one or more ordered Cairn stream parts. */
export function mapOarRawEvent(
  record: RawEvent,
  options?: MapOarRawEventOptions,
): OarStreamRecordPart[] {
  if (record.kind === 'frame') return mapFrame(record);
  if (record.kind === 'request') return mapRequest(record, options);
  return mapResponse(record);
}

export function isNoActiveTurnRejection(code: unknown): boolean {
  return code === 'no_active_turn';
}
