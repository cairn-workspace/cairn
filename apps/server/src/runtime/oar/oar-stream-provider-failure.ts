import { isRecord, type StreamRecord } from '@cairn/shared';

function isTeardownErrorEvent(event: string): boolean {
  return event === 'exited' || event === 'cleanup';
}

export interface ProviderFailureFoldState {
  structuredPayload: Record<string, unknown> | null;
  structuredIsNonFailedLifecycle: boolean;
  fallbackAfterStructured: Record<string, unknown> | null;
  latestErrorPayload: Record<string, unknown> | null;
}

export function createProviderFailureFoldState(): ProviderFailureFoldState {
  return {
    structuredPayload: null,
    structuredIsNonFailedLifecycle: false,
    fallbackAfterStructured: null,
    latestErrorPayload: null,
  };
}

function isSubagentRecord(payload: Record<string, unknown>): boolean {
  return Array.isArray(payload.agentPath) && payload.agentPath.length > 0;
}

function isStructuredProviderRecord(record: Pick<StreamRecord, 'kind' | 'payload'>): boolean {
  if (!isRecord(record.payload) || isSubagentRecord(record.payload)) return false;
  const payload = record.payload;
  const event = typeof payload.event === 'string' ? payload.event : undefined;
  if (event !== undefined && isTeardownErrorEvent(event)) return false;
  if (record.kind === 'lifecycle') return event === 'turn_ended';
  if (record.kind !== 'error') return false;
  if (event === 'turn_ended' || event === 'control_rejected') return true;
  return typeof payload.failure === 'string' || typeof payload.code === 'string';
}

function isFallbackErrorRecord(record: Pick<StreamRecord, 'kind' | 'payload'>): boolean {
  if (record.kind !== 'error' || !isRecord(record.payload)) return false;
  if (isSubagentRecord(record.payload)) return false;
  const event = record.payload.event;
  if (event === 'runner_refused') return false;
  return typeof event !== 'string' || !isTeardownErrorEvent(event);
}

export function foldProviderFailureRecord(
  state: ProviderFailureFoldState,
  record: Pick<StreamRecord, 'kind' | 'payload'>,
): void {
  if (record.kind === 'error' && isRecord(record.payload)) {
    state.latestErrorPayload = record.payload;
  }
  if (isStructuredProviderRecord(record)) {
    const payload = record.payload as Record<string, unknown>;
    const outcome = typeof payload.outcome === 'string' ? payload.outcome : payload.state;
    state.structuredPayload = payload;
    state.structuredIsNonFailedLifecycle = record.kind === 'lifecycle' && outcome !== 'failed';
    state.fallbackAfterStructured = null;
    return;
  }
  if (isFallbackErrorRecord(record)) {
    state.fallbackAfterStructured = record.payload as Record<string, unknown>;
  }
}

export function resolveProviderFailurePayload(
  state: ProviderFailureFoldState,
): Record<string, unknown> | null {
  if (state.structuredPayload !== null) {
    return state.structuredIsNonFailedLifecycle
      ? state.fallbackAfterStructured
      : state.structuredPayload;
  }
  return state.fallbackAfterStructured;
}
