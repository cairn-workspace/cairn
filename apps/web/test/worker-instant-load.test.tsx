import {
  EMPTY_STREAM_SUMMARY,
  foldStreamSummary,
  gitReceiptStreamPayload,
  type OarSessionRecordsResponse,
  type StreamRecord,
} from '@cairn/shared';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { act, createElement, useRef, useState } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { flushSync } from 'react-dom';
import { MemoryRouter } from 'react-router';
import { VirtuosoMockContext } from 'react-virtuoso';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { projectsQueryKey } from '../src/api/hooks.js';
import * as liveData from '../src/api/provider.js';
import { TaskStreamView } from '../src/board/task-stream-view.js';
import { TasksPanel } from '../src/board/tasks-panel.js';
import type { TaskEntry } from '../src/board/tasks-sections.js';
import { TooltipProvider } from '../src/components/ui/tooltip.js';
import { I18nProvider } from '../src/i18n/provider.js';
import {
  NEWEST_PAGE_RECORDS,
  prefetchNewestPage,
  takePrefetchedNewestPage,
} from '../src/oar/newest-page.js';
import type { ReadOarSessionRecordsOptions } from '../src/oar/api.js';
import {
  createWorkerSessionMemoryStore,
  peekWorkerSessionMemory,
  saveWorkerSessionMemory,
  sharedWorkerSessionMemoryStore,
} from '../src/oar/session-memory-store.js';
import type { StreamCache, StreamCacheSnapshot } from '../src/oar/stream-cache.js';
import {
  createOarWorkerStreamController,
  type OarWorkerStreamState,
} from '../src/oar/stream-controller.js';
import type { SubscribeOarWorkerStreamOptions } from '../src/oar/stream-client.js';
import { displayItemOfStreamRecord } from '../src/oar/stream-model.js';
import { useOarWorkerStreamController } from '../src/oar/use-worker-stream.js';
import { VirtuosoStream } from '../src/oar/virtuoso-stream.js';
import { descendants, installDom, TestEvent } from './mini-dom.js';

vi.mock('../src/chief/chief-conversation.js', () => ({
  ChiefConversation: ({ notice }: { notice?: unknown }) =>
    createElement('div', { 'data-testid': 'chief-conversation' }, notice as never),
  ChiefScrollProvider: ({ children }: { children: unknown }) => children,
  useMentionGroups: () => ({ todo: [], agent: [], project: [], skill: [], machine: [] }),
}));

function record(globalSeq: number, sessionId = 'session-1', text = `record ${globalSeq}`): StreamRecord {
  return {
    sessionId,
    runEpoch: 1,
    oarSeq: globalSeq - 1,
    at: globalSeq * 10,
    globalSeq,
    kind: 'assistant',
    payload: { text },
  };
}

function responseOf(
  sessionId: string,
  records: StreamRecord[],
  latestGlobalSeq: number,
  nextBeforeSeq: number | null = null,
): OarSessionRecordsResponse {
  return {
    sessionId,
    records,
    checkpoint: null,
    latestGlobalSeq,
    nextBeforeSeq,
    summary: foldStreamSummary(EMPTY_STREAM_SUMMARY, records),
  };
}

function noopCache(peekValue: StreamCacheSnapshot | null = null): StreamCache {
  return {
    peek: () => peekValue,
    warm: () => undefined,
    load: async () => peekValue,
    save: async () => null,
    mergeTail: async () => null,
    remove: async () => undefined,
  };
}

function StubEventSourceFactory(capturedUrls?: string[]) {
  return class StubEventSource {
    static readonly CONNECTING = 0;
    static readonly OPEN = 1;
    static readonly CLOSED = 2;
    readyState = 1;
    onopen: (() => void) | null = null;
    onerror: (() => void) | null = null;
    onmessage: ((event: MessageEvent) => void) | null = null;
    constructor(readonly url: string) {
      capturedUrls?.push(url);
    }
    addEventListener() {}
    removeEventListener() {}
    close() {
      this.readyState = 2;
    }
  };
}

const roots: Root[] = [];

function mountDomRoot(node: unknown): Root {
  const root = createRoot(node as HTMLElement);
  roots.push(root);
  return root;
}

