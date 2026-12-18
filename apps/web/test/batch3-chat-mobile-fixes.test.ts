import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { createElement, type ReactNode } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { MemoryRouter } from 'react-router';
import { describe, expect, test } from 'vitest';
import { COORDINATOR_COL_MAX_CLS } from '../src/components/chat/message-bubble.js';
import { ChatMarkdown } from '../src/detail/chat-markdown.js';
import { I18nProvider } from '../src/i18n/provider.js';
import { citationLabel, splitFileExt, truncateMiddle } from '../src/lib/truncate-middle.js';

const WEB_ROOT = resolve(import.meta.dirname, '..');
const readSrc = (relPath: string) => readFileSync(resolve(WEB_ROOT, relPath), 'utf8');

function renderMarkdown(text: string): string {
  const tree: ReactNode = createElement(MemoryRouter, {
    children: createElement(I18nProvider, {
      initialLocale: 'zh',
      children: createElement(ChatMarkdown, { text }),
    }),
  });
  return renderToStaticMarkup(tree);
}

describe('Batch 3 chat, mobile chrome, BrowserPane, TokenGate, Cmd+K, typography, and P2-01 fixes', () => {
  test('P0-04: composer Stop and unified circular ArrowUp Send surfaces', () => {
    const composer = readSrc('src/chief/composer-surface.tsx');
    expect(composer).toContain('data-testid="chief-composer-stop"');
    expect(composer).toContain('ArrowUp');
    expect(composer).not.toContain('CornerDownLeft');

    const memEdit = readSrc('src/chief/memory-edit-composer.tsx');
    expect(memEdit).toContain('data-testid="memory-edit-stop"');
    expect(memEdit).toContain('ArrowUp');

    const selReply = readSrc('src/chief/selection-reply.tsx');
    expect(selReply).toContain('ArrowUp');
    expect(selReply).not.toContain('CornerDownLeft');

    const threadReply = readSrc('src/components/thread/thread-reply.tsx');
    expect(threadReply).toContain('rounded-full');
  });

  test('P0-08: 390px mobile drawer initialFocus, touch drag hold guard, hidden resize handle, slim tabs, and opaque topbar', () => {
    const appSidebar = readSrc('src/board/app-sidebar.tsx');
    expect(appSidebar).toContain('initialFocus={drawerRef}');
    expect(appSidebar).toContain('inDrawer');

    const sidebar = readSrc('src/board/sidebar.tsx');
    expect(sidebar).toContain('TOUCH_DRAG_HOLD_MS');
    expect(sidebar).toContain('{!inDrawer && (');
    expect(sidebar).toContain('disabled={inDrawer}');

    const phoneTabs = readSrc('src/board/phone-tabs.tsx');
    expect(phoneTabs).toContain('h-13');
    expect(phoneTabs).not.toContain('h-16.5');
    expect(phoneTabs).toContain('rounded-(--radius-card)');

    const narrowChrome = readSrc('src/board/narrow-chrome.tsx');
    expect(narrowChrome).toContain('bg-popover px-3');
    expect(narrowChrome).not.toContain('bg-popover/90');
  });

  test('P0-09: mobile BrowserPane back exit, viewport height, takeover availability, and neutral placeholder surface', () => {
    const home = readSrc('src/board/home-c.tsx');
    expect(home).toContain('data-testid="browser-pane-mobile-head"');
    expect(home).toContain('data-testid="browser-pane-back"');

    const pane = readSrc('src/board/browser-pane.tsx');
    expect(pane).toContain('max-sm:min-h-[60dvh]');
    expect(pane).toContain('pointer-coarse:h-10');
    expect(pane).toContain('return true;');

    const liveView = readSrc('src/board/browser-live-view.tsx');
    expect(liveView).toContain("drawn ? 'bg-(--screen-letterbox)' : 'bg-group'");
  });

  test('P0-10: TokenGate dark Clerk sync, vertical scroll container, BrandGlyph, and SearchPanel ARIA + loading + row-0 highlight', () => {
    const gate = readSrc('src/overlay/token-gate.tsx');
    expect(gate).toContain('clerkAppearance()');
    expect(gate).toContain('overflow-y-auto');
    expect(gate).toContain('<BrandGlyph');

    const searchPanel = readSrc('src/overlay/search-panel.tsx');
    expect(searchPanel).toContain('role="combobox"');
    expect(searchPanel).toContain('role="listbox"');
    expect(searchPanel).toContain('data-testid="search-loading"');
    expect(searchPanel).toContain('pointer-coarse:hidden');
  });

  test('P1-05: wider Coordinator stream column, nowrap table headers, single Mermaid framing, chart padding, and middle truncation', () => {
    expect(COORDINATOR_COL_MAX_CLS).toContain('w-full max-w-full');
    expect(COORDINATOR_COL_MAX_CLS).toContain('@min-[28rem]/chat:max-w-[min(85%,42rem,calc(100%-10rem))]');
    const rows = readSrc('src/chief/chief-message-rows.tsx');
    expect(rows).toContain('COORDINATOR_COL_CLS');

    const mermaid = readSrc('src/detail/mermaid-block.tsx');
    expect(mermaid).toContain("drawn && 'rounded-(--radius-card) border border-border bg-card dark:bg-background'");

    expect(splitFileExt('a4-journey-report.md')).toEqual({
      stem: 'a4-journey-report',
      ext: '.md',
    });
    expect(splitFileExt('.gitignore')).toEqual({ stem: '.gitignore', ext: '' });
    expect(splitFileExt('Makefile')).toEqual({ stem: 'Makefile', ext: '' });
    const tile = readSrc('src/components/composer-attachment-tile.tsx');
    expect(tile).toContain('splitFileExt(name)');
    expect(tile).toContain('flex-none');

    const chart = readSrc('src/components/chat/chat-chart.tsx');
    expect(chart).toContain('chartPadLeft');
    expect(chart).toContain('labelEvery');

    const tableHtml = renderMarkdown(
      [
        '| 作者 | 其他（web/test/ci/daemon/ui/server/coordinator） |',
        '| --- | --- |',
        '| xiechimon | 9 |',
      ].join('\n'),
    );
    expect(tableHtml).toMatch(/<th[^>]*whitespace-nowrap/);
    expect(readSrc('src/detail/chat-markdown.tsx')).toContain('data-scrollable');
  });

  test('P1-06: typography weight 600, no-autospace code, 0px placeholder alignment, heading scale hierarchy, sans OAR H1, and path-aware truncateMiddle', () => {
    const css = readSrc('src/styles/app.css');
    expect(css).toContain('text-autospace: no-autospace');
    expect(css).not.toMatch(/::placeholder\s*\{[^}]*text-indent:\s*2px/);

    const tokens = readSrc('src/styles/shadcn.css');
    expect(tokens).toContain('--voice-greeting-weight: 600;');
    expect(tokens).not.toContain('--voice-greeting-weight: 320;');
    expect(tokens).not.toContain('--voice-greeting-weight: 360;');

    const hdHtml = renderMarkdown('## 二级\n\n### 三级\n\n##### 五级');
    expect(hdHtml).toContain('chat-md-head--2');
    expect(hdHtml).toContain('text-body text-(--foreground)');
    expect(hdHtml).toContain('chat-md-head--3');
    expect(hdHtml).toContain('text-ui text-content-secondary');
    expect(hdHtml).toContain('chat-md-head--5');
    expect(hdHtml).toContain('text-caption text-content-secondary');

    expect(truncateMiddle('apps/web/src/oar/worker-stream-page.tsx', 34)).toBe(
      'apps/web/…/worker-stream-page.tsx',
    );
    const shortMd = truncateMiddle(
      'quarterly-architecture-migration-verification-report-2026-v4.md',
      12,
    );
    expect(Array.from(shortMd).length).toBeLessThanOrEqual(12);
    expect(shortMd.endsWith('.md')).toBe(true);
    const cited = citationLabel(
      'https://example.com/reports/2026/11/relay-retry-budget-comparison-final',
    );
    expect(cited.startsWith('example.com/…/')).toBe(true);
    expect(Array.from(cited).length).toBeLessThanOrEqual(40);

    expect(readSrc('src/oar/sessions-list-panel.tsx')).not.toContain('voice-title');
    expect(readSrc('src/oar/coordinator-stream-page.tsx')).not.toContain('voice-title');
    expect(readSrc('src/oar/worker-stream-page.tsx')).not.toContain('voice-title');
    expect(readSrc('src/runs/run-trace.tsx')).not.toContain('break-all');
  });

  test('P2-01: anti-spoofing GitHub #PR chip, compact mention popover, no role=application, and desktop composer env pill', () => {
    const html = renderMarkdown(
      [
        '合法 PR：https://github.com/xiechimon/cairn/pull/2657',
        '',
        '伪造域名：https://github.com.evil.io/xiechimon/cairn/pull/99',
      ].join('\n'),
    );
    expect(html).toContain('data-slot="pr-chip"');
    expect(html).toContain('data-pr-state="open"');
    expect(html).toContain('cairn#2657');
    expect(html).not.toContain('evil.io/xiechimon/cairn/pull/99" data-slot="pr-chip"');
    expect(html).not.toContain('cairn#99');

    expect(readSrc('src/overlay/mention-inline.tsx')).toContain('w-84');
    expect(readSrc('src/components/model-browser.tsx')).not.toContain('role="application"');
    const composerSrc = readSrc('src/chief/composer-surface.tsx');
    expect(composerSrc).toContain('data-testid="composer-status-pill"');
    expect(composerSrc).not.toContain('data-testid="composer-env-pill"');
  });
});
