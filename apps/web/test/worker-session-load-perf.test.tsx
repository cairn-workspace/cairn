import {
  EMPTY_STREAM_SUMMARY,
  foldStreamSummary,
  OAR_TOOL_PAYLOAD_TRUNCATED_KEY,
  type OarSessionRecordsResponse,
  type StreamRecord,
} from '@cairn/shared';
import { act, createElement } from 'react';
import { flushSync } from 'react-dom';
import { createRoot, type Root } from 'react-dom/client';
import { MemoryRouter } from 'react-router';
import { afterEach, describe, expect, test, vi } from 'vitest';
import { TooltipProvider } from '../src/components/ui/tooltip.js';
import {
  ChatImage,
  getCachedImageSize,
  rememberLoadedImageSize,
  reservedImageFrameStyle,
} from '../src/detail/chat-image.js';
import { highlightCode } from '../src/detail/code-highlight.js';
import { I18nProvider } from '../src/i18n/provider.js';
import {
  chatBubbleGroups,
  mayContainUnbubbledBlock,
  parseChatMarkdown,
} from '../src/lib/markdown.js';
import { parseSessionRecordsResponseFast, readOarSessionRecord } from '../src/oar/api.js';
import type { StreamCache, StreamCacheSnapshot } from '../src/oar/stream-cache.js';
import type { SubscribeOarWorkerStreamOptions } from '../src/oar/stream-client.js';
import { createOarWorkerStreamController } from '../src/oar/stream-controller.js';
import {
  classifyStreamTool,
  coalesceStreamDisplayItems,
  displayItemOfStreamRecord,
  mergeStreamRecords,
} from '../src/oar/stream-model.js';
import { OarStepTrace, OarStreamItemView } from '../src/oar/stream-view.js';
import { resolveInitialTopMostIndex } from '../src/oar/virtuoso-stream.js';
import { descendants, type ElementNode, installDom, TestEvent } from './mini-dom.js';

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const roots: Root[] = [];

