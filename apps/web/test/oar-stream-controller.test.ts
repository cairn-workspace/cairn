import {
  EMPTY_STREAM_SUMMARY,
  foldStreamSummary,
  type OarSessionRecordsResponse,
  type StreamRecord,
  type StreamViewCheckpoint,
} from '@cairn/shared';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { StreamSourceSink, StreamTransport } from '../src/api/sse-connection.js';
import type {
  StreamCache,
  StreamCacheSaveInput,
  StreamCacheSnapshot,
} from '../src/oar/stream-cache.js';
import type { ReadOarSessionRecordsOptions } from '../src/oar/api.js';
import type { SubscribeOarWorkerStreamOptions } from '../src/oar/stream-client.js';
import { NEWEST_PAGE_RECORDS } from '../src/oar/newest-page.js';
import {
  createOarWorkerStreamController,
  terminalStatusOfRecords,
} from '../src/oar/stream-controller.js';

function record(globalSeq: number, sessionId = 'session-1'): StreamRecord {
  return {
    sessionId,
    runEpoch: 1,
    oarSeq: globalSeq - 1,
    at: globalSeq * 10,
    globalSeq,
    kind: 'assistant',
    payload: { text: `record ${globalSeq}` },
  };
}

function readResponse(records: StreamRecord[], latestGlobalSeq: number): OarSessionRecordsResponse {
  return {
    sessionId: 'session-1',
    records,
    checkpoint: null,
    latestGlobalSeq,
    nextBeforeSeq: null,
    summary: foldStreamSummary(EMPTY_STREAM_SUMMARY, records),
  };
}

function checkpoint(globalSeq: number, sessionId = 'session-1'): StreamViewCheckpoint {
  return {
    sessionId,
    globalSeq,
    viewKind: 'worker',
    state: { scrollTop: globalSeq },
    createdAt: globalSeq * 100,
  };
}

interface FakeCacheOptions {
  snapshot?: StreamCacheSnapshot | null;
  failSave?: boolean;
  failMerge?: boolean;
}

interface FakeCache extends StreamCache {
  saves: { sessionId: string; input: StreamCacheSaveInput }[];
  tails: { sessionId: string; records: readonly StreamRecord[] }[];
}

function createFakeCache(options: FakeCacheOptions = {}): FakeCache {
  const saves: { sessionId: string; input: StreamCacheSaveInput }[] = [];
  const tails: { sessionId: string; records: readonly StreamRecord[] }[] = [];
  return {
    saves,
    tails,
    load: async () => options.snapshot ?? null,
    save: async (sessionId, input = {}) => {
      saves.push({ sessionId, input });
      if (options.failSave === true) throw new Error('cache save failed');
      return null;
    },
    mergeTail: async (sessionId, records) => {
      tails.push({ sessionId, records });
      if (options.failMerge === true) throw new Error('cache merge failed');
      return null;
    },
    remove: async () => undefined,
  };
}

interface FakeSource {
  url: string;
  sink: StreamSourceSink;
  readyState: number;
  closed: boolean;
}

function fakeTransport(): { sources: FakeSource[]; transport: StreamTransport } {
  const sources: FakeSource[] = [];
  const transport: StreamTransport = (url, sink) => {
    const source: FakeSource = { url, sink, readyState: 0, closed: false };
    sources.push(source);
    return {
      get readyState() {
        return source.readyState;
      },
      close: () => {
        source.closed = true;
        source.readyState = 2;
      },
    };
  };
  return { sources, transport };
}

function open(source: FakeSource): void {
  source.readyState = 1;
  source.sink.open();
}

function capturedSubscription() {
  const calls: SubscribeOarWorkerStreamOptions[] = [];
  let closeCount = 0;
  const subscribeStream = (options: SubscribeOarWorkerStreamOptions) => {
    calls.push(options);
    const close = () => {
      closeCount += 1;
    };
    return {
      get afterSeq() {
        return options.afterSeq ?? 0;
      },
      close,
      dispose: close,
    };
  };
  return {
    calls,
    closeCount: () => closeCount,
    subscribeStream,
  };
}

