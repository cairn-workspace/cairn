import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { MemoryRouter } from 'react-router';
import { describe, expect, test } from 'vitest';
import { liveTextStore } from '../src/api/live-thinking.js';
import { ChiefStreamRow } from '../src/coordinator/chief-message-rows.js';
import { MessageScroller, MessageScrollerProvider } from '../src/components/ui/message-scroller.js';
import { I18nProvider } from '../src/i18n/provider.js';

describe('coordinator live text_delta streaming and handoff', () => {
  test('liveTextStore accumulates text_delta chunks and retires cleanly on assistant settle', () => {
    const convId = 'chief-test-live-text';
    liveTextStore.clear(convId);

    liveTextStore.append(convId, 'Hello ');
    liveTextStore.append(convId, 'world');
    expect(liveTextStore.getVisible(convId, new Set())).toBe('Hello world');

    // Once the persisted assistant message arrives, noteSettled retires the prefix
    // without dropping any subsequent turn deltas.
    liveTextStore.noteSettled(convId, 'msg-1');
    expect(liveTextStore.getVisible(convId, new Set())).toBe('Hello world');
    expect(liveTextStore.getVisible(convId, new Set(['msg-1']))).toBe('');

    liveTextStore.prune(convId, new Set(['msg-1']));
    expect(liveTextStore.get(convId)).toBe('');
  });

  test('ChiefStreamRow renders live streamed text inside a coordinator bubble', () => {
    const html = renderToStaticMarkup(
      createElement(
        MemoryRouter,
        null,
        createElement(I18nProvider, {
          initialLocale: 'zh',
          children: createElement(
            MessageScrollerProvider,
            null,
            createElement(
              MessageScroller,
              null,
              createElement(ChiefStreamRow, {
                item: {
                  kind: 'streaming',
                  label: '正在回复…',
                  text: 'Streaming chunk **bold**',
                },
                joinsPrev: false,
                joinsNext: false,
              }),
            ),
          ),
        }),
      ),
    );
    expect(html).toContain('data-testid="chief-streaming-text"');
    expect(html).toContain('Streaming chunk');
    expect(html).toContain('<strong>bold</strong>');
  });

  test('ChiefStreamRow uses identical data-run and non-wrapping useResolvedTurnMachines across streaming and settled robot', () => {
    const qc = new QueryClient();
    const renderRow = (props: Parameters<typeof ChiefStreamRow>[0]) =>
      renderToStaticMarkup(
        createElement(
          QueryClientProvider,
          { client: qc },
          createElement(
            MemoryRouter,
            null,
            createElement(I18nProvider, {
              initialLocale: 'zh',
              children: createElement(
                MessageScrollerProvider,
                null,
                createElement(MessageScroller, null, createElement(ChiefStreamRow, props)),
              ),
            }),
          ),
        ),
      );

    const streamingHtml = renderRow({
      item: { kind: 'streaming', label: '正在回复…', text: '已派出 Worker 去查 demo-repo。' },
      joinsPrev: true,
      joinsNext: false,
      started: ['t1'],
    });
    const settledHtml = renderRow({
      item: {
        kind: 'robot',
        id: 'm1',
        markdown: '已派出 Worker 去查 demo-repo。',
        seconds: '',
        machineIds: ['mach-1'],
      },
      entering: false,
      joinsPrev: true,
      joinsNext: false,
      started: ['t1'],
    });

    const streamingRun = /data-testid="chief-streaming-text"\s+data-run="([^"]*)"/.exec(
      streamingHtml,
    )?.[1];
    const settledRun = /data-testid="chief-reply"\s+data-run="([^"]*)"/.exec(settledHtml)?.[1];
    expect(settledRun).toBe(streamingRun);

    const rowsSrc = readFileSync(
      resolve(import.meta.dirname, '../src/coordinator/chief-message-rows.tsx'),
      'utf8',
    );
    expect(rowsSrc).toContain('hadStreamedTextRef');
    expect(rowsSrc).toContain('useResolvedTurnMachines');
    expect(rowsSrc).not.toContain('<TurnMachines');
  });
});
