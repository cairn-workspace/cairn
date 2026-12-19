import { describe, expect, test } from 'vitest';
import {
  type FastReconnectSseState,
  openFastReconnectSse,
  type SseFrame,
} from '../src/api/sse-reconnect.js';

function createListenerTarget(extra: { visibilityState?: DocumentVisibilityState } = {}) {
  const listeners = new Map<string, Set<() => void>>();
  return {
    ...extra,
    addEventListener(type: string, fn: () => void) {
      let set = listeners.get(type);
      if (!set) {
        set = new Set();
        listeners.set(type, set);
      }
      set.add(fn);
    },
    removeEventListener(type: string, fn: () => void) {
      listeners.get(type)?.delete(fn);
    },
    emit(type: string) {
      for (const fn of [...(listeners.get(type) ?? [])]) fn();
    },
    count(type: string) {
      return listeners.get(type)?.size ?? 0;
    },
  };
}

describe('openFastReconnectSse 410 Gone terminal disposal', () => {
  test('disposes handle and detaches online/visibilitychange listeners before awaiting onCursorExpired', async () => {
    const win = createListenerTarget();
    const doc = createListenerTarget({ visibilityState: 'visible' });
    const states: FastReconnectSseState[] = [];
    const frames: SseFrame[] = [];
    let fetchCalls = 0;
    let releaseCursorExpired: (() => void) | null = null;
    const cursorExpiredEntered = new Promise<void>((resolve) => {
      releaseCursorExpired = resolve;
    });
    let resolveExpiredHook!: () => void;
    const expiredHookDone = new Promise<void>((resolve) => {
      resolveExpiredHook = resolve;
    });

    const handle = openFastReconnectSse({
      url: '/api/events',
      initialLastEventId: '10',
      initialAfterSeq: 10,
      windowTarget: win,
      documentTarget: doc,
      fetchImpl: async () => {
        fetchCalls += 1;
        return new Response(null, { status: 410 });
      },
      onEvent: (frame) => frames.push(frame),
      onStateChange: (next) => states.push(next),
      onCursorExpired: async () => {
        releaseCursorExpired?.();
        await expiredHookDone;
      },
    });

    await cursorExpiredEntered;

    expect(states).toEqual(['closed']);
    expect(win.count('online')).toBe(0);
    expect(doc.count('visibilitychange')).toBe(0);
    expect(handle.getLastEventId()).toBeNull();
    expect(handle.getAfterSeq()).toBeNull();

    win.emit('online');
    doc.emit('visibilitychange');
    handle.reconnectNow();
    await Promise.resolve();

    expect(fetchCalls).toBe(1);
    expect(states).toEqual(['closed']);
    expect(frames).toEqual([]);

    resolveExpiredHook();
    await Promise.resolve();
    handle.close();
    expect(fetchCalls).toBe(1);
  });
});