const settled = async (): Promise<void> => {
  for (let index = 0; index < 12; index += 1) await Promise.resolve();
};

afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
});

describe('OAR worker stream controller', () => {
  it('initial-reads the worker window and subscribes from the loaded afterSeq cursor', async () => {
    const readWindow = vi.fn(async () => readResponse([record(7), record(8)], 9));
    const subscription = capturedSubscription();

    const controller = createOarWorkerStreamController({
      sessionId: 'session-1',
      afterSeq: 6,
      limit: 2,
      readWindow,
      subscribeStream: subscription.subscribeStream,
      sendInput: vi.fn(),
    });

    expect(controller.getState().status).toBe('loading');
    await settled();

    expect(readWindow).toHaveBeenCalledWith('session-1', {
      viewKind: 'worker',
      afterSeq: 6,
      limit: 2,
    });
    expect(subscription.calls).toHaveLength(1);
    expect(subscription.calls[0]?.afterSeq).toBe(8);
    expect(controller.getState().afterSeq).toBe(8);
    expect(controller.getState().records.map((row) => row.globalSeq)).toEqual([7, 8]);
    controller.dispose();
  });

  it('merges overlapping live records by globalSeq and maps them in stream order', async () => {
    const subscription = capturedSubscription();
    const controller = createOarWorkerStreamController({
      sessionId: 'session-1',
      readWindow: async () => readResponse([record(3), record(1), record(2)], 3),
      subscribeStream: subscription.subscribeStream,
      sendInput: vi.fn(),
    });
    await settled();

    subscription.calls[0]?.onRecords([record(2), record(4), record(5), record(4)]);

    expect(controller.getState().records.map((row) => row.globalSeq)).toEqual([1, 2, 3, 4, 5]);
    expect(controller.getState().items.map((row) => row.globalSeq)).toEqual([1, 2, 3, 4, 5]);
    expect(controller.getState().items[0]?.kind).toBe('assistant');
    expect(controller.getState().afterSeq).toBe(5);
    controller.dispose();
  });

  it('reports loading, live, and reconnecting from real transport transitions without network access', async () => {
    vi.useFakeTimers();
    const { sources, transport } = fakeTransport();
    const controller = createOarWorkerStreamController({
      sessionId: 'session-1',
      readWindow: async () => readResponse([record(1)], 1),
      resolveTarget: async ({ afterSeq }) => ({
        url: `/stream?afterSeq=${afterSeq}`,
        transport,
      }),
      sendInput: vi.fn(),
    });
    await settled();

    const first = sources[0];
    if (first === undefined) throw new Error('expected a fake stream source');
    expect(first.url).toBe('/stream?afterSeq=1');
    expect(controller.getState().status).toBe('loading');

    open(first);
    expect(controller.getState().status).toBe('live');

    first.readyState = 2;
    first.sink.error();
    expect(controller.getState().status).toBe('reconnecting');

    await vi.advanceTimersByTimeAsync(1_000);
    await settled();
    const second = sources[1];
    if (second === undefined) throw new Error('expected a reconnected fake stream source');
    open(second);
    expect(controller.getState().status).toBe('live');

    controller.dispose();
  });

  it('surfaces initial read failure as an error and does not subscribe', async () => {
    const failure = new Error('read failed');
    const subscription = capturedSubscription();
    const controller = createOarWorkerStreamController({
      sessionId: 'session-1',
      readWindow: async () => {
        throw failure;
      },
      subscribeStream: subscription.subscribeStream,
      sendInput: vi.fn(),
    });
    await settled();

    expect(controller.getState().status).toBe('error');
    expect(controller.getState().error).toBe(failure);
    expect(subscription.calls).toHaveLength(0);
    controller.dispose();
  });

  it('closes and disposes idempotently and ignores late live records', async () => {
    const subscription = capturedSubscription();
    const controller = createOarWorkerStreamController({
      sessionId: 'session-1',
      readWindow: async () => readResponse([record(1)], 1),
      subscribeStream: subscription.subscribeStream,
      sendInput: vi.fn(),
    });
    await settled();

    controller.close();
    controller.dispose();
    controller.close();
    subscription.calls[0]?.onRecords([record(2)]);

    expect(subscription.closeCount()).toBe(1);
    expect(controller.getState().records.map((row) => row.globalSeq)).toEqual([1]);
  });

  it('sends owner input with an explicit or generated clientMessageId', async () => {
    const sendInput = vi.fn(async () => ({ ok: true as const }));
    const controller = createOarWorkerStreamController({
      sessionId: 'session-1',
      readWindow: async () => readResponse([], 0),
      subscribeStream: capturedSubscription().subscribeStream,
      sendInput,
      createClientMessageId: () => 'generated-client-1',
    });
    await settled();

    await expect(controller.sendInput('Continue with the tests')).resolves.toEqual({
      clientMessageId: 'generated-client-1',
    });
    await controller.sendInput('Retry the same input', { clientMessageId: 'retry-client-1' });

    expect(sendInput).toHaveBeenNthCalledWith(1, 'session-1', {
      text: 'Continue with the tests',
      clientMessageId: 'generated-client-1',
    });
    expect(sendInput).toHaveBeenNthCalledWith(2, 'session-1', {
      text: 'Retry the same input',
      clientMessageId: 'retry-client-1',
    });
    controller.dispose();
  });

  it('hydrates cached checkpoint and tail before the initial read resolves', async () => {
    let resolveRead: (response: OarSessionRecordsResponse) => void = () => undefined;
    const readWindow = vi.fn(
      () =>
        new Promise<OarSessionRecordsResponse>((resolve) => {
          resolveRead = resolve;
        }),
    );
    const cache = createFakeCache({
      snapshot: {
        sessionId: 'session-1',
        checkpoint: checkpoint(5),
        records: [record(3), record(4), record(5)],
        updatedAt: 1_000,
      },
    });
    const subscription = capturedSubscription();
    const controller = createOarWorkerStreamController({
      sessionId: 'session-1',
      readWindow,
      subscribeStream: subscription.subscribeStream,
      sendInput: vi.fn(),
      cache,
    });
    await settled();

    expect(controller.getState().status).toBe('loading');
    expect(controller.getState().records.map((row) => row.globalSeq)).toEqual([3, 4, 5]);
    expect(controller.getState().items.map((row) => row.globalSeq)).toEqual([3, 4, 5]);
    expect(controller.getState().afterSeq).toBe(5);
    expect(readWindow).toHaveBeenCalledTimes(1);
    expect(subscription.calls).toHaveLength(0);

    resolveRead(readResponse([record(3), record(4), record(5), record(6)], 6));
    await settled();

    expect(controller.getState().records.map((row) => row.globalSeq)).toEqual([3, 4, 5, 6]);
    expect(controller.getState().afterSeq).toBe(6);
    expect(subscription.calls[0]?.afterSeq).toBe(6);
    controller.dispose();
  });

  it('opens on the newest page and drops cached rows the page does not reach, so no middle goes missing', async () => {
    const reads: ReadOarSessionRecordsOptions[] = [];
    const readWindow = vi.fn(
      async (_sessionId: string, opts: ReadOarSessionRecordsOptions): Promise<OarSessionRecordsResponse> => {
        reads.push(opts);
        return opts.beforeSeq === undefined
          ? { ...readResponse([record(500), record(501)], 501), nextBeforeSeq: 500 }
          : { ...readResponse([record(498), record(499)], 501), nextBeforeSeq: 498 };
      },
    );
    const cache = createFakeCache({
      snapshot: {
        sessionId: 'session-1',
        checkpoint: null,
        records: [record(3), record(4), record(5)],
        updatedAt: 1_000,
      },
    });
    const controller = createOarWorkerStreamController({
      sessionId: 'session-1',
      readWindow,
      subscribeStream: capturedSubscription().subscribeStream,
      sendInput: vi.fn(),
      cache,
    });
    await settled();

    expect(reads[0]).toEqual({ viewKind: 'worker', limit: NEWEST_PAGE_RECORDS });
    expect(controller.getState().records.map((row) => row.globalSeq)).toEqual([500, 501]);
    expect(controller.getState().hasOlder).toBe(true);

    await controller.loadOlder?.();

    expect(reads[1]).toEqual({ viewKind: 'worker', beforeSeq: 500 });
    expect(controller.getState().records.map((row) => row.globalSeq)).toEqual([
      498, 499, 500, 501,
    ]);
    controller.dispose();
  });

  it('persists the committed initial read and incrementally persists live batches', async () => {
    const subscription = capturedSubscription();
    const cache = createFakeCache();
    const initialCheckpoint = checkpoint(2);
    const controller = createOarWorkerStreamController({
      sessionId: 'session-1',
      readWindow: async () => ({
        ...readResponse([record(1), record(2)], 2),
        checkpoint: initialCheckpoint,
      }),
      subscribeStream: subscription.subscribeStream,
      sendInput: vi.fn(),
      cache,
    });
    await settled();

    expect(cache.saves).toHaveLength(1);
    expect(cache.saves[0]?.sessionId).toBe('session-1');
    expect(cache.saves[0]?.input.checkpoint).toEqual(initialCheckpoint);
    expect(cache.saves[0]?.input.records?.map((row) => row.globalSeq)).toEqual([1, 2]);

    subscription.calls[0]?.onRecords([record(3), record(4)]);
    expect(controller.getState().records.map((row) => row.globalSeq)).toEqual([1, 2, 3, 4]);
    await settled();

    expect(cache.tails).toHaveLength(1);
    expect(cache.tails[0]?.records.map((row) => row.globalSeq)).toEqual([3, 4]);

    subscription.calls[0]?.onRecords([record(5)]);
    await settled();

    expect(cache.tails).toHaveLength(2);
    expect(cache.tails[1]?.records.map((row) => row.globalSeq)).toEqual([5]);
    expect(controller.getState().records.map((row) => row.globalSeq)).toEqual([1, 2, 3, 4, 5]);

    const liveCheckpoint = checkpoint(5);
    subscription.calls[0]?.onCheckpoint?.(liveCheckpoint);
    await settled();

    expect(cache.saves).toHaveLength(2);
    expect(cache.saves[1]?.input.checkpoint).toEqual(liveCheckpoint);
    controller.dispose();
  });

  it('keeps live UI updates when recoverable cache writes fail', async () => {
    const debug = vi.spyOn(console, 'debug').mockImplementation(() => undefined);
    const subscription = capturedSubscription();
    const cache = createFakeCache({ failSave: true, failMerge: true });
    const controller = createOarWorkerStreamController({
      sessionId: 'session-1',
      readWindow: async () => readResponse([record(1), record(2)], 2),
      subscribeStream: subscription.subscribeStream,
      sendInput: vi.fn(),
      cache,
    });
    await settled();

    expect(controller.getState().records.map((row) => row.globalSeq)).toEqual([1, 2]);

    subscription.calls[0]?.onRecords([record(3)]);
    expect(controller.getState().records.map((row) => row.globalSeq)).toEqual([1, 2, 3]);
    await settled();

    expect(cache.tails).toHaveLength(1);
    expect(debug).toHaveBeenCalledWith('cairn: recoverable operation failed', expect.any(Error));
    controller.dispose();
  });

  it('pages older records backwards from the earliest globalSeq and settles hasOlder honestly', async () => {
    const subscription = capturedSubscription();
    const beforeSeqs: (number | undefined)[] = [];
    let resolveOlder: (response: OarSessionRecordsResponse) => void = () => undefined;
    let olderPages = 0;
    const readWindow = vi.fn(
      async (_sessionId: string, opts: ReadOarSessionRecordsOptions): Promise<OarSessionRecordsResponse> => {
        beforeSeqs.push(opts.beforeSeq);
        if (opts.beforeSeq === undefined) {
          return { ...readResponse([record(7), record(8)], 9), nextBeforeSeq: 7 };
        }
        olderPages += 1;
        if (olderPages === 1) {
          return new Promise<OarSessionRecordsResponse>((resolve) => {
            resolveOlder = resolve;
          });
        }
        return { ...readResponse([record(1), record(2), record(3)], 9), nextBeforeSeq: null };
      },
    );
    const controller = createOarWorkerStreamController({
      sessionId: 'session-1',
      readWindow,
      subscribeStream: subscription.subscribeStream,
      sendInput: vi.fn(),
    });
    await settled();

    expect(controller.getState().hasOlder).toBe(true);
    expect(controller.getState().loadingOlder).toBe(false);

    const loadOlder = controller.loadOlder;
    if (loadOlder === undefined) throw new Error('expected loadOlder');
    const firstPage = loadOlder();
    await settled();

    expect(controller.getState().loadingOlder).toBe(true);

    resolveOlder({ ...readResponse([record(4), record(5), record(6)], 9), nextBeforeSeq: 4 });
    await firstPage;

    expect(controller.getState().loadingOlder).toBe(false);
    expect(beforeSeqs).toEqual([undefined, 7]);
    expect(controller.getState().records.map((row) => row.globalSeq)).toEqual([4, 5, 6, 7, 8]);
    expect(controller.getState().olderLoaded).toBe(true);
    expect(controller.getState().hasOlder).toBe(true);
    expect(controller.getState().afterSeq).toBe(8);

    await loadOlder();

    expect(beforeSeqs).toEqual([undefined, 7, 4]);
    expect(controller.getState().records.map((row) => row.globalSeq)).toEqual([
      1, 2, 3, 4, 5, 6, 7, 8,
    ]);
    expect(controller.getState().hasOlder).toBe(false);

    const readsAfterSettle = beforeSeqs.length;
    await loadOlder();

    expect(beforeSeqs).toHaveLength(readsAfterSettle);
    controller.dispose();
  });

  it('preserves live SSE records that arrive while loadOlder is awaiting readWindow (#5832)', async () => {
    let onLiveRecords: ((records: StreamRecord[]) => void) | undefined;
    let resolveOlder!: (response: OarSessionRecordsResponse) => void;
    const readWindow = vi.fn(
      async (_sessionId: string, opts: ReadOarSessionRecordsOptions): Promise<OarSessionRecordsResponse> => {
        if (opts.beforeSeq === undefined) {
          return { ...readResponse([record(2)], 2), nextBeforeSeq: 2 };
        }
        return new Promise<OarSessionRecordsResponse>((resolve) => {
          resolveOlder = resolve;
        });
      },
    );
    const controller = createOarWorkerStreamController({
      sessionId: 'session-1',
      readWindow,
      subscribeStream: (opts) => {
        onLiveRecords = opts.onRecords;
        return { afterSeq: opts.afterSeq ?? 0, close: vi.fn(), dispose: vi.fn() };
      },
      sendInput: vi.fn(),
    });
    await settled();

    const loadOlder = controller.loadOlder;
    if (loadOlder === undefined) throw new Error('expected loadOlder');
    const pendingOlder = loadOlder();
    await settled();

    onLiveRecords?.([record(3)]);
    expect(controller.getState().records.map((row) => row.globalSeq)).toEqual([2, 3]);
    expect(controller.getState().afterSeq).toBe(3);

    resolveOlder({ ...readResponse([record(1)], 2), nextBeforeSeq: null });
    await pendingOlder;

    expect(controller.getState().records.map((row) => row.globalSeq)).toEqual([1, 2, 3]);
    expect(controller.getState().afterSeq).toBe(3);
    expect(controller.getState().loadingOlder).toBe(false);
    expect(controller.getState().hasOlder).toBe(false);
    controller.dispose();
  });

  it('a newest page holding only frames the task view never shows pages back to the task\'s real messages before it goes live', async () => {
    const subscription = capturedSubscription();
    const frame = (globalSeq: number): StreamRecord => ({
      ...record(globalSeq),
      kind: 'raw',
      payload: { frameType: 'message_update', native: { type: 'message_update' } },
    });
    const beforeSeqs: (number | undefined)[] = [];
    const readWindow = vi.fn(
      async (_sessionId: string, opts: ReadOarSessionRecordsOptions): Promise<OarSessionRecordsResponse> => {
        beforeSeqs.push(opts.beforeSeq);
        if (opts.beforeSeq === undefined) {
          return { ...readResponse([frame(8), frame(9), frame(10)], 10), nextBeforeSeq: 8 };
        }
        if (opts.beforeSeq === 8) {
          return { ...readResponse([frame(5), frame(6), frame(7)], 10), nextBeforeSeq: 5 };
        }
        return { ...readResponse([record(3), record(4)], 10), nextBeforeSeq: 3 };
      },
    );
    let shownWhenLive: string[] = [];
    const controller = createOarWorkerStreamController({
      sessionId: 'session-1',
      readWindow,
      subscribeStream: (subscribeOptions) => {
        shownWhenLive = controller.getState().items.map((item) => item.kind);
        return subscription.subscribeStream(subscribeOptions);
      },
      sendInput: vi.fn(),
    });
    await settled();

    expect(shownWhenLive).toContain('assistant');
    expect(beforeSeqs).toEqual([undefined, 8, 5]);
    expect(controller.getState().records.map((row) => row.globalSeq)).toEqual([
      3, 4, 5, 6, 7, 8, 9, 10,
    ]);
    expect(controller.getState().hasOlder).toBe(true);
    expect(subscription.calls[0]?.afterSeq).toBe(10);
    controller.dispose();
  });

  it('surfaces a failed older read as a retryable error and clears it on retry', async () => {
    const debug = vi.spyOn(console, 'debug').mockImplementation(() => undefined);
    const subscription = capturedSubscription();
    let olderAttempts = 0;
    const readWindow = vi.fn(
      async (_sessionId: string, opts: ReadOarSessionRecordsOptions): Promise<OarSessionRecordsResponse> => {
        if (opts.beforeSeq === undefined) {
          return { ...readResponse([record(7), record(8)], 9), nextBeforeSeq: 7 };
        }
        olderAttempts += 1;
        if (olderAttempts === 1) throw new Error('older page failed');
        return { ...readResponse([record(5), record(6)], 9), nextBeforeSeq: null };
      },
    );
    const controller = createOarWorkerStreamController({
      sessionId: 'session-1',
      readWindow,
      subscribeStream: subscription.subscribeStream,
      sendInput: vi.fn(),
    });
    await settled();

    const loadOlder = controller.loadOlder;
    if (loadOlder === undefined) throw new Error('expected loadOlder');

    await loadOlder();

    expect(controller.getState().loadingOlder).toBe(false);
    expect(controller.getState().loadOlderError).toBe('older page failed');
    expect(controller.getState().hasOlder).toBe(true);
    expect(controller.getState().olderLoaded).toBe(false);
    expect(controller.getState().records.map((row) => row.globalSeq)).toEqual([7, 8]);
    expect(debug).toHaveBeenCalledWith('cairn: older page read failed', expect.any(Error));

    await loadOlder();

    expect(controller.getState().loadOlderError).toBeNull();
    expect(controller.getState().olderLoaded).toBe(true);
    expect(controller.getState().hasOlder).toBe(false);
    expect(controller.getState().records.map((row) => row.globalSeq)).toEqual([5, 6, 7, 8]);
    controller.dispose();
  });

  it('dedupes overlapping older pages without dropping live records or rewinding afterSeq', async () => {
    const subscription = capturedSubscription();
    const readWindow = vi.fn(
      async (_sessionId: string, opts: ReadOarSessionRecordsOptions): Promise<OarSessionRecordsResponse> => {
        if (opts.beforeSeq === undefined) {
          return { ...readResponse([record(6), record(7)], 7), nextBeforeSeq: 6 };
        }
        return { ...readResponse([record(4), record(5), record(6)], 7), nextBeforeSeq: null };
      },
    );
    const controller = createOarWorkerStreamController({
      sessionId: 'session-1',
      readWindow,
      subscribeStream: subscription.subscribeStream,
      sendInput: vi.fn(),
    });
    await settled();

    subscription.calls[0]?.onRecords([record(8)]);
    expect(controller.getState().records.map((row) => row.globalSeq)).toEqual([6, 7, 8]);
    expect(controller.getState().afterSeq).toBe(8);

    const loadOlder = controller.loadOlder;
    if (loadOlder === undefined) throw new Error('expected loadOlder');
    await loadOlder();

    expect(readWindow).toHaveBeenLastCalledWith('session-1', {
      viewKind: 'worker',
      beforeSeq: 6,
    });
    expect(controller.getState().records.map((row) => row.globalSeq)).toEqual([4, 5, 6, 7, 8]);
    expect(controller.getState().items.map((row) => row.globalSeq)).toEqual([4, 5, 6, 7, 8]);
    expect(controller.getState().afterSeq).toBe(8);
    expect(controller.getState().hasOlder).toBe(false);
    controller.dispose();
  });
});

