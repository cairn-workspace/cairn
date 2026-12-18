import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { MemoryRouter } from 'react-router';
import { afterEach, describe, expect, test, vi } from 'vitest';
import * as hooks from '../src/api/hooks.js';
import * as liveData from '../src/api/provider.js';
import * as fileData from '../src/board/file-data.js';
import { OpenFileContext } from '../src/board/file-pane.js';
import { TooltipProvider } from '../src/components/ui/tooltip.js';
import { isHtmlAttachmentKey } from '../src/detail/artifact-attachment.js';
import { ChatMarkdown } from '../src/detail/chat-markdown.js';
import { I18nProvider } from '../src/i18n/provider.js';

afterEach(() => vi.restoreAllMocks());

function renderMarkdown(markdown: string, inlineHtmlKey?: string | null) {
  const client = new QueryClient({
    defaultOptions: { queries: { retry: false, gcTime: Infinity } },
  });
  vi.spyOn(liveData, 'useLiveData').mockReturnValue({
    live: false,
    teamId: 'team-1',
    userName: '我',
    user: { displayName: '我', avatarUrl: null },
    instanceQuery: undefined,
  });
  vi.spyOn(hooks, 'useArtifactOf').mockReturnValue({
    data: undefined,
  } as ReturnType<typeof hooks.useArtifactOf>);
  return renderToStaticMarkup(
    createElement(I18nProvider, {
      initialLocale: 'zh',
      children: createElement(QueryClientProvider, {
        client,
        children: createElement(MemoryRouter, {
          children: createElement(TooltipProvider, null, [
            createElement(OpenFileContext.Provider, {
              key: 'ctx',
              value: () => {},
              children: createElement(ChatMarkdown, {
                text: markdown,
                bubbles: true,
                inlineHtmlKey,
              }),
            }),
          ]),
        }),
      }),
    }),
  );
}

describe('inline HTML prototype attachment', () => {
  test('isHtmlAttachmentKey matches .html and .htm and rejects non-HTML extensions', () => {
    expect(isHtmlAttachmentKey('team-1/att-1.html')).toBe(true);
    expect(isHtmlAttachmentKey('team-1/att-1.HTM')).toBe(true);
    expect(isHtmlAttachmentKey('team-1/att-1', 'prototype.html')).toBe(true);
    expect(isHtmlAttachmentKey('team-1/att-1.png')).toBe(false);
    expect(isHtmlAttachmentKey('team-1/att-1.pdf')).toBe(false);
    expect(isHtmlAttachmentKey('team-1/att-1.md')).toBe(false);
  });

  test('renders lightweight prototype entry card when not selected for inline preview', () => {
    const attachmentFilesSpy = vi.spyOn(fileData, 'useAttachmentFiles');
    const html = renderMarkdown('![原型对比](attachment:team-1/att-1.html)');

    expect(html).toContain('data-testid="chat-artifact-html"');
    expect(html).toContain('data-testid="chat-artifact-html-open"');
    expect(html).toContain('原型对比');
    expect(html).toContain('交互原型 · 在面板预览');
    expect(html).not.toContain('<iframe');
    expect(html).not.toContain('data-testid="chat-artifact-html-frame"');
    expect(html).not.toContain('data-cairn-inline-fit');
    expect(attachmentFilesSpy).not.toHaveBeenCalled();
  });

  test('renders capped 560px inline iframe without resize bridge when inlineHtmlKey matches', () => {
    vi.spyOn(fileData, 'useAttachmentFiles').mockReturnValue({
      src: '/api/attachments/att-1',
      text: { data: '<h1>Live Prototype</h1>', isPending: false, isError: false },
      size: { data: 24 },
    } as unknown as ReturnType<typeof fileData.useAttachmentFiles>);

    const html = renderMarkdown('![最新原型](attachment:team-1/att-1.html)', 'team-1/att-1.html');

    expect(html).toContain('data-testid="chat-artifact-html"');
    expect(html).toContain('data-immersive-html="true"');
    expect(html).toContain('data-testid="chat-artifact-html-open"');
    expect(html).toContain('data-testid="chat-artifact-html-frame"');
    expect(html).toContain('height:560px');
    expect(html).not.toContain('data-cairn-inline-fit');
  });
});
