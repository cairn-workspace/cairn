import type { ControlOutcome, RawEvent, Session } from '@cairn/oar-runtime';

export type AssistantFrameEvent = Extract<RawEvent, { kind: 'frame' }>['body']['events'][number];
type SessionRequestBody = Extract<RawEvent, { kind: 'request' }>['body'];
type SessionDeliverResult = Awaited<ReturnType<Session['deliver']>>;
type SessionCompactionOutcome = Awaited<ReturnType<NonNullable<Session['compact']>>>;

export function createFakeCoordinatorSession(opts: {
  id: string;
  onPrompt: (input: string, emit: (events: readonly AssistantFrameEvent[]) => void) => void;
  onDeliver?: (text: string) => void;
  deliverInputId?: string;
  onCompact?: () => void;
  onDispose?: () => void;
  onReady?: (emit: (events: readonly AssistantFrameEvent[]) => void) => void;
}): Session {
  const observers = new Set<(record: RawEvent) => void>();
  let seq = 0;
  const emit = (events: readonly AssistantFrameEvent[]) => {
    const frame: RawEvent = {
      kind: 'frame',
      seq: seq++,
      receivedAt: Date.now(),
      sessionId: opts.id,
      agentPath: [],
      body: { type: 'assistant', native: {}, events: [...events] },
    };
    for (const observer of observers) observer(frame);
  };
  const accepted = (prefix: string, body: SessionRequestBody): ControlOutcome => {
    const reqSeq = seq++;
    const requestId = `${prefix}-${reqSeq}`;
    return {
      kind: 'accepted',
      seq: reqSeq,
      requestId,
      request: {
        kind: 'request',
        seq: reqSeq,
        receivedAt: Date.now(),
        sessionId: opts.id,
        agentPath: [],
        id: requestId,
        direction: 'toRuntime',
        body,
      },
      response: {
        kind: 'response',
        seq: seq++,
        receivedAt: Date.now(),
        sessionId: opts.id,
        agentPath: [],
        requestId,
        body: { kind: 'accepted' },
      },
    };
  };
  opts.onReady?.(emit);
  const fakeSession: Pick<
    Session,
    'id' | 'rawEvents' | 'prompt' | 'deliver' | 'abort' | 'dispose'
  > &
    Pick<Partial<Session>, 'compact'> = {
    id: opts.id,
    rawEvents(observer) {
      observers.add(observer);
      return () => observers.delete(observer);
    },
    async prompt(input) {
      opts.onPrompt(input, emit);
      return accepted('p', { kind: 'prompt', input });
    },
    async deliver(input): Promise<SessionDeliverResult> {
      opts.onDeliver?.(input);
      return {
        landed: 'queued',
        inputId: opts.deliverInputId ?? 'x',
        result: accepted('d', { kind: 'queue', input }),
      };
    },
    async abort() {
      return accepted('a', { kind: 'abort' });
    },
    ...(opts.onCompact !== undefined
      ? {
          async compact(): Promise<SessionCompactionOutcome> {
            opts.onCompact?.();
            const ctrl = accepted('c', { kind: 'compact' });
            return {
              kind: 'completed',
              request: ctrl.request,
              response: ctrl.response,
              frame: {
                kind: 'frame',
                seq: seq++,
                receivedAt: Date.now(),
                sessionId: opts.id,
                agentPath: [],
                body: { type: 'assistant', native: {}, events: [] },
              },
            };
          },
        }
      : {}),
    async dispose() {
      opts.onDispose?.();
    },
  };
  return fakeSession as Session;
}
