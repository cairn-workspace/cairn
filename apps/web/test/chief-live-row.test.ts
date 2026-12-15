import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, test } from 'vitest';
import { ChiefStreamRow } from '../src/chief/chief-message-rows.js';
import { MessageScrollerProvider } from '../src/components/ui/message-scroller.js';
import { LogoLoaderTuner } from '../src/design/logo-loader-tuner.js';
import type { ChiefStreamItem } from '../src/fixtures/records.js';
import { I18nProvider } from '../src/i18n/provider.js';
import { stripHtmlTags } from './strip-html-tags.js';

function render(item: ChiefStreamItem): string {
  const client = new QueryClient();
  return renderToStaticMarkup(
    createElement(I18nProvider, {
      initialLocale: 'zh',
      children: createElement(QueryClientProvider, {
        client,
        children: createElement(MessageScrollerProvider, {
          autoScroll: false,
          defaultScrollPosition: 'end',
          children: createElement(ChiefStreamRow, { item }),
        }),
      }),
    }),
  );
}

const startedAgo = (ms: number) => Date.now() - ms;

const textOf = (html: string) => stripHtmlTags(html).replace(/\s+/g, ' ').trim();

describe('the Coordinator working row', () => {
  test('shows the animated Cairn logo loader with visible status text and elapsed timer after 5s', () => {
    const html = render({ kind: 'streaming', label: '执行中…', startedAt: startedAgo(65_000) });
    expect(html).toContain('aria-label="执行中…"');
    expect(html).toContain('data-testid="typing-dots"');
    expect(html).toContain('data-testid="logo-loader"');
    expect(html).toContain('data-testid="logo-loader-stroke"');
    expect(html).not.toContain('data-testid="typing-dot"');
    expect(html).toContain('data-slot="live-activity"');
    expect(html).toMatch(/data-slot="live-activity"[^>]*class="[^"]*\bshimmer\b[^"]*\bmotion-reduce:shimmer-none\b/);
    expect(html).toContain('data-slot="live-elapsed"');
    expect(textOf(html)).toContain('执行中…');
    expect(textOf(html)).toContain('1m 5s');
  });

  test('omits the elapsed timer during the first 4 seconds of a turn', () => {
    const html = render({ kind: 'streaming', label: '正在思考…', startedAt: startedAgo(2_000) });
    expect(html).toContain('data-slot="live-activity"');
    expect(html).toMatch(/data-slot="live-activity"[^>]*class="[^"]*\bshimmer\b[^"]*\bmotion-reduce:shimmer-none\b/);
    expect(html).not.toContain('data-slot="live-elapsed"');
    expect(textOf(html)).toContain('正在思考…');
  });

  test('a turn that is blocked renders as a centered NoticeLine separator with no typing dots or elapsed line', () => {
    const html = render({
      kind: 'streaming',
      label: '等待可用的电脑',
      blocked: true,
      startedAt: startedAgo(65_000),
    });
    expect(html).toContain('data-testid="queue-blocked"');
    expect(html).toContain('data-slot="marker"');
    expect(html).toContain('data-variant="separator"');
    expect(html).toContain('data-waiting=""');
    expect(html).not.toContain('data-testid="typing-dots"');
    expect(textOf(html)).toContain('等待可用的电脑');
    expect(textOf(html)).not.toContain('1m 5s');
  });

  test('the /design.html logo loader tuner previews pair the active status text with shimmer', () => {
    const html = renderToStaticMarkup(createElement(LogoLoaderTuner));
    expect(html).toMatch(/class="[^"]*\bshimmer\b[^"]*\bmotion-reduce:shimmer-none\b[^"]*">Thinking<\/span>/);
    expect(html).toMatch(
      /class="[^"]*\bshimmer\b[^"]*\bmotion-reduce:shimmer-none\b[^"]*">Checking worktree…<\/span>/,
    );
  });
});
