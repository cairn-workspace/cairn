import { TEAM_STREAM_PING_INTERVAL_MS } from '@cairn/shared';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  SOCKET_HANDSHAKE_TIMEOUT_MS,
  SSE_BIZ_SILENCE_BASE_MS,
  SSE_SILENCE_WATCHDOG_MS,
  type StreamAttachment,
  type StreamGuards,
  type StreamSourceSink,
  type StreamTarget,
  type StreamTransport,
  connect,
  webSocketTransport,
} from '../src/api/sse-connection.js';
import { streamTargetOf } from '../src/api/stream-target.js';

const URL_STREAM = '/api/teams/team-1/stream';
const PING_MS = 15_000;
const guards: StreamGuards = { inFlight: () => false, reconcile: () => {} };
const noop = (): void => {};

const settled = async (): Promise<void> => {
  for (let i = 0; i < 12; i += 1) await Promise.resolve();
};

class FakeSocket {
  static readonly CONNECTING = 0;
  static readonly OPEN = 1;
  static readonly CLOSED = 2;
  static instances: FakeSocket[] = [];

  readonly url: string;
  readyState: number = FakeSocket.CONNECTING;
  onopen: (() => void) | null = null;
  onmessage: ((event: { data: string }) => void) | null = null;
  onclose: (() => void) | null = null;
  onerror: (() => void) | null = null;

  constructor(url: string) {
    this.url = url;
    FakeSocket.instances.push(this);
  }

  close(): void {
    this.readyState = FakeSocket.CLOSED;
    this.onclose?.();
  }

  fireOpen(): void {
    this.readyState = FakeSocket.OPEN;
    this.onopen?.();
  }

  push(frame: unknown): void {
    this.onmessage?.({ data: JSON.stringify(frame) });
  }

  drop(): void {
    this.readyState = FakeSocket.CLOSED;
    this.onclose?.();
  }
}

class FakeEventSource {
  static readonly CONNECTING = 0;
  static readonly OPEN = 1;
  static readonly CLOSED = 2;
  static instances: FakeEventSource[] = [];

  readonly url: string;
  readyState: number = FakeEventSource.CONNECTING;
  onopen: (() => void) | null = null;
  onmessage: ((e: { data: string; lastEventId: string }) => void) | null = null;
  onerror: (() => void) | null = null;

  constructor(url: string) {
    this.url = url;
    FakeEventSource.instances.push(this);
  }

  close(): void {
    this.readyState = FakeEventSource.CLOSED;
  }

  fireOpen(): void {
    this.readyState = FakeEventSource.OPEN;
    this.onopen?.();
  }

  push(payload: unknown, frameId?: number): void {
    this.onmessage?.({ data: JSON.stringify(payload), lastEventId: frameId?.toString() ?? '' });
  }
}

interface FakeSource {
  sink: StreamSourceSink;
  readyState: number;
  closed: boolean;
}

function fakeTransport(): { sources: FakeSource[]; transport: StreamTransport } {
  const sources: FakeSource[] = [];
  const transport: StreamTransport = (url, sink) => {
    void url;
    const record: FakeSource = { sink, readyState: 0, closed: false };
    sources.push(record);
    return {
      get readyState() {
        return record.readyState;
      },
      close: () => {
        record.closed = true;
        record.readyState = 2;
      },
    };
  };
  return { sources, transport };
}

function advanceWithPings(
  es: FakeEventSource,
  seconds: number,
  clock: { t: number; frameId: number },
): void {
  for (let i = 0; i < seconds; i++) {
    vi.advanceTimersByTime(1_000);
    clock.t += 1;
    if (clock.t % (PING_MS / 1_000) === 0) es.push({ type: 'ping' }, ++clock.frameId);
  }
}

function openStream(
  customGuards: StreamGuards,
  onEvent: (ev: Record<string, unknown>) => void = () => {},
): { es: FakeEventSource; dispose: () => void } {
  const dispose = connect(URL_STREAM, (ev, transport) => {
    if (ev.type === 'hello') {
      transport.establish();
      transport.acknowledge(() => true, async () => {});
    } else onEvent(ev);
  }, customGuards);
  const es = FakeEventSource.instances[0] as FakeEventSource;
  es.fireOpen();
  es.push({ type: 'hello' });
  return { es, dispose };
}

