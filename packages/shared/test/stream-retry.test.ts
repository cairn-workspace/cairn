import { describe, expect, it, vi } from 'vitest';
import type { AssistantErrorMessage } from '../src/models/pi-runtime.js';
import {
  pipeStreamRetriedBeforeContent,
  retriedAssistantStream,
  streamEventCarriesContent,
} from '../src/protocol/stream-retry.js';

type TestEvent =
  | { type: 'start' }
  | { type: 'text_delta'; delta: string }
  | { type: 'toolcall_start' }
  | { type: 'done' }
  | { type: 'error'; error: { code: string } };

interface MockStream extends AsyncIterable<TestEvent> {
  readonly pushed: TestEvent[];
  readonly ended: Array<AssistantErrorMessage | undefined>;
  push(event: TestEvent): void;
  end(message?: AssistantErrorMessage): void;
}

function createIterable(
  events: readonly TestEvent[],
  throwError?: Error,
): AsyncIterable<TestEvent> {
  return {
    async *[Symbol.asyncIterator]() {
      for (const event of events) {
        yield event;
      }
      if (throwError) {
        throw throwError;
      }
    },
  };
}

function createMockStream(events: readonly TestEvent[] = [], throwError?: Error): MockStream {
  const pushed: TestEvent[] = [];
  const ended: Array<AssistantErrorMessage | undefined> = [];
  const iterable = createIterable(events, throwError);
  return {
    pushed,
    ended,
    push(event: TestEvent) {
      pushed.push(event);
    },
    end(message?: AssistantErrorMessage) {
      ended.push(message);
    },
    [Symbol.asyncIterator]() {
      return iterable[Symbol.asyncIterator]();
    },
  };
}

async function flushMicrotasks(): Promise<void> {
  await new Promise<void>((resolve) => {
    setTimeout(resolve, 0);
  });
}

describe('streamEventCarriesContent', () => {
  it('returns true for done, toolcall_start, and non-empty delta events', () => {
    expect(streamEventCarriesContent({ type: 'done' })).toBe(true);
    expect(streamEventCarriesContent({ type: 'toolcall_start' })).toBe(true);
    expect(streamEventCarriesContent({ type: 'text_delta', delta: 'a' })).toBe(true);
  });

  it('returns false for non-content events and empty or missing deltas', () => {
    expect(streamEventCarriesContent({ type: 'start' })).toBe(false);
    expect(streamEventCarriesContent({ type: 'text_delta', delta: '' })).toBe(false);
    expect(streamEventCarriesContent({ type: 'text_delta' })).toBe(false);
  });
});

describe('pipeStreamRetriedBeforeContent', () => {
  it('retries and discards held pre-content events when an error occurs before content', async () => {
    const attempts: TestEvent[][] = [
      [
        { type: 'start' },
        { type: 'text_delta', delta: '' },
        { type: 'error', error: { code: 'retryable' } },
      ],
      [{ type: 'start' }, { type: 'text_delta', delta: 'hello' }, { type: 'done' }],
    ];
    let calls = 0;
    const pushed: TestEvent[] = [];
    const retry = vi.fn(() => true);

    await pipeStreamRetriedBeforeContent<TestEvent, { code: string }>(
      () => createIterable(attempts[calls++] ?? []),
      (event) => (event.type === 'error' ? event.error : undefined),
      retry,
      (event) => pushed.push(event),
    );

    expect(calls).toBe(2);
    expect(retry).toHaveBeenCalledWith({ code: 'retryable' });
    expect(pushed).toEqual([
      { type: 'start' },
      { type: 'text_delta', delta: 'hello' },
      { type: 'done' },
    ]);
  });

  it('flushes held pre-content events and error when retry returns false', async () => {
    const pushed: TestEvent[] = [];
    const retry = vi.fn(() => false);

    await pipeStreamRetriedBeforeContent<TestEvent, { code: string }>(
      () => createIterable([{ type: 'start' }, { type: 'error', error: { code: 'fatal' } }]),
      (event) => (event.type === 'error' ? event.error : undefined),
      retry,
      (event) => pushed.push(event),
    );

    expect(retry).toHaveBeenCalledWith({ code: 'fatal' });
    expect(pushed).toEqual([{ type: 'start' }, { type: 'error', error: { code: 'fatal' } }]);
  });

  it('does not retry once content has started streaming and flushes held events in order', async () => {
    const pushed: TestEvent[] = [];
    const retry = vi.fn(() => true);
    let calls = 0;

    await pipeStreamRetriedBeforeContent<TestEvent, { code: string }>(
      () => {
        calls += 1;
        return createIterable([
          { type: 'start' },
          { type: 'text_delta', delta: 'hi' },
          { type: 'text_delta', delta: '' },
          { type: 'error', error: { code: 'late' } },
        ]);
      },
      (event) => (event.type === 'error' ? event.error : undefined),
      retry,
      (event) => pushed.push(event),
    );

    expect(calls).toBe(1);
    expect(retry).not.toHaveBeenCalled();
    expect(pushed).toEqual([
      { type: 'start' },
      { type: 'text_delta', delta: 'hi' },
      { type: 'text_delta', delta: '' },
      { type: 'error', error: { code: 'late' } },
    ]);
  });
});

describe('retriedAssistantStream', () => {
  const model = { api: 'openai-responses', provider: 'openai', id: 'gpt-test' };

  it('retries before content on error events and forwards retry events to output stream', async () => {
    const streams = [
      createMockStream([{ type: 'start' }, { type: 'error', error: { code: 'transient' } }]),
      createMockStream([{ type: 'text_delta', delta: 'ok' }, { type: 'done' }]),
    ];
    let index = 0;
    const retry = vi.fn((err: { code: string }) => err.code === 'transient');

    const out = retriedAssistantStream(
      () => createMockStream(),
      model,
      () => streams[index++] ?? createMockStream(),
      retry,
    );

    await flushMicrotasks();

    expect(retry).toHaveBeenCalledWith({ code: 'transient' });
    expect(out.pushed).toEqual([{ type: 'text_delta', delta: 'ok' }, { type: 'done' }]);
    expect(out.ended).toEqual([]);
  });

  it('ends output stream with failedAssistantMessage when the underlying stream throws', async () => {
    const out = retriedAssistantStream(
      () => createMockStream(),
      model,
      () => createMockStream([], new Error('socket closed')),
      () => false,
    );

    await flushMicrotasks();

    expect(out.ended).toHaveLength(1);
    expect(out.ended[0]).toMatchObject({
      role: 'assistant',
      api: model.api,
      provider: model.provider,
      model: model.id,
      stopReason: 'error',
      errorMessage: 'Error: socket closed',
    });
  });
});
