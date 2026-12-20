import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest';
import { openFastReconnectSse, type SseFrame } from '../src/api/sse-reconnect.js';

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

class FakeEventTarget {
  private readonly listeners = new Map<string, Set<() => void>>();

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
    for (const listener of this.listeners.get(type) ?? []) {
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
      url: '/api/chief/stream',
      baseBackoffMs: 100,
      fetchImpl: fetchMock,
      windowTarget: null,
      documentTarget: null,
      onEvent: (frame) => frames.push(frame),
    });

    await vi.advanceTimersByTimeAsync(0);
    expect(frames).toHaveLength(1);
    expect(frames[0]).toEqual({ id: '41', event: 'delta', data: '{"ok":true}' });
    expect(handle.getLastEventId()).toBe('41');
    expect(handle.getAfterSeq()).toBe(41);

    await vi.advanceTimersByTimeAsync(100);
    expect(requests).toHaveLength(2);
    expect(requests[1]?.url).toBe('/api/chief/stream?afterSeq=41');
    expect(requests[1]?.headers['Last-Event-ID']).toBe('41');
    expect(frames).toHaveLength(2);
    expect(handle.getLastEventId()).toBe('42');
    expect(handle.getAfterSeq()).toBe(42);

    handle.close();
  });

  test('triggers 0ms immediate reconnect on visibilitychange (visible) and window online', async () => {
    const win = new FakeEventTarget();
    const doc = Object.assign(new FakeEventTarget(), {
      visibilityState: 'hidden' as DocumentVisibilityState,
    });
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

    // Hidden visibilitychange must NOT reconnect.
    doc.dispatch('visibilitychange');
    await vi.advanceTimersByTimeAsync(0);
    expect(calls).toBe(1);

    // Visible visibilitychange triggers 0ms immediate reconnect without waiting 10_000ms.
    doc.visibilityState = 'visible';
    doc.dispatch('visibilitychange');
    await vi.advanceTimersByTimeAsync(0);
    expect(calls).toBe(2);

    // Window online event also triggers 0ms immediate reconnect.
    win.dispatch('online');
    await vi.advanceTimersByTimeAsync(0);
    expect(calls).toBe(3);

    handle.close();
    expect(win.listenerCount('online')).toBe(0);
    expect(doc.listenerCount('visibilitychange')).toBe(0);
  });

  test('uses exponential backoff on transient network errors', async () => {
    let calls = 0;
    const errors: unknown[] = [];

    const fetchMock: typeof fetch = vi.fn(async () => {
      calls += 1;
      throw new Error(`network fail ${calls}`);
    });

    const handle = openFastReconnectSse({
      url: '/api/chief/stream',
      baseBackoffMs: 100,
      maxBackoffMs: 400,
      fetchImpl: fetchMock,
      windowTarget: null,
      documentTarget: null,
      onEvent: () => {},
      onError: (err) => errors.push(err),
    });

    await vi.advanceTimersByTimeAsync(0);
    expect(calls).toBe(1);

    // 100ms backoff
    await vi.advanceTimersByTimeAsync(99);
    expect(calls).toBe(1);
    await vi.advanceTimersByTimeAsync(1);
    expect(calls).toBe(2);

    // 200ms backoff
    await vi.advanceTimersByTimeAsync(199);
    expect(calls).toBe(2);
    await vi.advanceTimersByTimeAsync(1);
    expect(calls).toBe(3);

    // 400ms capped backoff
    await vi.advanceTimersByTimeAsync(399);
    expect(calls).toBe(3);
    await vi.advanceTimersByTimeAsync(1);
    expect(calls).toBe(4);
    expect(errors).toHaveLength(4);

    handle.close();
  });

  test('calls onCursorExpired and resets cursor on HTTP 410 Gone', async () => {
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
      windowTarget: null,
      documentTarget: null,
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

    // Must not retry with the expired cursor.
    await vi.advanceTimersByTimeAsync(5_000);
    expect(fetchCalls).toBe(1);
  });

  test('preserves multi-line frame across chunk-split CRLF and dispatches complete CR-only frame at EOF', async () => {
    const frames: SseFrame[] = [];
    let attempt = 0;

    const fetchMock: typeof fetch = vi.fn(async () => {
      attempt += 1;
      if (attempt === 1) {
        return new Response(
          sseStream(['id: 10\r\ndata: line1\r', '\ndata: line2\r\n\r\n', 'id: 11\rdata: ok\r\r']),
          {
            status: 200,
            headers: { 'content-type': 'text/event-stream' },
          },
        );
      }
      return new Response(sseStream([], true), { status: 200 });
    });

    const handle = openFastReconnectSse({
      url: '/api/chief/stream',
      baseBackoffMs: 1_000,
      fetchImpl: fetchMock,
      windowTarget: null,
      documentTarget: null,
      onEvent: (frame) => frames.push(frame),
    });

    await vi.advanceTimersByTimeAsync(0);
    expect(frames).toEqual([
      { id: '10', event: 'message', data: 'line1\nline2' },
      { id: '11', event: 'message', data: 'ok' },
    ]);
    expect(handle.getLastEventId()).toBe('11');
    expect(handle.getAfterSeq()).toBe(11);

    handle.close();
  });

  test('discards truncated frame on EOF without advancing Last-Event-ID or afterSeq', async () => {
    const requests: Array<{ url: string; headers: Record<string, string> }> = [];
    const frames: SseFrame[] = [];
    let attempt = 0;

    const fetchMock: typeof fetch = vi.fn(async (input, init) => {
      attempt += 1;
      const url = typeof input === 'string' ? input : input.toString();
      const headers = (init?.headers ?? {}) as Record<string, string>;
      requests.push({ url, headers });
      if (attempt === 1) {
        return new Response(
          sseStream(['id: 41\ndata: ok\n\nid: 42\ndata: {"type":"delta","text":"trunc']),
          {
            status: 200,
            headers: { 'content-type': 'text/event-stream' },
          },
        );
      }
      return new Response(sseStream(['id: 42\ndata: {"type":"delta","text":"full"}\n\n'], true), {
        status: 200,
        headers: { 'content-type': 'text/event-stream' },
      });
    });

    const handle = openFastReconnectSse({
      url: '/api/chief/stream',
      baseBackoffMs: 100,
      fetchImpl: fetchMock,
      windowTarget: null,
      documentTarget: null,
      onEvent: (frame) => frames.push(frame),
    });

    await vi.advanceTimersByTimeAsync(0);
    expect(frames).toEqual([{ id: '41', event: 'message', data: 'ok' }]);
    expect(handle.getLastEventId()).toBe('41');
    expect(handle.getAfterSeq()).toBe(41);

    await vi.advanceTimersByTimeAsync(100);
    expect(requests).toHaveLength(2);
    expect(requests[1]?.url).toBe('/api/chief/stream?afterSeq=41');
    expect(requests[1]?.headers['Last-Event-ID']).toBe('41');
    expect(frames).toEqual([
      { id: '41', event: 'message', data: 'ok' },
      { id: '42', event: 'message', data: '{"type":"delta","text":"full"}' },
    ]);
    expect(handle.getLastEventId()).toBe('42');
    expect(handle.getAfterSeq()).toBe(42);

    handle.close();
  });
});
