import { type AssistantErrorMessage, failedAssistantMessage } from '../models/pi-runtime.js';

export function streamEventCarriesContent(event: { type: string; delta?: string }): boolean {
  if (event.type === 'done' || event.type === 'toolcall_start') return true;
  return typeof event.delta === 'string' && event.delta.length > 0;
}

export async function pipeStreamRetriedBeforeContent<
  Event extends { type: string; delta?: string },
  Err,
>(
  start: () => AsyncIterable<Event>,
  isError: (event: Event) => Err | undefined,
  retry: (error: Err) => boolean,
  push: (event: Event) => void,
): Promise<void> {
  const held: Event[] = [];
  let streaming = false;
  for await (const event of start()) {
    const error = isError(event);
    if (error !== undefined && !streaming) {
      if (retry(error)) {
        for await (const next of start()) push(next);
        return;
      }
      for (const earlier of held) push(earlier);
      push(event);
      return;
    }
    if (!streaming && streamEventCarriesContent(event)) {
      streaming = true;
      for (const earlier of held.splice(0)) push(earlier);
    }
    if (streaming) push(event);
    else held.push(event);
  }
}

type StreamEventOf<Stream> =
  Stream extends AsyncIterable<infer Event extends { type: string; delta?: string }>
    ? Event
    : { type: string; delta?: string };

type StreamErrorOf<Event> =
  Extract<Event, { type: 'error' }> extends { error: infer Err } ? Err : unknown;

export function retriedAssistantStream<
  ModelRef extends { api: string; provider: string; id: string },
  Stream extends AsyncIterable<{ type: string; delta?: string }> & {
    push(event: never): void;
    end(message?: AssistantErrorMessage): void;
  },
>(
  createStream: () => Stream,
  model: ModelRef,
  start: () => Stream,
  retry: (error: StreamErrorOf<StreamEventOf<Stream>>) => boolean,
): Stream {
  type Event = StreamEventOf<Stream>;
  type Err = StreamErrorOf<Event>;
  const out = createStream();
  void pipeStreamRetriedBeforeContent(
    start as () => AsyncIterable<Event>,
    (event) => (event.type === 'error' ? (event as Event & { error?: Err }).error : undefined),
    retry,
    (event) => (out.push as (event: Event) => void)(event),
  ).catch((error) => out.end(failedAssistantMessage(model, error)));
  return out;
}