afterEach(async () => {
  while (roots.length > 0) {
    const root = roots.pop();
    if (root) {
      await act(async () => root.unmount());
    }
  }
  sharedWorkerSessionMemoryStore().clear();
  for (const id of ['pre-1', 'pre-2', 'sess-1', 'sess-2', 'sess-3', 'sess-hover-4']) {
    takePrefetchedNewestPage(id);
  }
  vi.useRealTimers();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

describe('Worker session instant load architecture', () => {
  it('WorkerSessionMemoryStore enforces bounded session LRU and total record limits', () => {
    let clock = 100;
    const store = createWorkerSessionMemoryStore({
      maxSessions: 2,
      maxTotalRecords: 5,
      now: () => ++clock,
    });

    const saveFor = (sessionId: string, seqs: number[]) => {
      const records = seqs.map((seq) => record(seq, sessionId));
      store.save({
        sessionId,
        records,
        items: records.map(displayItemOfStreamRecord),
        afterSeq: seqs.at(-1) ?? 0,
        hasOlder: false,
        olderLoaded: false,
        summary: null,
        updatedAt: ++clock,
      });
    };

    saveFor('s1', [1, 2]);
    saveFor('s2', [1, 2]);
    expect(store.peek('s1')?.sessionId).toBe('s1');
    saveFor('s3', [1, 2]);
    expect(store.peek('s2')).toBeNull();
    expect(store.peek('s1')).not.toBeNull();
    expect(store.peek('s3')).not.toBeNull();
    expect(store.size()).toBe(2);

    const recordBounded = createWorkerSessionMemoryStore({
      maxSessions: 10,
      maxTotalRecords: 4,
      now: () => ++clock,
    });
    const saveBounded = (sessionId: string, count: number) => {
      const records = Array.from({ length: count }, (_, idx) => record(idx + 1, sessionId));
      recordBounded.save({
        sessionId,
        records,
        items: records.map(displayItemOfStreamRecord),
        afterSeq: count,
        hasOlder: false,
        olderLoaded: false,
        summary: null,
        updatedAt: ++clock,
      });
    };
    saveBounded('r1', 2);
    saveBounded('r2', 2);
    saveBounded('r3', 2);
    expect(recordBounded.size()).toBe(2);
    expect(recordBounded.peek('r1')).toBeNull();
    expect(recordBounded.peek('r2')).not.toBeNull();
    expect(recordBounded.peek('r3')).not.toBeNull();
  });

  it('createOarWorkerStreamController hydrates synchronously on frame 0 from memoryStore and cache.peek', () => {
    const memoryStore = createWorkerSessionMemoryStore();
    const memRecords = [record(1, 'mem-s'), record(2, 'mem-s', 'cached reply')];
    memoryStore.save({
      sessionId: 'mem-s',
      records: memRecords,
      items: memRecords.map(displayItemOfStreamRecord),
      afterSeq: 2,
      hasOlder: true,
      olderLoaded: true,
      summary: null,
      updatedAt: 500,
    });

    const controllerFromMem = createOarWorkerStreamController({
      sessionId: 'mem-s',
      memoryStore,
      cache: noopCache(),
      readWindow: () => new Promise(() => undefined),
      subscribeStream: () => ({ afterSeq: 2, close: () => undefined, dispose: () => undefined }),
    });
    expect(controllerFromMem.getState().records).toHaveLength(2);
    expect(controllerFromMem.getState().afterSeq).toBe(2);
    expect(controllerFromMem.getState().hasOlder).toBe(true);
    expect(controllerFromMem.getState().olderLoaded).toBe(true);
    controllerFromMem.close();

    const idbRecords = [record(10, 'peek-s'), record(11, 'peek-s', 'idb reply')];
    const controllerFromPeek = createOarWorkerStreamController({
      sessionId: 'peek-s',
      memoryStore,
      cache: noopCache({
        sessionId: 'peek-s',
        checkpoint: null,
        records: idbRecords,
        updatedAt: 600,
      }),
      readWindow: () => new Promise(() => undefined),
      subscribeStream: () => ({ afterSeq: 11, close: () => undefined, dispose: () => undefined }),
    });
    expect(controllerFromPeek.getState().records).toHaveLength(2);
    expect(controllerFromPeek.getState().items).toHaveLength(2);
    expect(controllerFromPeek.getState().afterSeq).toBe(11);
    controllerFromPeek.close();
  });

  it('useOarWorkerStreamController renders cached records synchronously on mount and session switch', async () => {
    const { host } = installDom();
    const r1 = [record(1, 'hook-s1', 'hook-s1-cached')];
    const r2 = [record(1, 'hook-s2', 'hook-s2-cached')];
    saveWorkerSessionMemory({
      sessionId: 'hook-s1',
      records: r1,
      items: r1.map(displayItemOfStreamRecord),
      afterSeq: 1,
      hasOlder: false,
      olderLoaded: false,
      summary: null,
      updatedAt: 1000,
    });
    saveWorkerSessionMemory({
      sessionId: 'hook-s2',
      records: r2,
      items: r2.map(displayItemOfStreamRecord),
      afterSeq: 1,
      hasOlder: false,
      olderLoaded: false,
      summary: null,
      updatedAt: 1001,
    });

    const statesSeenDuringRender: OarWorkerStreamState[] = [];
    const Probe = ({ sessionId }: { sessionId: string }) => {
      const { state } = useOarWorkerStreamController({ sessionId });
      statesSeenDuringRender.push(state);
      return createElement('div', { 'data-testid': 'probe-text' }, state.records.length);
    };

    vi.stubGlobal(
      'fetch',
      vi.fn(async () => ({
        ok: true,
        status: 200,
        statusText: 'OK',
        json: async () => responseOf('hook-s1', [], 1),
      })),
    );
    vi.stubGlobal('EventSource', StubEventSourceFactory());

    const root = mountDomRoot(host);
    await act(async () => {
      flushSync(() => {
        root.render(createElement(Probe, { sessionId: 'hook-s1' }));
      });
    });
    expect(statesSeenDuringRender[0]?.sessionId).toBe('hook-s1');
    expect(statesSeenDuringRender[0]?.records).toHaveLength(1);
    expect(host.textContent).toBe('1');

    await act(async () => {
      flushSync(() => {
        root.render(createElement(Probe, { sessionId: 'hook-s2' }));
      });
    });
    const afterSwitchState = statesSeenDuringRender.find((s) => s.sessionId === 'hook-s2');
    expect(afterSwitchState?.records).toHaveLength(1);
    expect((afterSwitchState?.records[0]?.payload as { text?: string }).text).toBe(
      'hook-s2-cached',
    );
  });

  it('incremental afterSeq reopen catch-up preserves older history and falls back on large gap', async () => {
    const memoryStore = createWorkerSessionMemoryStore();
    const cachedHistory = [1, 2, 3, 4, 5].map((seq) => record(seq, 'reopen-s'));
    memoryStore.save({
      sessionId: 'reopen-s',
      records: cachedHistory,
      items: cachedHistory.map(displayItemOfStreamRecord),
      afterSeq: 5,
      hasOlder: true,
      olderLoaded: true,
      summary: null,
      updatedAt: 2000,
    });

    const readCalls: ReadOarSessionRecordsOptions[] = [];
    const subscribeCalls: SubscribeOarWorkerStreamOptions[] = [];
    const ctrl = createOarWorkerStreamController({
      sessionId: 'reopen-s',
      memoryStore,
      cache: noopCache(),
      readWindow: async (_sessionId, opts) => {
        readCalls.push(opts);
        return responseOf('reopen-s', [record(6, 'reopen-s'), record(7, 'reopen-s')], 7, 5);
      },
      subscribeStream: (opts) => {
        subscribeCalls.push(opts);
        return {
          afterSeq: opts.afterSeq ?? 0,
          close: () => undefined,
          dispose: () => undefined,
        };
      },
    });
    await vi.waitFor(() => expect(subscribeCalls).toHaveLength(1));
    expect(readCalls).toEqual([{ viewKind: 'worker', afterSeq: 5, limit: 500 }]);
    expect(ctrl.getState().records.map((r) => r.globalSeq)).toEqual([1, 2, 3, 4, 5, 6, 7]);
    expect(ctrl.getState().hasOlder).toBe(true);
    expect(ctrl.getState().olderLoaded).toBe(true);
    expect(subscribeCalls[0]?.afterSeq).toBe(7);
    ctrl.close();

    const gapReads: ReadOarSessionRecordsOptions[] = [];
    const gapSubscribe: SubscribeOarWorkerStreamOptions[] = [];
    const gapDeltaRecords = Array.from({ length: 500 }, (_, i) => record(i + 8, 'reopen-s'));
    const gapLatest = [record(649, 'reopen-s'), record(650, 'reopen-s')];
    const gapCtrl = createOarWorkerStreamController({
      sessionId: 'reopen-s',
      memoryStore,
      cache: noopCache(),
      readWindow: async (_sessionId, opts) => {
        gapReads.push(opts);
        if (opts.afterSeq !== undefined) {
          return responseOf('reopen-s', gapDeltaRecords, 650, null);
        }
        return responseOf('reopen-s', gapLatest, 650, 648);
      },
      subscribeStream: (opts) => {
        gapSubscribe.push(opts);
        return {
          afterSeq: opts.afterSeq ?? 0,
          close: () => undefined,
          dispose: () => undefined,
        };
      },
    });
    await vi.waitFor(() => expect(gapSubscribe).toHaveLength(1));
    expect(gapReads).toEqual([
      { viewKind: 'worker', afterSeq: 7, limit: 500 },
      { viewKind: 'worker', limit: NEWEST_PAGE_RECORDS },
    ]);
    expect(gapCtrl.getState().records.map((r) => r.globalSeq)).toEqual([649, 650]);
    expect(gapCtrl.getState().olderLoaded).toBe(false);
    expect(gapCtrl.getState().hasOlder).toBe(true);
    gapCtrl.close();
  });

  it('prefetchNewestPage deduplicates multi-session requests and seeds memoryStore', async () => {
    const requestedUrls: string[] = [];
    vi.stubGlobal(
      'fetch',
      vi.fn(async (input: RequestInfo | URL) => {
        const url = typeof input === 'string' ? input : input.toString();
        requestedUrls.push(url);
        const sessionId = url.includes('pre-1') ? 'pre-1' : 'pre-2';
        return {
          ok: true,
          status: 200,
          statusText: 'OK',
          json: async () =>
            responseOf(sessionId, [record(1, sessionId, `prefetched ${sessionId}`)], 1, null),
        };
      }),
    );

    prefetchNewestPage('pre-1');
    prefetchNewestPage('pre-1');
    prefetchNewestPage('pre-2');

    await vi.waitFor(() => {
      expect(peekWorkerSessionMemory('pre-1')).not.toBeNull();
      expect(peekWorkerSessionMemory('pre-2')).not.toBeNull();
    });

    expect(requestedUrls.filter((u) => u.includes('pre-1'))).toHaveLength(1);
    expect(requestedUrls.filter((u) => u.includes('pre-2'))).toHaveLength(1);
    expect(takePrefetchedNewestPage('pre-1')).not.toBeNull();
    expect(takePrefetchedNewestPage('pre-2')).not.toBeNull();
  });

  it('backgroundBackfillOlder fetches one older page after init and cancels cleanly on close', async () => {
    vi.useFakeTimers();
    const memoryStore = createWorkerSessionMemoryStore();
    const reads: ReadOarSessionRecordsOptions[] = [];
    const ctrl = createOarWorkerStreamController({
      sessionId: 'backfill-s',
      memoryStore,
      cache: noopCache(),
      backgroundBackfillOlder: true,
      readWindow: async (_sessionId, opts) => {
        reads.push(opts);
        if (opts.beforeSeq === 200) {
          return responseOf('backfill-s', [record(198, 'backfill-s'), record(199, 'backfill-s')], 202, 197);
        }
        return responseOf('backfill-s', [record(200, 'backfill-s'), record(201, 'backfill-s'), record(202, 'backfill-s')], 202, 200);
      },
      subscribeStream: () => ({ afterSeq: 202, close: () => undefined, dispose: () => undefined }),
    });

    await vi.waitFor(() => expect(reads).toHaveLength(1));
    expect(ctrl.getState().hasOlder).toBe(true);
    expect(ctrl.getState().olderLoaded).toBe(false);

    await vi.advanceTimersByTimeAsync(160);
    await vi.waitFor(() => expect(reads).toHaveLength(2));
    expect(reads[1]).toEqual({ viewKind: 'worker', beforeSeq: 200 });
    expect(ctrl.getState().olderLoaded).toBe(true);
    expect(ctrl.getState().records.map((r) => r.globalSeq)).toEqual([198, 199, 200, 201, 202]);
    ctrl.close();

    const canceledReads: ReadOarSessionRecordsOptions[] = [];
    const earlyCloseCtrl = createOarWorkerStreamController({
      sessionId: 'backfill-cancel',
      memoryStore,
      cache: noopCache(),
      backgroundBackfillOlder: true,
      readWindow: async (_sessionId, opts) => {
        canceledReads.push(opts);
        return responseOf('backfill-cancel', [record(50, 'backfill-cancel')], 50, 49);
      },
      subscribeStream: () => ({ afterSeq: 50, close: () => undefined, dispose: () => undefined }),
    });
    await vi.waitFor(() => expect(canceledReads).toHaveLength(1));
    earlyCloseCtrl.close();
    await vi.advanceTimersByTimeAsync(200);
    expect(canceledReads).toHaveLength(1);
  });

  it('requests stream ticket in parallel before initial readWindow settles', async () => {
    const eventsUrls: string[] = [];
    let ticketRequestedBeforeReadResolved = false;
    let resolveRead!: (value: OarSessionRecordsResponse) => void;
    const readPromise = new Promise<OarSessionRecordsResponse>((resolve) => {
      resolveRead = resolve;
    });

    class FakeEventSource {
      static readonly CONNECTING = 0;
      static readonly OPEN = 1;
      static readonly CLOSED = 2;
      readyState = 1;
      onopen: (() => void) | null = null;
      onerror: (() => void) | null = null;
      onmessage: ((event: MessageEvent) => void) | null = null;
      constructor(readonly url: string) {
        eventsUrls.push(url);
      }
      addEventListener() {}
      removeEventListener() {}
      close() {
        this.readyState = 2;
      }
    }

    const fetchMock = vi.fn(async (input: RequestInfo | URL) => {
      const url = typeof input === 'string' ? input : input.toString();
      if (url === '/api/auth/stream-ticket') {
        ticketRequestedBeforeReadResolved = true;
        return {
          ok: true,
          status: 200,
          statusText: 'OK',
          json: async () => ({ ticket: 'tk-parallel', transport: 'sse' }),
        };
      }
      return { ok: true, status: 200, statusText: 'OK', json: async () => ({}) };
    });
    vi.stubGlobal('fetch', fetchMock);
    vi.stubGlobal('EventSource', FakeEventSource);

    const ctrl = createOarWorkerStreamController({
      sessionId: 'parallel-ticket-s',
      memoryStore: createWorkerSessionMemoryStore(),
      cache: noopCache(),
      readWindow: () => readPromise,
    });

    expect(ticketRequestedBeforeReadResolved).toBe(true);
    resolveRead(responseOf('parallel-ticket-s', [record(1, 'parallel-ticket-s')], 1, null));
    await vi.waitFor(() => expect(eventsUrls).toHaveLength(1));
    expect(eventsUrls[0]).toContain('/api/oar/sessions/parallel-ticket-s/events?afterSeq=1');
    expect(eventsUrls[0]).toContain('ticket=tk-parallel');
    ctrl.close();
  });

  it('hovering a PanelTaskRow in TasksPanel prefetches its worker session and model', async () => {
    const { host } = installDom();
    vi.stubGlobal('requestAnimationFrame', (cb: FrameRequestCallback) =>
      setTimeout(() => cb(performance.now()), 0),
    );
    vi.stubGlobal('cancelAnimationFrame', (id: ReturnType<typeof setTimeout>) => clearTimeout(id));
    const fetchedUrls: string[] = [];
    vi.stubGlobal(
      'fetch',
      vi.fn(async (input: RequestInfo | URL) => {
        const url = typeof input === 'string' ? input : input.toString();
        fetchedUrls.push(url);
        return {
          ok: true,
          status: 200,
          statusText: 'OK',
          json: async () =>
            url.includes('/records')
              ? responseOf('sess-hover-4', [record(1, 'sess-hover-4')], 1, null)
              : {},
        };
      }),
    );

    vi.spyOn(liveData, 'useLiveData').mockReturnValue({
      live: true,
      teamId: 'team-1',
      userName: '我',
      user: { displayName: '我', avatarUrl: null },
      instanceQuery: undefined,
    });

    const mkEntry = (id: string, sessionId: string, title: string): TaskEntry => ({
      todo: {
        id,
        teamId: 'team-1',
        projectId: 'project-1',
        title,
        spec: title,
        phase: 'waiting_merge',
        phaseAt: 1000,
        seqNum: 1,
        orderIndex: 0,
        assignment: null,
        agent: null,
        latestBuildId: null,
        lastRunAt: null,
        hasChanges: false,
        hasPlan: false,
        buildHistory: [],
        sourceTodo: null,
        oarSessionId: sessionId,
        v: 1,
      },
      section: 'needs_input',
    });

    const entries: TaskEntry[] = [
      mkEntry('row-1', 'sess-1', 'Task 1'),
      mkEntry('row-2', 'sess-2', 'Task 2'),
      mkEntry('row-3', 'sess-3', 'Task 3'),
      mkEntry('row-hover-4', 'sess-hover-4', 'Task 4'),
    ];

    const queryClient = new QueryClient({
      defaultOptions: { queries: { retry: false, gcTime: Infinity } },
    });
    const root = mountDomRoot(host);

    await act(async () => {
      root.render(
        createElement(I18nProvider, {
          initialLocale: 'zh',
          children: createElement(QueryClientProvider, {
            client: queryClient,
            children: createElement(MemoryRouter, {
              children: createElement(
                TooltipProvider,
                null,
                createElement(TasksPanel, {
                  entries,
                  folds: { up_next: false, resolved: false },
                  onToggleFold: () => undefined,
                  questions: [],
                  projectId: 'project-1',
                  now: 2000,
                  onOpenThread: () => undefined,
                  onOpenQuestion: () => undefined,
                }),
              ),
            }),
          }),
        }),
      );
    });

    const wrapper4 = descendants(host).find(
      (node) => node.getAttribute('data-flip-id') === 'row-hover-4',
    );
    const rowButton4 = wrapper4
      ? descendants(wrapper4).find((node) => node.getAttribute('data-slot') === 'task-row')
      : undefined;
    expect(rowButton4).toBeDefined();

    await act(async () => {
      flushSync(() => {
        rowButton4?.dispatchEvent(new TestEvent('pointerover'));
      });
    });

    await vi.waitFor(() => {
      expect(fetchedUrls.some((u) => u.includes('/api/oar/sessions/sess-hover-4/records'))).toBe(
        true,
      );
    });
    expect(fetchedUrls.some((u) => u.endsWith('/api/oar/sessions/sess-hover-4'))).toBe(true);
    expect(fetchedUrls.some((u) => u.endsWith('/api/todos/row-hover-4/model'))).toBe(true);
  });

  it('TaskStreamView preserves Frame-0 task-changes-toggle when memory store already holds gitReceipt summary', async () => {
    const { host } = installDom();
    const receiptRecord: StreamRecord = {
      sessionId: 'sess-changes-0',
      runEpoch: 1,
      oarSeq: 0,
      at: 100,
      globalSeq: 1,
      kind: 'tool',
      payload: gitReceiptStreamPayload({
        branch: 'cairn/task-changes',
        headSha: 'a'.repeat(40),
        ahead: 1,
        files: ['a.ts', 'b.ts'],
        pushed: true,
        reason: null,
      }),
    };
    const replyRecord = record(2, 'sess-changes-0', 'ready for merge');
    const summary = foldStreamSummary(EMPTY_STREAM_SUMMARY, [receiptRecord, replyRecord]);
    saveWorkerSessionMemory({
      sessionId: 'sess-changes-0',
      records: [receiptRecord, replyRecord],
      items: [receiptRecord, replyRecord].map(displayItemOfStreamRecord),
      afterSeq: 2,
      hasOlder: false,
      olderLoaded: false,
      summary,
      updatedAt: 3000,
    });

    const projectRecord = {
      id: 'project-1',
      teamId: 'team-1',
      name: 'Project 1',
      createdAt: 1,
      repoKind: 'local' as const,
      baseBranch: 'main',
      localPath: '/tmp/project-1',
      githubRepo: null,
      shipInstruction: null,
      archivedAt: null,
      v: 1,
    };

    vi.spyOn(liveData, 'useLiveData').mockReturnValue({
      live: true,
      teamId: 'team-1',
      userName: '我',
      user: { displayName: '我', avatarUrl: null },
      instanceQuery: undefined,
    });
    vi.stubGlobal(
      'fetch',
      vi.fn(async (input: RequestInfo | URL) => {
        const url = typeof input === 'string' ? input : input.toString();
        if (url.includes('/api/projects')) {
          return {
            ok: true,
            status: 200,
            statusText: 'OK',
            json: async () => [projectRecord],
          };
        }
        return {
          ok: true,
          status: 200,
          statusText: 'OK',
          json: async () =>
            url.includes('/records')
              ? { ...responseOf('sess-changes-0', [], 2, null), summary }
              : {},
        };
      }),
    );
    vi.stubGlobal('EventSource', StubEventSourceFactory());

    const queryClient = new QueryClient({
      defaultOptions: { queries: { retry: false, gcTime: Infinity } },
    });
    queryClient.setQueryData(projectsQueryKey('team-1'), [projectRecord]);

    const root = mountDomRoot(host);
    await act(async () => {
      root.render(
        createElement(I18nProvider, {
          initialLocale: 'zh',
          children: createElement(QueryClientProvider, {
            client: queryClient,
            children: createElement(MemoryRouter, {
              children: createElement(
                TooltipProvider,
                null,
                createElement(TaskStreamView, {
                  todo: {
                    id: 'todo-changes-0',
                    teamId: 'team-1',
                    projectId: 'project-1',
                    title: 'Verify changes toggle',
                    spec: 'Verify changes toggle',
                    phase: 'waiting_merge',
                    phaseAt: 2000,
                    seqNum: 1,
                    orderIndex: 0,
                    assignment: null,
                    agent: null,
                    latestBuildId: 'sess-changes-0',
                    lastRunAt: 2000,
                    hasChanges: true,
                    hasPlan: false,
                    buildHistory: [],
                    sourceTodo: null,
                    oarSessionId: 'sess-changes-0',
                    v: 1,
                  },
                  onBack: () => undefined,
                  onClose: () => undefined,
                  toolbarSlot: null,
                }),
              ),
            }),
          }),
        }),
      );
    });

    const toggle = descendants(host).find(
      (node) => node.getAttribute('data-testid') === 'task-changes-toggle',
    );
    expect(toggle).toBeDefined();
    expect(toggle?.textContent).toContain('2');
  });

  function setupVirtuosoTest(options: {
    cacheKey: string;
    initialKeys: string[];
    hasEarlier?: boolean;
    initialFailed?: boolean;
    onLoadEarlier?: () => void;
  }) {
    const { host } = installDom();
    const rafQueue: FrameRequestCallback[] = [];
    const raf = (cb: FrameRequestCallback) => {
      rafQueue.push(cb);
      return rafQueue.length;
    };
    const cancelRaf = vi.fn();
    class StubResizeObserver {
      observe() {}
      unobserve() {}
      disconnect() {}
    }
    Object.assign(window, {
      requestAnimationFrame: raf,
      cancelAnimationFrame: cancelRaf,
      ResizeObserver: StubResizeObserver,
    });
    vi.stubGlobal('requestAnimationFrame', raf);
    vi.stubGlobal('cancelAnimationFrame', cancelRaf);
    vi.stubGlobal('ResizeObserver', StubResizeObserver);

    const scrollListeners: Array<{ fn: EventListener; capture: boolean }> = [];
    const wheelListeners: EventListener[] = [];
    const scrollByDeltas: number[] = [];
    let scrollEl: HTMLDivElement | null = null;
    let internalTop = 0;
    let currentScrollHeight = 2000;
    let setKeysExternally: ((next: string[]) => void) | null = null;
    let setFailedExternally: ((failed: boolean) => void) | null = null;

    const fireScroll = (node: HTMLDivElement) => {
      const ev = new Event('scroll');
      Object.defineProperty(ev, 'target', { value: node });
      for (const entry of [...scrollListeners]) {
        if (entry.capture) entry.fn(ev);
      }
      for (const entry of [...scrollListeners]) {
        if (!entry.capture) entry.fn(ev);
      }
    };

    function Harness() {
      const [scrollParent, setScrollParent] = useState<HTMLDivElement | null>(null);
      const [keys, setKeys] = useState(options.initialKeys);
      const [failed, setFailed] = useState(options.initialFailed ?? false);
      setKeysExternally = setKeys;
      setFailedExternally = setFailed;
      const attachedRef = useRef(false);
      const refCb = useRef((node: HTMLDivElement | null) => {
        if (node !== null && !attachedRef.current) {
          attachedRef.current = true;
          scrollEl = node;
          Object.defineProperty(node, 'scrollTop', {
            get: () => internalTop,
            set: (next: number) => {
              internalTop = next;
            },
            configurable: true,
          });
          Object.defineProperty(node, 'clientHeight', { value: 500, configurable: true });
          Object.defineProperty(node, 'offsetHeight', { value: 500, configurable: true });
          Object.defineProperty(node, 'scrollHeight', {
            get: () => currentScrollHeight,
            configurable: true,
          });
          Object.defineProperty(node, 'getBoundingClientRect', {
            value: () => ({
              top: 0,
              bottom: 500,
              left: 0,
              right: 800,
              width: 800,
              height: 500,
              x: 0,
              y: 0,
              toJSON: () => ({}),
            }),
            configurable: true,
          });
          node.addEventListener = (
            type: string,
            listener: EventListenerOrEventListenerObject,
            opts?: boolean | AddEventListenerOptions,
          ) => {
            if (typeof listener !== 'function') return;
            const capture =
              opts === true || (typeof opts === 'object' && opts !== null && opts.capture === true);
            if (type === 'scroll') {
              scrollListeners.push({ fn: listener, capture });
            } else if (type === 'wheel') {
              wheelListeners.push(listener);
            }
          };
          node.removeEventListener = (
            type: string,
            listener: EventListenerOrEventListenerObject,
            opts?: boolean | EventListenerOptions,
          ) => {
            if (typeof listener !== 'function') return;
            const capture =
              opts === true || (typeof opts === 'object' && opts !== null && opts.capture === true);
            if (type === 'scroll') {
              const idx = scrollListeners.findIndex(
                (entry) => entry.fn === listener && entry.capture === capture,
              );
              if (idx !== -1) scrollListeners.splice(idx, 1);
            } else if (type === 'wheel') {
              const idx = wheelListeners.indexOf(listener);
              if (idx !== -1) wheelListeners.splice(idx, 1);
            }
          };
          Object.defineProperty(node, 'scrollTo', {
            value: (opts?: ScrollToOptions | number, y?: number) => {
              internalTop = typeof opts === 'number' ? (y ?? 0) : (opts?.top ?? 0);
              fireScroll(node);
            },
            configurable: true,
          });
          Object.defineProperty(node, 'scrollBy', {
            value: (opts?: ScrollToOptions | number, y?: number) => {
              const delta = typeof opts === 'number' ? (y ?? 0) : (opts?.top ?? 0);
              scrollByDeltas.push(delta);
              internalTop += delta;
              fireScroll(node);
            },
            configurable: true,
          });
        }
        setScrollParent(node);
      });

      return createElement(
        VirtuosoMockContext.Provider,
        { value: { viewportHeight: 500, itemHeight: 80 } },
        createElement(
          'div',
          { ref: refCb.current },
          createElement(VirtuosoStream, {
            cacheKey: options.cacheKey,
            keys,
            scrollParent,
            initialScroll: 'bottom',
            followOutput: true,
            hasEarlier: options.hasEarlier ?? false,
            earlier: options.onLoadEarlier
              ? { loading: false, failed, onLoad: options.onLoadEarlier }
              : undefined,
            renderRow: (index: number) =>
              createElement('div', { 'data-row': keys[index] }, keys[index]),
          }),
        ),
      );
    }

    const flushRaf = (limit = 16) => {
      for (let i = 0; i < limit && rafQueue.length > 0; i += 1) {
        const batch = rafQueue.splice(0);
        for (const cb of batch) cb(16);
      }
    };

    const mount = async () => {
      const root = mountDomRoot(host);
      await act(async () => {
        root.render(createElement(Harness));
      });
      await act(async () => {
        await Promise.resolve();
        flushRaf();
      });
      if (scrollEl === null) throw new Error('expected scrollEl');
      return scrollEl;
    };

    return {
      mount,
      getTop: () => internalTop,
      getScrollByTotal: () => scrollByDeltas.reduce((sum, delta) => sum + delta, 0),
      setTop: (next: number) => {
        internalTop = next;
      },
      setScrollHeight: (next: number) => {
        currentScrollHeight = next;
      },
      setKeys: (next: string[]) => setKeysExternally?.(next),
      setFailed: (next: boolean) => setFailedExternally?.(next),
      fireScroll,
      fireWheelUp: () => {
        const wheelUp = Object.assign(new Event('wheel', { bubbles: true }), { deltaY: -700 });
        for (const fn of [...wheelListeners]) fn(wheelUp);
      },
    };
  }

  it('VirtuosoStream clears wheelUpGuard when prepending older rows and calling scrollBy', async () => {
    const env = setupVirtuosoTest({
      cacheKey: 'virtuoso-prepend-scrollby',
      initialKeys: Array.from({ length: 25 }, (_, i) => `k-${i + 25}`),
    });
    const scroller = await env.mount();
    expect(env.getTop()).toBe(1500);

    act(() => {
      env.fireWheelUp();
      env.setTop(850);
      env.fireScroll(scroller);
    });
    expect(env.getTop()).toBe(850);

    await act(async () => {
      env.setScrollHeight(3600);
      env.setKeys(Array.from({ length: 50 }, (_, i) => `k-${i}`));
    });
    const afterPrependTop = 850 + env.getScrollByTotal();
    expect(env.getTop()).toBe(afterPrependTop);

    act(() => {
      scroller.scrollBy({ top: 1600 });
    });

    expect(env.getTop()).toBe(afterPrependTop + 1600);
  });

  it('VirtuosoStream retries failed earlier pages only within 200px while preloading normal pages at topLoadEdgeOf', async () => {
    vi.useFakeTimers();
    const onLoad = vi.fn();
    const env = setupVirtuosoTest({
      cacheKey: 'virtuoso-retry-vs-preload',
      initialKeys: Array.from({ length: 25 }, (_, i) => `r-${i}`),
      hasEarlier: true,
      initialFailed: true,
      onLoadEarlier: onLoad,
    });
    const scroller = await env.mount();

    act(() => {
      env.setTop(600);
      env.fireWheelUp();
    });
    expect(onLoad).toHaveBeenCalledTimes(0);

    act(() => {
      env.setTop(100);
      env.fireWheelUp();
    });
    expect(onLoad).toHaveBeenCalledTimes(1);

    await act(async () => {
      vi.advanceTimersByTime(300);
      env.setFailed(false);
    });
    act(() => {
      env.setTop(700);
      env.fireScroll(scroller);
    });
    expect(onLoad).toHaveBeenCalledTimes(2);
  });
});
