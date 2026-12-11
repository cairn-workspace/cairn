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

describe('inline HTML prototype attachment', () => {
  test('isHtmlAttachmentKey matches .html and .htm and rejects non-HTML extensions', () => {
    expect(isHtmlAttachmentKey('team-1/att-1.html')).toBe(true);
    expect(isHtmlAttachmentKey('team-1/att-1.HTM')).toBe(true);
    expect(isHtmlAttachmentKey('team-1/att-1', 'prototype.html')).toBe(true);
    expect(isHtmlAttachmentKey('team-1/att-1.png')).toBe(false);
    expect(isHtmlAttachmentKey('team-1/att-1.pdf')).toBe(false);
    expect(isHtmlAttachmentKey('team-1/att-1.md')).toBe(false);
  });

  test('renders sandboxed inline HTML card inside a full-width reply-block with CSP and expand button', () => {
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
    vi.spyOn(fileData, 'useAttachmentFiles').mockReturnValue({
      kind: 'text',
      live: false,
      url: '/api/attachments/team-1/att-1.html',
      src: '/api/attachments/team-1/att-1.html',
      fixture: undefined,
      downloadHref: '/api/attachments/team-1/att-1.html?download=1',
      readsText: true,
      readsDocument: false,
      size: undefined,
      document: { data: undefined, isPending: false, isError: false } as never,
      text: {
        data: '<!doctype html><html><body><button>Switch</button></body></html>',
        isPending: false,
        isError: false,
      } as never,
    });

    const html = renderToStaticMarkup(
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
                  text: '![原型对比](attachment:team-1/att-1.html)',
                  bubbles: true,
                }),
              }),
            ]),
          }),
        }),
      }),
    );

    expect(html).toContain('data-testid="chat-artifact-html"');
    expect(html).toContain('data-immersive-html="true"');
    expect(html).toContain('data-testid="chat-artifact-html-frame"');
    expect(html).toContain('scrolling="no"');
    expect(html).toContain('data-cairn-inline-fit');
    expect(html).toContain('overflow:hidden');
    expect(html).toContain('d.style.zoom');
    expect(html).toContain('addEventListener(&#x27;resize&#x27;');
    expect(html).toContain('sandbox="allow-scripts allow-forms allow-downloads"');
    expect(html).toContain('Content-Security-Policy');
    expect(html).toContain('data-testid="chat-artifact-html-open"');
    expect(html).not.toContain('data-testid="chat-artifact-title"');
    expect(html).toContain('class="relative max-w-full w-full"');
    expect(html).toContain('data-full-width="true"');
  });
});