function mountDomRoot(node: unknown): Root {
  const root = createRoot(node as HTMLElement);
  roots.push(root);
  return root;
}
afterEach(async () => {
  await act(async () => {
    while (roots.length > 0) roots.pop()?.unmount();
  });
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

function makeRecord(
  globalSeq: number,
  kind: StreamRecord['kind'] = 'assistant',
  payload: unknown = { text: `msg ${globalSeq}` },
): StreamRecord {
  return {
    sessionId: 'session-perf',
    runEpoch: 1,
    oarSeq: globalSeq - 1,
    at: 1_700_000_000_000 + globalSeq,
    globalSeq,
    kind,
    payload,
  };
}

const byTestId = (host: ElementNode, testId: string) =>
  descendants(host).filter((node) => node.getAttribute('data-testid') === testId);

describe('worker session transcript load performance and stability', () => {
  test('parseSessionRecordsResponseFast accepts valid large windows and falls back to Zod errors on invalid data', () => {
    const records = Array.from({ length: 1500 }, (_, i) => makeRecord(i + 1));
    const parsed = parseSessionRecordsResponseFast({
      sessionId: 'session-perf',
      records,
      checkpoint: null,
      latestGlobalSeq: 1500,
      nextBeforeSeq: null,
      summary: EMPTY_STREAM_SUMMARY,
    });
    expect(parsed.records).toHaveLength(1500);
    expect(() =>
      parseSessionRecordsResponseFast({
        sessionId: 'session-perf',
        records: [{ globalSeq: -1 }],
        checkpoint: null,
        latestGlobalSeq: 1,
        nextBeforeSeq: null,
        summary: EMPTY_STREAM_SUMMARY,
      }),
    ).toThrow();
  });

  test('readOarSessionRecord fetches a single full record by globalSeq', async () => {
    const fullRecord = makeRecord(42, 'tool', {
      name: 'bash',
      output: 'complete output payload',
    });
    const fetcher: NonNullable<Parameters<typeof readOarSessionRecord>[2]> = vi.fn(
      async () =>
        new Response(JSON.stringify({ record: fullRecord }), {
          status: 200,
          headers: { 'content-type': 'application/json' },
        }),
    );

    const loaded = await readOarSessionRecord('session/perf', 42, fetcher);
    expect(fetcher).toHaveBeenCalledWith(
      '/api/oar/sessions/session%2Fperf/records/42',
      expect.objectContaining({ cache: 'no-store' }),
    );
    expect(loaded).toEqual(fullRecord);
  });

  test('controller ignores late cache hydration after initial network read and preserves item references across live appends', async () => {
    let resolveCache: (snapshot: StreamCacheSnapshot | null) => void = () => undefined;
    const cache: StreamCache = {
      load: () =>
        new Promise<StreamCacheSnapshot | null>((resolve) => {
          resolveCache = resolve;
        }),
      save: async () => null,
      mergeTail: async () => null,
      remove: async () => undefined,
    };
    const subCalls: SubscribeOarWorkerStreamOptions[] = [];
    const initialRecords = [makeRecord(10), makeRecord(11)];
    const controller = createOarWorkerStreamController({
      sessionId: 'session-perf',
      cache,
      readWindow: async (): Promise<OarSessionRecordsResponse> => ({
        sessionId: 'session-perf',
        records: initialRecords,
        checkpoint: null,
        latestGlobalSeq: 11,
        nextBeforeSeq: 10,
        summary: foldStreamSummary(EMPTY_STREAM_SUMMARY, initialRecords),
      }),
      subscribeStream: (opts) => {
        subCalls.push(opts);
        return { afterSeq: opts.afterSeq ?? 0, close: () => undefined, dispose: () => undefined };
      },
      sendInput: vi.fn(),
    });

    for (let i = 0; i < 6; i += 1) await Promise.resolve();
    const firstItemBefore = controller.getState().items[0];
    const emissions: number[] = [];
    controller.subscribe((next) => emissions.push(next.records.length));

    resolveCache({
      sessionId: 'session-perf',
      checkpoint: null,
      records: [makeRecord(8), makeRecord(9)],
      updatedAt: 500,
    });
    for (let i = 0; i < 6; i += 1) await Promise.resolve();

    expect(emissions).toEqual([]);
    expect(controller.getState().records.map((r) => r.globalSeq)).toEqual([10, 11]);

    subCalls[0]?.onRecords([makeRecord(12), makeRecord(13)]);
    expect(controller.getState().records.map((r) => r.globalSeq)).toEqual([10, 11, 12, 13]);
    expect(controller.getState().items[0]).toBe(firstItemBefore);
    controller.dispose();
  });

  test('mergeStreamRecords fast-path preserves strict ascending tails and coalesceStreamDisplayItems joins many deltas in linear time', () => {
    const base = Array.from({ length: 100 }, (_, i) => makeRecord(i + 1));
    const tail = [makeRecord(101), makeRecord(102)];
    const merged = mergeStreamRecords(base, tail);
    expect(merged.map((r) => r.globalSeq)).toEqual(
      Array.from({ length: 102 }, (_, i) => i + 1),
    );

    const deltas = Array.from({ length: 800 }, (_, i) =>
      displayItemOfStreamRecord(makeRecord(i + 1, 'assistant', { text: 'a', messageId: 'm1' })),
    );
    const coalesced = coalesceStreamDisplayItems(deltas);
    expect(coalesced).toHaveLength(1);
    expect(coalesced[0]?.kind).toBe('assistant');
    expect(coalesced[0]?.text).toHaveLength(800);
  });

  test('classifyStreamTool avoids serializing huge file content while still classifying accurately', () => {
    const throwingBigContent = {};
    Object.defineProperty(throwingBigContent, 'content', {
      enumerable: true,
      get() {
        throw new Error('should not inspect huge content field during tool classification');
      },
    });
    Object.defineProperty(throwingBigContent, 'file_path', {
      enumerable: true,
      value: 'src/index.ts',
    });
    const classified = classifyStreamTool({
      name: 'Write',
      title: 'Write',
      input: throwingBigContent,
      status: 'done',
      isError: false,
      payload: { runtime: 'claude' },
    });
    expect(classified.action.kind).toBe('edit_file');
  });

  test('OarStepTrace paginates large step runs lazily and expands progressively on demand', async () => {
    const { host } = installDom();
    const root = mountDomRoot(host);
    const steps = Array.from({ length: 120 }, (_, i) =>
      displayItemOfStreamRecord(
        makeRecord(i + 1, 'tool', {
          name: 'read',
          callId: `call-${i + 1}`,
          input: { path: `src/f${i}.ts` },
          stage: 'ended',
        }),
      ),
    );

    await act(async () => {
      root.render(
        createElement(MemoryRouter, {
          children: createElement(I18nProvider, {
            initialLocale: 'zh',
            children: createElement(TooltipProvider, {
              children: createElement(OarStepTrace, { steps }),
            }),
          }),
        }),
      );
    });

    expect(byTestId(host, 'oar-stream-tool')).toHaveLength(0);
    const toggle = byTestId(host, 'oar-stream-steps-toggle')[0];
    await act(async () => {
      flushSync(() => toggle?.dispatchEvent(new TestEvent('click')));
    });

    expect(byTestId(host, 'oar-stream-tool')).toHaveLength(50);
    expect(byTestId(host, 'oar-stream-steps-more')[0]?.textContent).toContain('70');

    const more = byTestId(host, 'oar-stream-steps-more')[0];
    await act(async () => {
      flushSync(() => more?.dispatchEvent(new TestEvent('click')));
    });
    expect(byTestId(host, 'oar-stream-tool')).toHaveLength(100);

    const all = byTestId(host, 'oar-stream-steps-all')[0];
    await act(async () => {
      flushSync(() => all?.dispatchEvent(new TestEvent('click')));
    });
    expect(byTestId(host, 'oar-stream-tool')).toHaveLength(120);
  });

  test('expanding a compacted ToolRow lazily loads full detail and caps huge rendered output until expanded', async () => {
    const { host } = installDom();
    const root = mountDomRoot(host);
    const fullOutput = `${'A'.repeat(13_500)}END_SENTINEL`;
    const fetchSpy = vi.fn(async () => ({
      ok: true,
      status: 200,
      statusText: 'OK',
      json: async () => ({
        record: makeRecord(7, 'tool', {
          name: 'bash',
          callId: 'c-7',
          stage: 'ended',
          output: fullOutput,
        }),
      }),
    }));
    vi.stubGlobal('fetch', fetchSpy);

    const compactedItem = displayItemOfStreamRecord(
      makeRecord(7, 'tool', {
        name: 'bash',
        callId: 'c-7',
        stage: 'ended',
        output: 'short preview…',
        [OAR_TOOL_PAYLOAD_TRUNCATED_KEY]: true,
      }),
    );

    await act(async () => {
      root.render(
        createElement(MemoryRouter, {
          children: createElement(I18nProvider, {
            initialLocale: 'zh',
            children: createElement(TooltipProvider, {
              children: createElement(OarStreamItemView, { item: compactedItem }),
            }),
          }),
        }),
      );
    });

    expect(fetchSpy).not.toHaveBeenCalled();
    const toggle = byTestId(host, 'oar-stream-tool-toggle')[0];
    await act(async () => {
      flushSync(() => toggle?.dispatchEvent(new TestEvent('click')));
      await Promise.resolve();
      await Promise.resolve();
    });

    expect(fetchSpy).toHaveBeenCalledTimes(1);
    const outputBlock = byTestId(host, 'oar-stream-tool-output')[0];
    expect(outputBlock?.textContent).not.toContain('END_SENTINEL');
    const expandBtn = byTestId(host, 'oar-stream-tool-output-expand')[0];
    expect(expandBtn).toBeDefined();

    await act(async () => {
      flushSync(() => expandBtn?.dispatchEvent(new TestEvent('click')));
    });
    expect(byTestId(host, 'oar-stream-tool-output')[0]?.textContent).toContain('END_SENTINEL');
  });

  test('markdown parser LRU cache, unbubbled block detector, and code highlight budget guard work cleanly', async () => {
    const md = '## Summary\n\nAll checks passed on `main`.';
    expect(mayContainUnbubbledBlock(md)).toBe(false);
    expect(mayContainUnbubbledBlock('```ts\nconst x = 1;\n```')).toBe(true);
    expect(mayContainUnbubbledBlock('| a | b |\n| - | - |\n| 1 | 2 |')).toBe(true);
    expect(mayContainUnbubbledBlock('![shot](shots/home.png)')).toBe(true);
    expect(mayContainUnbubbledBlock('- [/] Working')).toBe(true);
    expect(mayContainUnbubbledBlock('before\n\n---\n\nafter')).toBe(true);

    const blocks1 = parseChatMarkdown(md);
    const blocks2 = parseChatMarkdown(md);
    expect(blocks1).toBe(blocks2);

    const groups1 = chatBubbleGroups(md);
    const groups2 = chatBubbleGroups(md);
    expect(groups1).toBe(groups2);

    const oversizedCode = `${'const x = 1;\n'.repeat(600)}`;
    expect(await highlightCode(oversizedCode, 'ts')).toBeNull();
  });

  test('ChatImage reuses remembered natural dimensions without flashing placeholder on remount', async () => {
    const { host } = installDom();
    const root = mountDomRoot(host);
    const src = '/api/attachments/att-perf-shot';
    const imgUrl = `${src}?w=960`;

    rememberLoadedImageSize(imgUrl, 1600, 900);
    expect(getCachedImageSize(imgUrl)).toEqual({ width: 1600, height: 900 });
    expect(reservedImageFrameStyle({ width: 1600, height: 900 })).toEqual({
      aspectRatio: '1600 / 900',
      width: 'min(1600px, calc(min(28rem, 60dvh) * 1600 / 900))',
    });

    await act(async () => {
      root.render(
        createElement(I18nProvider, {
          initialLocale: 'zh',
          children: createElement(ChatImage, {
            src,
            alt: 'shot.png',
            name: 'shot.png',
            onOpen: () => undefined,
            testId: 'chat-artifact-image',
          }),
        }),
      );
    });

    const wrapper = byTestId(host, 'chat-artifact-image')[0];
    expect(wrapper?.getAttribute('data-state')).toBe('ready');
    const img = descendants(host).find((node) => node.tagName === 'IMG');
    expect(img?.getAttribute('loading')).toBe('eager');
    expect(img?.getAttribute('decoding')).toBe('async');

    await act(async () => {
      root.render(
        createElement(I18nProvider, {
          initialLocale: 'zh',
          children: createElement(ChatImage, {
            src: '/api/attachments/att-uncached',
            alt: 'fresh.png',
            name: 'fresh.png',
            onOpen: () => undefined,
            testId: 'chat-artifact-image',
          }),
        }),
      );
    });
    expect(byTestId(host, 'chat-artifact-image')[0]?.getAttribute('data-state')).toBe('loading');
  });

  test('VirtuosoStream resolveInitialTopMostIndex jumps to bottom when crossing into virtualized mode', () => {
    expect(
      resolveInitialTopMostIndex({
        virtualized: false,
        initialScroll: 'bottom',
        focusIndex: null,
        rowCount: 6,
      }),
    ).toBe(0);
    expect(
      resolveInitialTopMostIndex({
        virtualized: true,
        initialScroll: 'bottom',
        focusIndex: null,
        rowCount: 45,
      }),
    ).toEqual({ index: 44, align: 'end' });
    expect(
      resolveInitialTopMostIndex({
        virtualized: true,
        initialScroll: 'bottom',
        focusIndex: 12,
        rowCount: 45,
      }),
    ).toEqual({ index: 12, align: 'center' });
  });
});
