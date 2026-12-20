import { describe, expect, it, vi } from 'vitest';
import {
  connect,
  type StreamGuards,
  type StreamSource,
  type StreamTarget,
  type StreamTransport,
} from '../src/api/sse-connection.js';

interface Deferred<T> {
  promise: Promise<T>;
  resolve: (value: T) => void;
  reject: (reason?: unknown) => void;
}

function deferred<T>(): Deferred<T> {
  let resolve!: (value: T) => void;
  let reject!: (reason?: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

const flush = async (): Promise<void> => {
  for (let i = 0; i < 6; i += 1) await Promise.resolve();
};

function createTracker() {
  const sources: Array<{ id: number; url: string; closed: boolean }> = [];
  const transport: StreamTransport = (url, sink) => {
    const entry = { id: sources.length + 1, url, closed: false };
    sources.push(entry);
    const source: StreamSource = {
      get readyState() {
        return entry.closed ? 2 : 1;
      },
      close() {
        entry.closed = true;
      },
    };
    queueMicrotask(() => {
      if (!entry.closed) sink.open();
    });
    return source;
  };
  return {
    sources,
    transport,
    openSources: () => sources.filter((s) => !s.closed),
  };
}

describe('sse-connection async open + wake hint race (#5665)', () => {
  it('does not open a duplicate transport when unforced wake fires while path() is in flight', async () => {
    const tracker = createTracker();
    const pending: Array<Deferred<StreamTarget>> = [];
    const wakeRef: { current: ((forced: boolean) => void) | null } = { current: null };
    const guards: StreamGuards = { inFlight: () => false, reconcile: () => {} };

    const disconnect = connect(
      () => {
        const d = deferred<StreamTarget>();
        pending.push(d);
        return d.promise;
      },
      () => {},
      guards,
      {
        onWakeHint: (fn) => {
          wakeRef.current = fn;
          return () => {
            wakeRef.current = null;
          };
        },
      },
    );

    expect(pending).toHaveLength(1);
    wakeRef.current?.(false);
    expect(pending).toHaveLength(1);

    pending[0]?.resolve({ url: '/api/teams/t1/stream?ticket=1', transport: tracker.transport });
    await flush();

    expect(tracker.sources).toHaveLength(1);
    expect(tracker.openSources()).toHaveLength(1);

    disconnect();
    expect(tracker.openSources()).toHaveLength(0);
  });

  it('ignores superseded in-flight path() resolutions and rejections after forced wake without leaking sockets', async () => {
    const tracker = createTracker();
    const pending: Array<Deferred<StreamTarget>> = [];
    const wakeRef: { current: ((forced: boolean) => void) | null } = { current: null };
    const onAttemptFailed = vi.fn();
    const guards: StreamGuards = {
      inFlight: () => false,
      reconcile: () => {},
      onAttemptFailed,
    };

    const disconnect = connect(
      () => {
        const d = deferred<StreamTarget>();
        pending.push(d);
        return d.promise;
      },
      () => {},
      guards,
      {
        onWakeHint: (fn) => {
          wakeRef.current = fn;
          return () => {
            wakeRef.current = null;
          };
        },
      },
    );

    expect(pending).toHaveLength(1);
    wakeRef.current?.(true);
    expect(pending).toHaveLength(2);

    pending[0]?.resolve({ url: '/api/teams/t1/stream?ticket=stale', transport: tracker.transport });
    await flush();
    expect(tracker.sources).toHaveLength(0);

    pending[1]?.resolve({ url: '/api/teams/t1/stream?ticket=fresh', transport: tracker.transport });
    await flush();
    expect(tracker.sources).toHaveLength(1);
    expect(tracker.sources[0]?.url).toContain('ticket=fresh');
    expect(tracker.openSources()).toHaveLength(1);
    expect(onAttemptFailed).not.toHaveBeenCalled();

    disconnect();
    expect(tracker.openSources()).toHaveLength(0);
  });

  it('ignores late rejection from a superseded path() attempt', async () => {
    const tracker = createTracker();
    const pending: Array<Deferred<StreamTarget>> = [];
    const wakeRef: { current: ((forced: boolean) => void) | null } = { current: null };
    const onAttemptFailed = vi.fn();
    const guards: StreamGuards = {
      inFlight: () => false,
      reconcile: () => {},
      onAttemptFailed,
    };

    const disconnect = connect(
      () => {
        const d = deferred<StreamTarget>();
        pending.push(d);
        return d.promise;
      },
      () => {},
      guards,
      {
        onWakeHint: (fn) => {
          wakeRef.current = fn;
          return () => {
            wakeRef.current = null;
          };
        },
      },
    );

    wakeRef.current?.(true);
    expect(pending).toHaveLength(2);

    pending[0]?.reject(new Error('stale ticket failure'));
    await flush();
    expect(onAttemptFailed).not.toHaveBeenCalled();

    pending[1]?.resolve({ url: '/api/teams/t1/stream?ticket=fresh2', transport: tracker.transport });
    await flush();
    expect(tracker.openSources()).toHaveLength(1);

    disconnect();
    expect(tracker.openSources()).toHaveLength(0);
  });
});
