import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest';
import {
  type FastReconnectSseState,
  openFastReconnectSse,
  type SseDocumentVisibilityState,
  type SseFrame,
} from '../src/protocol/sse-reconnect.js';

function sseStream(chunks: string[], keepOpen = false): ReadableStream<Uint8Array> {
  const encoder = new TextEncoder();
  let index = 0;
  return new ReadableStream<Uint8Array>({
    pull(controller) {
      if (index < chunks.length) {
        controller.enqueue(encoder.encode(chunks[index] ?? ''));
        index += 1;
        return;
      }
      if (!keepOpen) {
        controller.close();
      }
    },
  });
}

class FakeWakeTarget {
  private readonly listeners = new Map<string, Set<() => void>>();
  visibilityState?: SseDocumentVisibilityState;

  constructor(visibilityState?: SseDocumentVisibilityState) {
    this.visibilityState = visibilityState;
  }

  addEventListener(type: string, listener: () => void): void {
    let set = this.listeners.get(type);
    if (!set) {
      set = new Set();
      this.listeners.set(type, set);
    }
    set.add(listener);
  }

  removeEventListener(type: string, listener: () => void): void {
    this.listeners.get(type)?.delete(listener);
  }

  dispatch(type: string): void {
    for (const listener of [...(this.listeners.get(type) ?? [])]) {
      listener();
    }
  }

  listenerCount(type: string): number {
    return this.listeners.get(type)?.size ?? 0;
  }
}

