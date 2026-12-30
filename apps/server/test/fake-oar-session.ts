import type {
  AvailableInstallation,
  CompactionOutcome,
  ControlOutcome,
  DeliverResult,
  Frame,
  RawEvent,
  RejectionCode,
  RequestRecord,
  ResponseRecord,
  Runtime,
  Session,
  SessionCapabilities,
} from '@botiverse/oar';
import { createCoordinatorRuntimeRegistry } from '../src/services/coordinator/oar-coordinator-runtime.js';

export const DEFAULT_FAKE_CAPABILITIES: SessionCapabilities = {
  queue: { durable: false },
  attribution: 'none',
  images: false,
};

const FAKE_REQUEST: RequestRecord = {
  kind: 'request',
  seq: 0,
  receivedAt: 0,
  sessionId: 'fake',
  agentPath: [],
  id: 'req-0',
  direction: 'toRuntime',
  body: { kind: 'abort' },
};

const FAKE_ACCEPTED_RESPONSE: ResponseRecord = {
  kind: 'response',
  seq: 1,
  receivedAt: 0,
  sessionId: 'fake',
  agentPath: [],
  requestId: 'req-0',
  body: { kind: 'accepted' },
};

const FAKE_FRAME: Frame = {
  kind: 'frame',
  seq: 1,
  receivedAt: 0,
  sessionId: 'fake',
  agentPath: [],
  body: { type: 'assistant', native: {}, events: [] },
};

export const FAKE_ACCEPTED: ControlOutcome = {
  kind: 'accepted',
  seq: 0,
  requestId: 'req-0',
  request: FAKE_REQUEST,
  response: FAKE_ACCEPTED_RESPONSE,
};

export const FAKE_COMPACTED: CompactionOutcome = {
  kind: 'completed',
  request: FAKE_REQUEST,
  frame: FAKE_FRAME,
};

export function makeFakeRejected(
  code: RejectionCode,
  reason: string,
  requestId = 'req-0',
): Extract<ControlOutcome, { readonly kind: 'rejected' }> {
  return {
    kind: 'rejected',
    seq: 0,
    requestId,
    code,
    reason,
    request: { ...FAKE_REQUEST, id: requestId },
    response: {
      ...FAKE_ACCEPTED_RESPONSE,
      requestId,
      body: { kind: 'rejected', code, reason },
    },
  };
}

const QUEUED_DELIVER: DeliverResult = {
  landed: 'queued',
  inputId: 'x',
  result: FAKE_ACCEPTED,
};

export function makeFakeSession(overrides: Partial<Session> & { readonly id: string }): Session {
  return {
    placement: null,
    capabilities: DEFAULT_FAKE_CAPABILITIES,
    async prompt() {
      return FAKE_ACCEPTED;
    },
    async queue() {
      return FAKE_ACCEPTED;
    },
    async abort() {
      return FAKE_ACCEPTED;
    },
    async deliver() {
      return QUEUED_DELIVER;
    },
    async steerOrQueue() {
      return { landed: 'queued', result: FAKE_ACCEPTED };
    },
    rawEvents() {
      return () => {};
    },
    events() {
      return () => {};
    },
    records(): readonly RawEvent[] {
      return [];
    },
    graph() {
      return { nodes: [], edges: [] };
    },
    model() {
      return { value: null, seq: -1 };
    },
    effort() {
      return { value: null, seq: -1 };
    },
    serviceTier() {
      return { value: null, seq: -1 };
    },
    usage() {
      return { value: { total: null }, seq: -1 };
    },
    contextUsage() {
      return { value: null, seq: -1 };
    },
    status() {
      return { value: { kind: 'idle' }, seq: -1 };
    },
    async dispose() {},
    ...overrides,
  };
}

export function makeAvailableInstallation(
  overrides?: Partial<AvailableInstallation>,
): AvailableInstallation {
  return {
    kind: 'available',
    via: 'executable',
    command: '/bin/fake',
    version: '1.0.0',
    ...overrides,
  };
}

type CoordinatorRuntimeId = Parameters<
  ReturnType<typeof createCoordinatorRuntimeRegistry>['get']
>[0];

export function makeFakeRuntime(
  overrides: Partial<Runtime> & { readonly id: string },
  options?: { readonly baseId?: CoordinatorRuntimeId; readonly omitInstallation?: boolean },
): Runtime {
  const base = createCoordinatorRuntimeRegistry().get(options?.baseId ?? 'antigravity');
  const runtime: Runtime = {
    ...base,
    async installation() {
      return makeAvailableInstallation();
    },
    ...overrides,
  };
  if (options?.omitInstallation === true) {
    const { installation: _omitted, ...withoutInstallation } = runtime;
    return withoutInstallation;
  }
  return runtime;
}