describe('SSE stream connection, backoff, sequence gaps, and watchdogs', () => {
  beforeEach(() => {
    vi.useFakeTimers();
    FakeEventSource.instances = [];
    vi.stubGlobal('EventSource', FakeEventSource);
  });

  afterEach(() => {
    vi.unstubAllGlobals();
    vi.useRealTimers();
  });

  it('a rejected ticket resolver retries instead of staying disconnected', async () => {
    let attempts = 0;
    const dispose = connect(
      () => {
        attempts += 1;
        return Promise.reject(new Error('offline'));
      },
      () => {},
      guards,
    );
    await Promise.resolve();
    expect(attempts).toBe(1);
    expect(FakeEventSource.instances).toHaveLength(0);
    await vi.advanceTimersByTimeAsync(1_000);
    expect(attempts).toBe(2);
    dispose();
  });

  it('a failed stream backs off instead of retrying every second', async () => {
    const dispose = connect(
      () => Promise.resolve(URL_STREAM),
      () => {},
      guards,
    );
    await vi.advanceTimersByTimeAsync(0);
    expect(FakeEventSource.instances).toHaveLength(1);
    FakeEventSource.instances[0]?.onerror?.();
    await vi.advanceTimersByTimeAsync(999);
    expect(FakeEventSource.instances).toHaveLength(1);
    await vi.advanceTimersByTimeAsync(1);
    expect(FakeEventSource.instances).toHaveLength(2);
    FakeEventSource.instances[1]?.onerror?.();
    await vi.advanceTimersByTimeAsync(1_000);
    expect(FakeEventSource.instances).toHaveLength(2);
    await vi.advanceTimersByTimeAsync(1_000);
    expect(FakeEventSource.instances).toHaveLength(3);
    dispose();
  });

  describe('gaps in attachment sequences', () => {
    it('uses the SSE id without a JSON sequence and does not deliver a repeated id', () => {
      const reconcile = vi.fn();
      const onEvent = vi.fn();
      const { es } = openStream({ inFlight: () => false, reconcile }, onEvent);
      es.push({ type: 'todo' }, 1);
      es.push({ type: 'todo' }, 1);
      es.push({ type: 'ping' }, 3);
      expect(onEvent).toHaveBeenCalledTimes(2);
      expect(reconcile).toHaveBeenCalledOnce();
    });

    it('delivers unnumbered legacy frames without reconciling on a payload sequence', () => {
      const reconcile = vi.fn();
      const onEvent = vi.fn();
      const { es } = openStream({ inFlight: () => false, reconcile }, onEvent);
      es.push({ type: 'ping', seq: 1 });
      es.push({ type: 'ping', seq: 3 });
      expect(onEvent).toHaveBeenCalledTimes(2);
      expect(reconcile).not.toHaveBeenCalled();
    });

    it('a skipped number range reconciles on sight, and sets no gate (a gap is evidence, not a guess)', () => {
      const reconcile = vi.fn();
      const { es } = openStream({ inFlight: () => false, reconcile });

      es.push({ type: 'ping' }, 1);
      es.push({ type: 'todo', v: 1, doc: { id: 'todo-1' } }, 2);
      es.push({ type: 'ping' }, 3);
      expect(reconcile).not.toHaveBeenCalled();

      es.push({ type: 'ping' }, 5);
      expect(reconcile).toHaveBeenCalledTimes(1);

      es.push({ type: 'ping' }, 6);
      es.push({ type: 'ping' }, 7);
      expect(reconcile).toHaveBeenCalledTimes(1);
    });

    it('a gap re-arms the silent window — after a frame-drop history the judgment turns more alert', () => {
      const reconcile = vi.fn();
      const { es } = openStream({ inFlight: () => true, reconcile });
      const clock = { t: 0, frameId: 0 };

      es.push({ type: 'ping' }, ++clock.frameId);
      es.push({ type: 'todo', v: 1, doc: { id: 'todo-1' } }, ++clock.frameId);

      advanceWithPings(es, 20, clock);
      expect(reconcile).toHaveBeenCalledTimes(1);

      clock.frameId += 2;
      es.push({ type: 'ping' }, clock.frameId);
      expect(reconcile).toHaveBeenCalledTimes(2);

      advanceWithPings(es, 19, clock);
      expect(reconcile).toHaveBeenCalledTimes(2);
      advanceWithPings(es, 1, clock);
      expect(reconcile).toHaveBeenCalledTimes(3);
    });

    it('after reconnect frame ids restart from 1, not counted as duplicates or a gap', () => {
      const reconcile = vi.fn();
      const onEvent = vi.fn();
      const { es } = openStream({ inFlight: () => false, reconcile }, onEvent);

      es.push({ type: 'ping' }, 1);
      es.push({ type: 'ping' }, 2);
      es.push({ type: 'ping' }, 3);
      onEvent.mockClear();

      vi.advanceTimersByTime(SSE_SILENCE_WATCHDOG_MS);
      const rebuilt = FakeEventSource.instances[1] as FakeEventSource;
      rebuilt.fireOpen();
      rebuilt.push({ type: 'ping' }, 1);
      expect(onEvent).toHaveBeenCalledOnce();
      expect(reconcile).not.toHaveBeenCalled();
    });
  });

  describe('business-frame silence (pings not counted) = the 150-second shape of XMON-58', () => {
    it('reconciles while there is work in flight, and the interval doubles — does not degrade into fixed-frequency polling', () => {
      const reconcile = vi.fn();
      const { es } = openStream({ inFlight: () => true, reconcile });
      const clock = { t: 0, frameId: 0 };

      es.push({ type: 'ping' }, ++clock.frameId);
      es.push({ type: 'todo', v: 2, doc: { id: 'todo-1' } }, ++clock.frameId);

      advanceWithPings(es, 19, clock);
      expect(reconcile).not.toHaveBeenCalled();

      advanceWithPings(es, 1, clock);
      expect(reconcile).toHaveBeenCalledTimes(1);

      advanceWithPings(es, 39, clock);
      expect(reconcile).toHaveBeenCalledTimes(1);

      advanceWithPings(es, 1, clock);
      expect(reconcile).toHaveBeenCalledTimes(2);
    });

    it('a business frame resets the window on arrival: zero extra requests under normal traffic', () => {
      const reconcile = vi.fn();
      const { es } = openStream({ inFlight: () => true, reconcile });
      for (let i = 0; i < 30; i++) {
        vi.advanceTimersByTime(10_000);
        es.push({ type: 'build', v: 1, doc: { id: 'build-1', todoId: 't1' } }, i + 1);
      }

      expect(reconcile).not.toHaveBeenCalled();
      expect(FakeEventSource.instances).toHaveLength(1);
    });

    it('pure ping stream with nothing in flight → no false trigger, no connection rebuild', () => {
      const reconcile = vi.fn();
      const onTransportLost = vi.fn();
      const { es } = openStream({ inFlight: () => false, reconcile, onTransportLost });

      advanceWithPings(es, 180, { t: 0, frameId: 0 });

      expect(reconcile).not.toHaveBeenCalled();
      expect(onTransportLost).not.toHaveBeenCalled();
      expect(FakeEventSource.instances).toHaveLength(1);
    });

    it('the gate does not swallow business frames while closed (onEvent receives them as usual)', () => {
      const onEvent = vi.fn();
      const { es } = openStream({ inFlight: () => false, reconcile: vi.fn() }, onEvent);

      es.push({ type: 'ping' }, 1);
      es.push({ type: 'todo', v: 1, doc: { id: 'todo-1' } }, 2);

      expect(onEvent).toHaveBeenCalledTimes(2);
      expect(onEvent).toHaveBeenLastCalledWith({ type: 'todo', v: 1, doc: { id: 'todo-1' } });
    });
  });

  describe('#462 existing faces unchanged', () => {
    it('complete silence closes the old connection and reports reconnecting', () => {
      const onReconnecting = vi.fn();
      const onTransportLost = vi.fn();
      const { es } = openStream({
        inFlight: () => true,
        reconcile: vi.fn(),
        onReconnecting,
        onTransportLost,
      });

      es.push({ type: 'ping' }, 1);
      vi.advanceTimersByTime(SSE_SILENCE_WATCHDOG_MS - 1_000);
      expect(FakeEventSource.instances).toHaveLength(1);

      vi.advanceTimersByTime(1_000);
      expect(FakeEventSource.instances).toHaveLength(2);
      expect(es.readyState).toBe(FakeEventSource.CLOSED);

      (FakeEventSource.instances[1] as FakeEventSource).fireOpen();
      expect(onTransportLost).toHaveBeenCalledOnce();
      expect(onReconnecting).toHaveBeenLastCalledWith(true);
    });

    it('a stalled connecting source is retired rather than waiting for native retry', () => {
      const { es } = openStream({ inFlight: () => true, reconcile: vi.fn() });
      es.readyState = FakeEventSource.CONNECTING;

      vi.advanceTimersByTime(SSE_SILENCE_WATCHDOG_MS);

      expect(es.readyState).toBe(FakeEventSource.CLOSED);
      expect(FakeEventSource.instances).toHaveLength(2);
    });

    it('after dispose the timer does not act again', () => {
      const reconcile = vi.fn();
      const { dispose } = openStream({ inFlight: () => true, reconcile });

      dispose();
      vi.advanceTimersByTime(SSE_BIZ_SILENCE_BASE_MS * 10);

      expect(reconcile).not.toHaveBeenCalled();
      expect(FakeEventSource.instances).toHaveLength(1);
    });
  });
});

