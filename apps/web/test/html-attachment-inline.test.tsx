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

function renderMarkdown(
  markdown: string,
  inlineHtmlKey?: string | null,
  artifactById: Record<
    string,
    {
      todoId: string;
      fileName: string;
      kind: 'page' | 'file';
      versionId: string;
      versionSeq: number;
      versionCount: number;
      openComments: number;
    }
  > = {},
) {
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
  vi.spyOn(hooks, 'useArtifactOf').mockImplementation((attachmentId) => {
    const data = artifactById[attachmentId];
    return { data } as ReturnType<typeof hooks.useArtifactOf>;
  });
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

function slotTagFor(html: string, slot: string): string {
  const match = new RegExp(`<[^>]*data-slot="${slot}"[^>]*>`).exec(html);
  return match?.[0] ?? '';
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

  test('renders Scheme A unified L1 card for folded historical HTML without prefetching', () => {
    const attachmentFilesSpy = vi.spyOn(fileData, 'useAttachmentFiles');
    const html = renderMarkdown('![原型对比](attachment:team-1/att-1.html)');

    expect(html).toContain('data-testid="chat-artifact-html"');
    expect(html).toContain('data-testid="chat-artifact-html-open"');
    expect(html).toContain('data-attachment-card="true"');
    expect(html).toContain('data-attachment-kind="html"');
    expect(html).toContain('rounded-(--radius-card)');
    expect(html).toContain('bg-card');
    expect(html).toContain('shadow-(--e1)');
    expect(html).toContain('min-h-14');
    const iconSlot = slotTagFor(html, 'attachment-card-icon');
    expect(iconSlot).toContain('size-9');
    expect(iconSlot).toContain('rounded-(--radius-control)');
    expect(iconSlot).toContain('bg-group');
    expect(iconSlot).not.toContain('shadow-(--e1)');
    expect(html).toContain('data-slot="attachment-card-arrow"');
    expect(html).toContain('原型对比');
    expect(html).toContain('HTML · 在面板预览');
    expect(html).not.toContain('交互原型 · 在面板预览');
    expect(html).not.toContain('<iframe');
    expect(html).not.toContain('data-testid="chat-artifact-html-frame"');
    expect(html).not.toContain('data-cairn-inline-fit');
    expect(attachmentFilesSpy).not.toHaveBeenCalled();
  });

  test('falls back to unified HTML card when latest inline HTML fetch fails', () => {
    vi.spyOn(fileData, 'useAttachmentFiles').mockReturnValue({
      src: '/api/attachments/att-fail',
      text: { data: undefined, isPending: false, isError: true },
      size: { data: undefined },
    } as unknown as ReturnType<typeof fileData.useAttachmentFiles>);

    const html = renderMarkdown('![失败报告](attachment:team-1/att-fail.html)', 'team-1/att-fail.html');

    expect(html).toContain('data-testid="chat-artifact-html"');
    expect(html).toContain('data-testid="chat-artifact-html-open"');
    expect(html).toContain('data-attachment-card="true"');
    expect(html).toContain('data-attachment-kind="html"');
    expect(html).toContain('HTML · 在面板预览');
    expect(html).not.toContain('文件 · HTML');
    expect(html).not.toContain('<iframe');
    expect(html).not.toContain('data-testid="chat-artifact-html-frame"');
  });

  test('unifies link-entry HTML, markdown, pdf, and extensionless files under the same card shell', () => {
    const linkHtml = renderMarkdown('[交互说明.html](attachment:team-1/att-link.html)', null, {
      'att-link': {
        todoId: 'todo-1',
        fileName: '交互说明.html',
        kind: 'page',
        versionId: 'v2',
        versionSeq: 2,
        versionCount: 2,
        openComments: 0,
      },
    });
    expect(linkHtml).toContain('data-testid="chat-prototype-entry"');
    expect(linkHtml).toContain('data-attachment-card="true"');
    expect(linkHtml).toContain('data-attachment-kind="html"');
    expect(linkHtml).toContain('HTML · 在面板预览 · 第 2 版');
    expect(linkHtml).toContain('data-slot="attachment-card-arrow"');

    const mdHtml = renderMarkdown('![架构说明.md](attachment:team-1/att-doc.md)', null, {
      'att-doc': {
        todoId: 'todo-1',
        fileName: '架构说明.md',
        kind: 'file',
        versionId: 'v2',
        versionSeq: 2,
        versionCount: 2,
        openComments: 0,
      },
    });
    expect(mdHtml).toContain('data-testid="chat-artifact-card"');
    expect(mdHtml).toContain('data-attachment-card="true"');
    expect(mdHtml).toContain('data-attachment-kind="file"');
    expect(mdHtml).toContain('rounded-(--radius-card)');
    expect(mdHtml).toContain('bg-card');
    expect(mdHtml).toContain('shadow-(--e1)');
    const mdIconSlot = slotTagFor(mdHtml, 'attachment-card-icon');
    expect(mdIconSlot).toContain('size-9');
    expect(mdIconSlot).toContain('rounded-(--radius-control)');
    expect(mdIconSlot).toContain('bg-group');
    expect(mdIconSlot).not.toContain('shadow-(--e1)');
    expect(mdHtml).toContain('Markdown · 第 2 版');
    expect(mdHtml).toContain('data-slot="attachment-card-arrow"');

    const pdfHtml = renderMarkdown('![季度报告.pdf](attachment:team-1/att-rep.pdf)');
    expect(pdfHtml).toContain('data-attachment-card="true"');
    expect(pdfHtml).toContain('data-attachment-kind="pdf"');
    expect(pdfHtml).toContain('>PDF<');
    expect(pdfHtml).not.toContain('文件 · PDF');

    const rawHtml = renderMarkdown('![Makefile](attachment:att-raw)');
    expect(rawHtml).toContain('data-attachment-card="true"');
    expect(rawHtml).toContain('data-attachment-kind="file"');
    expect(rawHtml).toContain('>文件附件<');
  });

  test('detects HTML attachment via artifact.fileName when token and label omit extension', () => {
    const html = renderMarkdown('![验收证明](attachment:att-opaque)', null, {
      'att-opaque': {
        todoId: 'todo-1',
        fileName: 'acceptance-proof.html',
        kind: 'page',
        versionId: 'v2',
        versionSeq: 2,
        versionCount: 2,
        openComments: 0,
      },
    });

    expect(html).toContain('data-attachment-card="true"');
    expect(html).toContain('data-attachment-kind="html"');
    expect(html).toContain('>acceptance-proof<');
    expect(html).toContain('HTML · 在面板预览 · 第 2 版');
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
    expect(html).toContain('sm:h-[560px]');
    expect(html).toContain('aria-label="全屏"');
    expect(html).not.toContain('aria-label="在面板打开"');
    expect(html).not.toContain('data-cairn-inline-fit');
  });

  test('injects designSrcdoc table containment and caps mobile height on inline HTML preview', () => {
    vi.spyOn(fileData, 'useAttachmentFiles').mockReturnValue({
      src: '/api/attachments/att-wide',
      text: {
        data: '<!doctype html><html><body><table><tr><th>A</th><th>B</th><th>C</th><th>D</th><th>E</th><th>F</th><th>G</th><th>H</th></tr></table></body></html>',
        isPending: false,
        isError: false,
      },
      size: { data: 160 },
    } as unknown as ReturnType<typeof fileData.useAttachmentFiles>);

    const html = renderMarkdown('![宽表报告](attachment:team-1/att-wide.html)', 'team-1/att-wide.html');

    expect(html).toContain('data-cairn-preview-containment');
    expect(html).toContain('data-cairn-table-scroll');
    expect(html).toContain('Content-Security-Policy');
    expect(html).toContain('h-[min(380px,48dvh)]');
    expect(html).toContain('sm:h-[560px]');
    expect(html).not.toContain('height:560px');
  });
});
