import type {
  Frame,
  RawEvent,
  RequestRecord,
  ResponseRecord,
  RuntimeEventBody,
} from '@botiverse/oar';
import { appRequestKind, appRequestText } from '@botiverse/oar/observe';
import type { StreamRecordInput, StreamRecordKind } from '@cairn/shared';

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

function mapRuntimeEvent(record: Frame, event: RuntimeEventBody): OarStreamRecordPart {
  const frameType = record.body.type;
  switch (event.kind) {
    case 'user_message':
      return part(record, 'user', { event: event.kind, frameType, ...detailsOf(event) });
    case 'text_delta':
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
      return part(record, 'usage', { frameType, ...detailsOf(event) });
    case 'turn_ended': {
      const { kind: eventKind, outcome, ...eventDetails } = event;
      const { kind: outcomeKind, ...outcomeDetails } = outcome;
      return part(record, outcomeKind === 'failed' ? 'error' : 'lifecycle', {
        event: eventKind,
        frameType,
        ...eventDetails,
        outcome: outcomeKind,
        ...outcomeDetails,
      });
    }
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

function mapToAppRequest(record: RequestRecord): OarStreamRecordPart {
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
  if (classification === 'question') return part(record, 'question', payload);
  if (classification === 'approval') return part(record, 'approval', payload);
  if (classification === 'service') {
    return part(record, 'lifecycle', { ...payload, event: 'app_service_request' });
  }
  return part(record, 'raw', payload);
}

function mapRequest(record: RequestRecord): OarStreamRecordPart[] {
  if (record.direction === 'toApp') return [mapToAppRequest(record)];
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
    case 'rejected':
      return [
        part(record, 'error', {
          event: 'control_rejected',
          requestId,
          code: body.code,
          reason: body.reason,
          ...(body.failure !== undefined ? { failure: body.failure } : {}),
        }),
      ];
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
export function mapOarRawEvent(record: RawEvent): OarStreamRecordPart[] {
  if (record.kind === 'frame') return mapFrame(record);
  if (record.kind === 'request') return mapRequest(record);
  return mapResponse(record);
}