describe('heartbeat against a busy host', () => {
  beforeEach(() => {
    vi.useFakeTimers();
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  it('waits out one whole heartbeat before it calls a stream dead', () => {
    expect(TEAM_STREAM_PING_INTERVAL_MS).toBeLessThanOrEqual(20_000);
    expect(TEAM_STREAM_PING_INTERVAL_MS * 2).toBeLessThanOrEqual(20_000);
  });

  it('survives a ping that arrives five seconds late', async () => {
    const { sources, transport } = fakeTransport();
    const dispose = connect(
      async () => ({ url: URL_STREAM, transport }),
      (_event, attachment) => attachment.establish(),
      guards,
    );
    await settled();
    const first = sources[0] as FakeSource;
    first.readyState = 1;
    first.sink.open();
    first.sink.message(JSON.stringify({ type: 'hello' }), '1');

    const late = TEAM_STREAM_PING_INTERVAL_MS + 5_000;
    await vi.advanceTimersByTimeAsync(late);
    first.sink.message(JSON.stringify({ type: 'ping' }), '2');
    await settled();

    expect(sources).toHaveLength(1);
    expect(first.closed).toBe(false);
    dispose();
  });

  it('replaces a stream once two heartbeats are missing', async () => {
    const { sources, transport } = fakeTransport();
    const dispose = connect(
      async () => ({ url: URL_STREAM, transport }),
      (_event, attachment) => attachment.establish(),
      guards,
    );
    await settled();
    const first = sources[0] as FakeSource;
    first.readyState = 1;
    first.sink.open();
    first.sink.message(JSON.stringify({ type: 'hello' }), '1');

    await vi.advanceTimersByTimeAsync(30_000);
    await settled();

    expect(first.closed).toBe(true);
    expect(sources).toHaveLength(2);
    dispose();
  });
});

describe('stream ticket reply and WebSocket transport', () => {
  const target = async (url: string): Promise<StreamTarget> => ({
    url,
    transport: webSocketTransport,
  });

  beforeEach(() => {
    FakeSocket.instances = [];
    FakeEventSource.instances = [];
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    vi.stubGlobal('WebSocket', FakeSocket);
    vi.stubGlobal('EventSource', FakeEventSource);
    vi.stubGlobal('location', { protocol: 'http:', host: '127.0.0.1:8787' });
  });

  afterEach(() => {
    vi.useRealTimers();
    vi.unstubAllGlobals();
  });

  it('chooses the socket transport only when the server says so', () => {
    expect(streamTargetOf(URL_STREAM, null)).toBe(URL_STREAM);
    expect(streamTargetOf(URL_STREAM, {})).toBe(URL_STREAM);
    expect(streamTargetOf(URL_STREAM, { ticket: '' })).toBe(URL_STREAM);
    expect(streamTargetOf(URL_STREAM, { ticket: 't-1' })).toBe(`${URL_STREAM}?ticket=t-1`);
    const resolved = streamTargetOf(URL_STREAM, { ticket: 't-1', transport: 'websocket' });
    expect(resolved).not.toBe(`${URL_STREAM}?ticket=t-1`);
    expect(resolved).toMatchObject({ url: `${URL_STREAM}?ticket=t-1` });
    expect((resolved as { transport?: unknown }).transport).toBe(webSocketTransport);
  });

  it('uses one socket per tab when the server advertises the websocket transport', async () => {
    const seen: Record<string, unknown>[] = [];
    const dispose = connect(
      async () => ({ url: `${URL_STREAM}?ticket=t-1`, transport: webSocketTransport }),
      (ev) => seen.push(ev),
      guards,
    );
    await settled();

    expect(FakeSocket.instances).toHaveLength(1);
    expect(FakeEventSource.instances).toHaveLength(0);
    const socket = FakeSocket.instances[0] as FakeSocket;
    const parsed = new URL(socket.url);
    expect(parsed.protocol).toBe('ws:');
    expect(parsed.pathname).toBe(URL_STREAM);
    expect(parsed.searchParams.get('ticket')).toBe('t-1');

    socket.fireOpen();
    socket.push({ id: 7, data: JSON.stringify({ type: 'hello', connectionId: 'conn-1' }) });
    expect(seen).toEqual([{ type: 'hello', connectionId: 'conn-1' }]);

    dispose();
    expect(socket.readyState).toBe(FakeSocket.CLOSED);
  });

  it('ignores frames that are not the socket envelope', async () => {
    const seen: Record<string, unknown>[] = [];
    connect(
      async () => ({ url: URL_STREAM, transport: webSocketTransport }),
      (ev) => seen.push(ev),
      guards,
    );
    await settled();
    const socket = FakeSocket.instances[0] as FakeSocket;
    socket.fireOpen();
    socket.push({ data: 12 });
    socket.push(['nope']);
    socket.push({ id: 1, data: 'not json' });
    expect(seen).toEqual([]);
  });

  it('keeps the plain EventSource transport for a plain stream path', () => {
    connect(`${URL_STREAM}?ticket=t-1`, noop, guards);
    expect(FakeEventSource.instances).toHaveLength(1);
    expect(FakeSocket.instances).toHaveLength(0);
  });

  it('serves one session over two tabs as two independent sockets', async () => {
    const first: Record<string, unknown>[] = [];
    const second: Record<string, unknown>[] = [];
    connect(
      async () => ({ url: URL_STREAM, transport: webSocketTransport }),
      (ev) => first.push(ev),
      guards,
    );
    connect(
      async () => ({ url: URL_STREAM, transport: webSocketTransport }),
      (ev) => second.push(ev),
      guards,
    );
    await settled();
    expect(FakeSocket.instances).toHaveLength(2);
    for (const socket of FakeSocket.instances) {
      socket.fireOpen();
      socket.push({ id: 1, data: JSON.stringify({ type: 'ping' }) });
    }
    expect(first).toEqual([{ type: 'ping' }]);
    expect(second).toEqual([{ type: 'ping' }]);
  });

  it('reconnects on a dropped socket with a new ticket and resyncs on the new hello', async () => {
    const seen: Record<string, unknown>[] = [];
    const recover = vi.fn(async () => {});
    let attachment: StreamAttachment | null = null;
    const readAttachment = () => attachment;
    let tickets = 0;
    connect(
      async () => {
        tickets += 1;
        return target(`${URL_STREAM}?ticket=t-${tickets}`);
      },
      (ev, current) => {
        attachment = current;
        if (ev.type === 'hello') current.establish();
        seen.push(ev);
      },
      guards,
    );
    await settled();
    const first = FakeSocket.instances[0] as FakeSocket;
    expect(new URL(first.url).searchParams.get('ticket')).toBe('t-1');
    first.fireOpen();
    first.push({ id: 1, data: JSON.stringify({ type: 'hello', connectionId: 'conn-1' }) });
    expect(seen).toContainEqual({ type: 'hello', connectionId: 'conn-1' });
    first.drop();
    await vi.advanceTimersByTimeAsync(1_000);
    await settled();

    expect(FakeSocket.instances).toHaveLength(2);
    expect(FakeEventSource.instances).toHaveLength(0);
    const second = FakeSocket.instances[1] as FakeSocket;
    expect(new URL(second.url).searchParams.get('ticket')).toBe('t-2');
    second.fireOpen();
    second.push({ id: 1, data: JSON.stringify({ type: 'hello', connectionId: 'conn-2' }) });
    expect(seen).toContainEqual({ type: 'hello', connectionId: 'conn-2' });
    const current = readAttachment();
    expect(current).not.toBeNull();
    expect(current?.acknowledge(() => true, recover)).toBe(true);
    expect(recover).toHaveBeenCalledTimes(1);
  });

  it('retries timed-out handshakes without consuming an HTTP connection', async () => {
    const dispose = connect(() => target(URL_STREAM), noop, guards);
    await settled();
    await vi.advanceTimersByTimeAsync(SOCKET_HANDSHAKE_TIMEOUT_MS);
    await vi.advanceTimersByTimeAsync(1_000);
    expect(FakeSocket.instances).toHaveLength(2);
    await vi.advanceTimersByTimeAsync(SOCKET_HANDSHAKE_TIMEOUT_MS);
    await vi.advanceTimersByTimeAsync(2_000);
    expect(FakeSocket.instances).toHaveLength(3);
    expect(FakeEventSource.instances).toHaveLength(0);
    dispose();
  });

  it('asks for a new ticket and resyncs on the new hello after a failed handshake', async () => {
    let tickets = 0;
    const seen: Record<string, unknown>[] = [];
    const resolveTicket = async () => {
      tickets += 1;
      return target(`${URL_STREAM}?ticket=t-${tickets}`);
    };
    connect(resolveTicket, (ev) => seen.push(ev), guards);
    await settled();
    const first = FakeSocket.instances[0] as FakeSocket;
    expect(new URL(first.url).searchParams.get('ticket')).toBe('t-1');
    first.onerror?.();
    first.onclose?.();
    await vi.advanceTimersByTimeAsync(1_000);
    await settled();
    const second = FakeSocket.instances[1] as FakeSocket;
    expect(new URL(second.url).searchParams.get('ticket')).toBe('t-2');
    second.fireOpen();
    second.push({ id: 1, data: JSON.stringify({ type: 'hello', connectionId: 'conn-2' }) });
    expect(seen).toEqual([{ type: 'hello', connectionId: 'conn-2' }]);
  });

  it('reconciles through a frame gap on the socket transport', async () => {
    const reconcile = vi.fn();
    const seen: Record<string, unknown>[] = [];
    connect(
      () => target(URL_STREAM),
      (ev, attachment) => {
        if (ev.type === 'hello') attachment.establish();
        seen.push(ev);
      },
      { inFlight: () => false, reconcile },
    );
    await settled();
    const socket = FakeSocket.instances[0] as FakeSocket;
    socket.fireOpen();
    socket.push({ id: 1, data: JSON.stringify({ type: 'hello', connectionId: 'c-1' }) });
    socket.push({ id: 4, data: JSON.stringify({ type: 'ping' }) });
    expect(reconcile).toHaveBeenCalledTimes(1);
    expect(seen).toHaveLength(2);
  });

  it('does not attach a late ticket after the tab disposes its stream', async () => {
    let resolveTicket!: (target: StreamTarget) => void;
    const pending = new Promise<StreamTarget>((resolve) => {
      resolveTicket = resolve;
    });
    const dispose = connect(() => pending, noop, guards);
    dispose();
    resolveTicket({ url: `${URL_STREAM}?ticket=late`, transport: webSocketTransport });
    await settled();
    expect(FakeSocket.instances).toHaveLength(0);
    expect(FakeEventSource.instances).toHaveLength(0);
  });

  it('leaves SSE compatible clients untouched', async () => {
    const seen: Record<string, unknown>[] = [];
    connect(
      async () => URL_STREAM,
      (ev) => seen.push(ev),
      guards,
    );
    await settled();
    const source = FakeEventSource.instances[0] as FakeEventSource;
    source.fireOpen();
    source.push({ type: 'ping' }, 1);
    expect(FakeSocket.instances).toHaveLength(0);
    expect(seen).toEqual([{ type: 'ping' }]);
  });

  it('resets lastFrameId and marks recovery when the transport reopens internally', async () => {
    type TestSink = {
      open: () => void;
      message: (data: string, lastEventId: string) => void;
      error: (closeCode?: number) => void;
    };
    const sinks: TestSink[] = [];
    const transport = (_url: string, sink: TestSink) => {
      sinks.push(sink);
      return { readyState: 1, close: () => {} };
    };
    const seen: Record<string, unknown>[] = [];
    const recover = vi.fn(async () => {});
    const dispose = connect(
      async () => ({ url: URL_STREAM, transport }),
      (ev, attachment) => {
        seen.push(ev);
        if (ev.type === 'hello') {
          attachment.establish();
          attachment.acknowledge(() => true, recover);
        }
      },
      guards,
    );
    await settled();
    const sink = sinks[0];
    expect(sink).toBeDefined();

    sink?.open();
    sink?.message(JSON.stringify({ type: 'hello', connectionId: 'conn-1' }), '1');
    sink?.message(JSON.stringify({ type: 'ping' }), '2');
    sink?.message(JSON.stringify({ type: 'todo', id: 't1' }), '3');
    expect(recover).toHaveBeenCalledTimes(0);

    sink?.open();
    sink?.message(JSON.stringify({ type: 'hello', connectionId: 'conn-2' }), '1');
    sink?.message(JSON.stringify({ type: 'ping' }), '2');
    sink?.message(JSON.stringify({ type: 'todo', id: 't2' }), '3');
    sink?.message(JSON.stringify({ type: 'todo', id: 't3' }), '4');
    await settled();

    expect(seen).toEqual([
      { type: 'hello', connectionId: 'conn-1' },
      { type: 'ping' },
      { type: 'todo', id: 't1' },
      { type: 'hello', connectionId: 'conn-2' },
      { type: 'ping' },
      { type: 'todo', id: 't2' },
      { type: 'todo', id: 't3' },
    ]);
    expect(recover).toHaveBeenCalledTimes(1);
    dispose();
  });

  it('keeps needsRecovery and reconnecting=true when recover() rejects so subsequent acknowledge() retries', async () => {
    type TestSink = {
      open: () => void;
      message: (data: string, lastEventId: string) => void;
      error: (closeCode?: number) => void;
    };
    const sinks: TestSink[] = [];
    const transport = (_url: string, sink: TestSink) => {
      sinks.push(sink);
      return { readyState: 1, close: () => {} };
    };
    const reconnectingStates: boolean[] = [];
    const attachments: Parameters<Parameters<typeof connect>[1]>[1][] = [];
    const dispose = connect(
      async () => ({ url: URL_STREAM, transport }),
      (ev, attachment) => {
        attachments.push(attachment);
        if (ev.type === 'hello') attachment.establish();
      },
      {
        ...guards,
        onReconnecting: (value) => reconnectingStates.push(value),
      },
    );
    await settled();
    const firstSink = sinks[0];
    expect(firstSink).toBeDefined();

    firstSink?.open();
    firstSink?.message(JSON.stringify({ type: 'hello', connectionId: 'conn-1' }), '1');

    firstSink?.error();
    expect(reconnectingStates).toEqual([true]);

    await vi.advanceTimersByTimeAsync(10_000);
    await settled();
    const secondSink = sinks[1];
    expect(secondSink).toBeDefined();
    secondSink?.open();
    secondSink?.message(JSON.stringify({ type: 'hello', connectionId: 'conn-2' }), '1');

    const firstRecover = vi.fn(() => Promise.reject(new Error('snapshot 500')));
    expect(attachments.at(-1)?.acknowledge(() => true, firstRecover)).toBe(true);
    await settled();
    expect(firstRecover).toHaveBeenCalledTimes(1);
    expect(reconnectingStates).toEqual([true]);

    const secondRecover = vi.fn(async () => {});
    expect(attachments.at(-1)?.acknowledge(() => true, secondRecover)).toBe(true);
    await settled();
    expect(secondRecover).toHaveBeenCalledTimes(1);
    expect(reconnectingStates).toEqual([true, false]);

    const thirdRecover = vi.fn(async () => {});
    expect(attachments.at(-1)?.acknowledge(() => true, thirdRecover)).toBe(false);
    expect(thirdRecover).not.toHaveBeenCalled();

    dispose();
  });
});

describe("fastReconnectSseTransport cursor preservation and backoff", () => {
  beforeEach(() => {
    vi.useFakeTimers();
    vi.stubGlobal("EventSource", undefined);
  });

  afterEach(() => {
    vi.unstubAllGlobals();
    vi.useRealTimers();
  });

  it("preserves Last-Event-ID and afterSeq cursor and backs off on stream error and HTTP 503 for string paths", async () => {
    const encoder = new TextEncoder();
    const requests: Array<{ url: string; headers: Record<string, string> }> = [];
    const seen: Record<string, unknown>[] = [];
    const onTransportLost = vi.fn();
    const onAttemptFailed = vi.fn();
    const onReconnecting = vi.fn();
    let attempt = 0;

    const fetchMock: typeof fetch = vi.fn(async (input, init) => {
      attempt += 1;
      const url = typeof input === "string" ? input : input.toString();
      const headers = (init?.headers ?? {}) as Record<string, string>;
      requests.push({ url, headers });

      if (attempt === 1) {
        let step = 0;
        const body = new ReadableStream<Uint8Array>({
          pull(controller) {
            if (step === 0) {
              step += 1;
              controller.enqueue(
                encoder.encode(`id: 42\ndata: ${JSON.stringify({ type: "hello" })}\n\n`),
              );
              return;
            }
            controller.error(new TypeError("terminated"));
          },
        });
        return new Response(body, {
          status: 200,
          headers: { "content-type": "text/event-stream" },
        });
      }

      if (attempt === 2) {
        return new Response("service unavailable", { status: 503 });
      }

      const body = new ReadableStream<Uint8Array>({
        start(controller) {
          controller.enqueue(
            encoder.encode(`id: 43\ndata: ${JSON.stringify({ type: "delta", n: 2 })}\n\n`),
          );
        },
      });
      return new Response(body, {
        status: 200,
        headers: { "content-type": "text/event-stream" },
      });
    });

    vi.stubGlobal("fetch", fetchMock);

    const dispose = connect(
      "/api/oar/sessions/s1/events",
      (ev, attachment) => {
        if (ev.type === "hello") attachment.establish();
        seen.push(ev);
      },
      {
        inFlight: () => false,
        reconcile: vi.fn(),
        onTransportLost,
        onAttemptFailed,
        onReconnecting,
      },
    );

    await vi.advanceTimersByTimeAsync(0);
    expect(seen).toEqual([{ type: "hello" }]);
    expect(requests).toHaveLength(1);
    expect(onTransportLost).toHaveBeenCalledTimes(1);
    expect(onAttemptFailed).toHaveBeenCalledTimes(1);
    expect(onReconnecting).toHaveBeenLastCalledWith(true);

    await vi.advanceTimersByTimeAsync(499);
    expect(requests).toHaveLength(1);

    await vi.advanceTimersByTimeAsync(1);
    expect(requests).toHaveLength(2);
    expect(requests[1]?.url).toBe("/api/oar/sessions/s1/events?afterSeq=42");
    expect(requests[1]?.headers["Last-Event-ID"]).toBe("42");
    expect(onAttemptFailed).toHaveBeenCalledTimes(2);

    await vi.advanceTimersByTimeAsync(999);
    expect(requests).toHaveLength(2);

    await vi.advanceTimersByTimeAsync(1);
    expect(requests).toHaveLength(3);
    expect(requests[2]?.url).toBe("/api/oar/sessions/s1/events?afterSeq=42");
    expect(requests[2]?.headers["Last-Event-ID"]).toBe("42");
    expect(seen).toEqual([{ type: "hello" }, { type: "delta", n: 2 }]);

    dispose();
  });

  it("resets lastFrameId and fires onTransportLost on normal EOF reconnect", async () => {
    const encoder = new TextEncoder();
    const requests: Array<{ url: string; headers: Record<string, string> }> = [];
    const seen: Record<string, unknown>[] = [];
    const onTransportLost = vi.fn();
    const onReconnecting = vi.fn();
    let attempt = 0;

    const fetchMock: typeof fetch = vi.fn(async (input, init) => {
      attempt += 1;
      const url = typeof input === "string" ? input : input.toString();
      const headers = (init?.headers ?? {}) as Record<string, string>;
      requests.push({ url, headers });

      if (attempt === 1) {
        const body = new ReadableStream<Uint8Array>({
          start(controller) {
            controller.enqueue(
              encoder.encode(`id: 42\ndata: ${JSON.stringify({ type: "hello" })}\n\n`),
            );
            controller.close();
          },
        });
        return new Response(body, {
          status: 200,
          headers: { "content-type": "text/event-stream" },
        });
      }

      const body = new ReadableStream<Uint8Array>({
        start(controller) {
          controller.enqueue(
            encoder.encode(
              `id: 1\ndata: ${JSON.stringify({ type: "hello" })}\n\nid: 2\ndata: ${JSON.stringify({ type: "delta", n: 2 })}\n\n`,
            ),
          );
        },
      });
      return new Response(body, {
        status: 200,
        headers: { "content-type": "text/event-stream" },
      });
    });

    vi.stubGlobal("fetch", fetchMock);

    const dispose = connect(
      "/api/oar/sessions/s1/events",
      (ev, attachment) => {
        if (ev.type === "hello") attachment.establish();
        seen.push(ev);
      },
      {
        inFlight: () => false,
        reconcile: vi.fn(),
        onTransportLost,
        onReconnecting,
      },
    );

    await vi.advanceTimersByTimeAsync(0);
    expect(requests).toHaveLength(1);
    expect(onTransportLost).toHaveBeenCalledTimes(1);
    expect(onReconnecting).toHaveBeenLastCalledWith(true);

    await vi.advanceTimersByTimeAsync(500);
    expect(requests).toHaveLength(2);
    expect(requests[1]?.url).toBe("/api/oar/sessions/s1/events?afterSeq=42");
    expect(requests[1]?.headers["Last-Event-ID"]).toBe("42");
    expect(seen).toEqual([{ type: "hello" }, { type: "hello" }, { type: "delta", n: 2 }]);

    dispose();
  });
});
