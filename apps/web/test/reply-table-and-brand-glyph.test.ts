import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { createElement, type ReactNode } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { MemoryRouter } from 'react-router';
import { describe, expect, it } from 'vitest';
import { ChatMarkdown } from '../src/detail/chat-markdown.js';
import { I18nProvider } from '../src/i18n/provider.js';

const WEB_ROOT = join(import.meta.dirname, '..');

function renderMarkdown(text: string): string {
  const tree: ReactNode = createElement(MemoryRouter, {
    children: createElement(I18nProvider, {
      initialLocale: 'zh',
      children: createElement(ChatMarkdown, { text }),
    }),
  });
  return renderToStaticMarkup(tree);
}

describe('reply tables, code scroll-fade, and ⌘K BrandGlyph (S5)', () => {
  it('attaches horizontal scroll-fade-h to md-table and md-code-block scrollers and adds slash wbr in wide table headers while preserving inline styles', () => {
    const html = renderMarkdown(
      [
        '| *强调/斜杠* | 其他（web/test/ci/daemon/ui/server/coordinator） |',
        '| --- | --- |',
        '| xiechimon | 9 |',
        '',
        '```ts',
        'const veryLongLine = "x".repeat(120);',
        '```',
      ].join('\n'),
    );

    expect(html).toMatch(/class="[^"]*scroll-fade-h[^"]*"[^>]*data-testid="md-table"/);
    expect(html).toContain('<em><span>强调/<wbr/>斜杠</span></em>');
    expect(html).toContain('其他（web/<wbr/>test/<wbr/>ci/<wbr/>daemon/<wbr/>ui/<wbr/>server/<wbr/>coordinator）');
    expect(html).toMatch(/class="overflow-x-auto overscroll-x-contain[^"]* scroll-fade-h"><pre/);

    const src = readFileSync(join(WEB_ROOT, 'src/detail/chat-markdown.tsx'), 'utf8');
    expect(src).toContain('useScrollFade');
    expect(src).toContain("orientation: 'horizontal'");
  });

  it('uses BrandGlyph instead of Kanban for Coordinator navigation in CommandPalette', () => {
    const src = readFileSync(join(WEB_ROOT, 'src/overlay/search-panel.tsx'), 'utf8');
    expect(src).not.toContain('Kanban');
    expect(src).toContain('BrandGlyph');
  });
});