function terminalRecord(
  globalSeq: number,
  kind: 'lifecycle' | 'error' | 'assistant' | 'tool',
  payload: Record<string, unknown>,
): StreamRecord {
  return {
    sessionId: 'session-1',
    runEpoch: 1,
    oarSeq: globalSeq - 1,
    at: globalSeq * 10,
    globalSeq,
    kind,
    payload,
  };
}

describe('terminalStatusOfRecords', () => {
  it('stays empty while the stream carries no terminal outcome', () => {
    expect(terminalStatusOfRecords([terminalRecord(1, 'assistant', { text: 'working' })])).toBeNull();
    expect(
      terminalStatusOfRecords([terminalRecord(1, 'lifecycle', { event: 'turn_started' })]),
    ).toBeNull();
  });

  it('reads completed from a lifecycle turn end', () => {
    expect(
      terminalStatusOfRecords([terminalRecord(1, 'lifecycle', { outcome: 'completed' })]),
    ).toBe('completed');
  });

  it('reads rate_limited from an error status or a nested failure', () => {
    expect(
      terminalStatusOfRecords([terminalRecord(1, 'error', { status: 'rate_limited' })]),
    ).toBe('rate_limited');
    expect(
      terminalStatusOfRecords([
        terminalRecord(1, 'error', { outcome: { failure: 'rate_limited' } }),
      ]),
    ).toBe('rate_limited');
  });

  it('follows the last terminal outcome in stream order', () => {
    const records = [
      terminalRecord(1, 'lifecycle', { outcome: 'completed' }),
      terminalRecord(2, 'error', { status: 'rate_limited' }),
    ];
    expect(terminalStatusOfRecords(records)).toBe('rate_limited');
    expect(terminalStatusOfRecords([...records].reverse())).toBe('completed');
  });

  it('clears completed when same-epoch warm_idle follow-up resumes and ignores post-turn git_receipt', () => {
    const done = terminalRecord(1, 'lifecycle', { event: 'turn_ended', outcome: 'completed' });
    const receipt = terminalRecord(2, 'tool', {
      type: 'git_receipt',
      name: 'git_receipt',
      output: {
        branch: 'cairn/task-1',
        headSha: 'a'.repeat(40),
        ahead: 0,
        files: [],
        pushed: false,
        reason: 'no_changes',
      },
    });
    const delivered = terminalRecord(3, 'lifecycle', {
      event: 'input_delivery',
      clientMessageId: 'cm-1',
      outcome: 'landed',
    });
    const nextDone = terminalRecord(4, 'lifecycle', { event: 'turn_ended', outcome: 'completed' });

    expect(terminalStatusOfRecords([done, receipt])).toBe('completed');
    expect(terminalStatusOfRecords([done, receipt, delivered])).toBeNull();
    expect(terminalStatusOfRecords([done, receipt, delivered, nextDone])).toBe('completed');
  });

  it('backfills missing records on gap and buffers concurrent live records without a hole', async () => {
    let resolveBackfill!: (r: OarSessionRecordsResponse) => void;
    const readWindow = vi.fn()
      .mockResolvedValueOnce(readResponse([record(1)], 1))
      .mockReturnValueOnce(new Promise<OarSessionRecordsResponse>((r) => { resolveBackfill = r; }));
    const cache = createFakeCache();
    const sub = capturedSubscription();
    const ctrl = createOarWorkerStreamController({ sessionId: 'session-1', readWindow, subscribeStream: sub.subscribeStream, cache });
    await settled();
    const call = sub.calls[0];
    expect(call?.onGap).toBeTypeOf('function');
    call?.onGap?.({ afterSeq: 1, expectedSeq: 3 });
    call?.onRecords([record(3)]);
    await settled();
    expect(ctrl.getState().records.map((x) => x.globalSeq)).toEqual([1]);
    expect(ctrl.getState().afterSeq).toBe(1);
    expect(cache.tails).toEqual([]);
    resolveBackfill(readResponse([record(2)], 3));
    await settled();
    expect(readWindow).toHaveBeenCalledTimes(2);
    expect(readWindow).toHaveBeenNthCalledWith(2, 'session-1', { viewKind: 'worker', afterSeq: 1 });
    expect(ctrl.getState().records.map((x) => x.globalSeq)).toEqual([1, 2, 3]);
    expect(ctrl.getState().afterSeq).toBe(3);
    expect(cache.tails.map((e) => e.records.map((x) => x.globalSeq))).toEqual([[2, 3]]);
    ctrl.close();
  });

  it('withholds buffered records when gap backfill fails and recovers on a subsequent gap', async () => {
    const readWindow = vi.fn()
      .mockResolvedValueOnce(readResponse([record(1)], 1))
      .mockRejectedValueOnce(new Error('network blip'))
      .mockResolvedValueOnce(readResponse([record(2), record(3)], 3));
    const cache = createFakeCache();
    const sub = capturedSubscription();
    const ctrl = createOarWorkerStreamController({ sessionId: 'session-1', readWindow, subscribeStream: sub.subscribeStream, cache });
    await settled();
    const call = sub.calls[0];
    call?.onGap?.({ afterSeq: 1, expectedSeq: 3 });
    call?.onRecords([record(3)]);
    await settled();
    expect(ctrl.getState().records.map((x) => x.globalSeq)).toEqual([1]);
    expect(ctrl.getState().status).toBe('reconnecting');
    expect(cache.tails).toEqual([]);
    call?.onGap?.({ afterSeq: 1, expectedSeq: 3 });
    await settled();
    expect(ctrl.getState().records.map((x) => x.globalSeq)).toEqual([1, 2, 3]);
    expect(ctrl.getState().afterSeq).toBe(3);
    expect(cache.tails.map((e) => e.records.map((x) => x.globalSeq))).toEqual([[2, 3]]);
    ctrl.close();
  });
});