describe('openFastReconnectSse', () => {
  beforeEach(() => {
    vi.useFakeTimers();
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  test('parses SSE frames and forwards Last-Event-ID and afterSeq on reconnect', async () => {
    const requests: Array<{ url: string; headers: Record<string, string> }> = [];
    const frames: SseFrame[] = [];
    let attempt = 0;

    const fetchMock: typeof fetch = vi.fn(async (input, init) => {
      attempt += 1;
      const url = typeof input === 'string' ? input : input.toString();
      const headers = (init?.headers ?? {}) as Record<string, string>;
      requests.push({ url, headers });

      if (attempt === 1) {
        return new Response(sseStream(['id: 41\nevent: delta\ndata: {"ok":true}\n\n']), {
          status: 200,
          headers: { 'content-type': 'text/event-stream' },
        });
      }
      return new Response(sseStream(['id: 42\ndata: {"done":true}\n\n'], true), {
        status: 200,
        headers: { 'content-type': 'text/event-stream' },
      });
    });

    const handle = openFastReconnectSse({
      url: '/api/chief/stream?scope=main#tail',
      baseBackoffMs: 100,
      fetchImpl: fetchMock,
      windowTarget: null,
      documentTarget: null,
      onEvent: (frame) => frames.push(frame),
    });

    await vi.advanceTimersByTimeAsync(0);
    expect(frames).toEqual([{ id: '41', event: 'delta', data: '{"ok":true}' }]);
    expect(handle.getLastEventId()).toBe('41');
    expect(handle.getAfterSeq()).toBe(41);

    await vi.advanceTimersByTimeAsync(100);
    expect(requests).toHaveLength(2);
    expect(requests[1]?.url).toBe('/api/chief/stream?scope=main&afterSeq=41#tail');
    expect(requests[1]?.headers['Last-Event-ID']).toBe('41');
    expect(frames).toHaveLength(2);
    expect(handle.getLastEventId()).toBe('42');
    expect(handle.getAfterSeq()).toBe(42);

    handle.close();
  });

  test('applies exponential backoff capped at maxBackoffMs and resets backoff after open', async () => {
    let calls = 0;
    const errors: unknown[] = [];
    const states: FastReconnectSseState[] = [];

    const fetchMock: typeof fetch = vi.fn(async () => {
      calls += 1;
      if (calls <= 3) {
        throw new Error(`transient ${calls}`);
      }
      if (calls === 4) {
        return new Response(sseStream(['id: 1\ndata: recovered\n\n']), { status: 200 });
      }
      return new Response(sseStream([], true), { status: 200 });
    });

    const handle = openFastReconnectSse({
      url: '/api/chief/stream',
      baseBackoffMs: 100,
      maxBackoffMs: 250,
      fetchImpl: fetchMock,
      windowTarget: null,
      documentTarget: null,
      onEvent: () => {},
      onError: (err) => errors.push(err),
      onStateChange: (next) => states.push(next),
    });

    await vi.advanceTimersByTimeAsync(0);
    expect(calls).toBe(1);

    await vi.advanceTimersByTimeAsync(99);
    expect(calls).toBe(1);
    await vi.advanceTimersByTimeAsync(1);
    expect(calls).toBe(2);

    await vi.advanceTimersByTimeAsync(199);
    expect(calls).toBe(2);
    await vi.advanceTimersByTimeAsync(1);
    expect(calls).toBe(3);

    await vi.advanceTimersByTimeAsync(249);
    expect(calls).toBe(3);
    await vi.advanceTimersByTimeAsync(1);
    expect(calls).toBe(4);
    expect(errors).toHaveLength(3);

    await vi.advanceTimersByTimeAsync(100);
    expect(calls).toBe(5);
    expect(states).toContain('open');

    handle.close();
    expect(states.at(-1)).toBe('closed');
  });

  test('triggers 0ms immediate reconnect on visible visibilitychange and online events', async () => {
    const win = new FakeWakeTarget();
    const doc = new FakeWakeTarget('hidden');
    let calls = 0;

    const fetchMock: typeof fetch = vi.fn(async () => {
      calls += 1;
      if (calls === 1) {
        throw new Error('offline');
      }
      return new Response(sseStream(['id: 1\ndata: ok\n\n'], true), { status: 200 });
    });

    const handle = openFastReconnectSse({
      url: '/api/chief/stream',
      baseBackoffMs: 10_000,
      fetchImpl: fetchMock,
      windowTarget: win,
      documentTarget: doc,
      onEvent: () => {},
    });

    await vi.advanceTimersByTimeAsync(0);
    expect(calls).toBe(1);

    doc.dispatch('visibilitychange');
    await vi.advanceTimersByTimeAsync(0);
    expect(calls).toBe(1);

    doc.visibilityState = 'visible';
    doc.dispatch('visibilitychange');
    await vi.advanceTimersByTimeAsync(0);
    expect(calls).toBe(2);

    win.dispatch('online');
    await vi.advanceTimersByTimeAsync(0);
    expect(calls).toBe(3);

    handle.close();
    expect(win.listenerCount('online')).toBe(0);
    expect(doc.listenerCount('visibilitychange')).toBe(0);
  });

  test('disposes listeners and resets cursor on HTTP 410 Gone', async () => {
    const win = new FakeWakeTarget();
    const doc = new FakeWakeTarget('visible');
    let expiredCalls = 0;
    let fetchCalls = 0;

    const fetchMock: typeof fetch = vi.fn(async () => {
      fetchCalls += 1;
      return new Response('cursor expired', { status: 410 });
    });

    const handle = openFastReconnectSse({
      url: '/api/chief/stream',
      initialLastEventId: '99',
      initialAfterSeq: 99,
      baseBackoffMs: 50,
      fetchImpl: fetchMock,
      windowTarget: win,
      documentTarget: doc,
      onEvent: () => {},
      onCursorExpired: () => {
        expiredCalls += 1;
      },
    });

    await vi.advanceTimersByTimeAsync(0);
    expect(fetchCalls).toBe(1);
    expect(expiredCalls).toBe(1);
    expect(handle.getLastEventId()).toBeNull();
    expect(handle.getAfterSeq()).toBeNull();
    expect(win.listenerCount('online')).toBe(0);
    expect(doc.listenerCount('visibilitychange')).toBe(0);

    await vi.advanceTimersByTimeAsync(5_000);
    expect(fetchCalls).toBe(1);
  });

  test('invokes onHeartbeat for SSE comment lines without emitting events', async () => {
    const frames: SseFrame[] = [];
    let heartbeats = 0;

    const fetchMock: typeof fetch = vi.fn(async () => {
      return new Response(sseStream([': open\n\n: ping\n\nid: 7\ndata: {"ok":true}\n\n'], true), {
        status: 200,
        headers: { 'content-type': 'text/event-stream' },
      });
    });

    const handle = openFastReconnectSse({
      url: '/api/oar/sessions/s1/events',
      fetchImpl: fetchMock,
      windowTarget: null,
      documentTarget: null,
      onHeartbeat: () => {
        heartbeats += 1;
      },
      onEvent: (frame) => frames.push(frame),
    });

    await vi.advanceTimersByTimeAsync(0);
    expect(heartbeats).toBe(2);
    expect(frames).toEqual([{ id: '7', event: 'message', data: '{"ok":true}' }]);

    handle.close();
  });
});
