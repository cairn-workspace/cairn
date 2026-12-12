import { readFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, test } from 'vitest';
import {
  type OarInspectorViewportPanelProps,
  OarInspectorViewportPanel,
  type OarInspectorViewportSnapshot,
} from '../src/oar/inspector-viewport-panel.js';
import { scanFile } from './i18n-scan.js';

const SRC = resolve(import.meta.dirname, '../src');

function renderViewport(props: Partial<OarInspectorViewportPanelProps> = {}): string {
  return renderToStaticMarkup(
    createElement(OarInspectorViewportPanel, { viewport: null, ...props }),
  );
}

function count(html: string, testId: string): number {
  return html.split(`data-testid="${testId}"`).length - 1;
}

function tagOf(html: string, needle: string): string {
  const at = html.indexOf(needle);
  if (at < 0) return '';
  const start = html.lastIndexOf('<', at);
  const end = html.indexOf('>', at);
  return html.slice(start, end + 1);
}

function textOf(html: string, testId: string): string {
  const match = new RegExp(`data-testid="${testId}"[^>]*>([^<]*)<`).exec(html);
  return match?.[1] ?? '';
}

const VIEWPORT: OarInspectorViewportSnapshot = {
  kind: 'browser',
  width: 1280,
  height: 720,
  url: 'https://example.com/dashboard?view=overview',
  imageUrl: 'data:image/jpeg;base64,AAAA',
  capturedAt: new Date(2026, 0, 5, 9, 7).getTime(),
};

describe('OarInspectorViewportPanel ready state', () => {
  test('renders the captured frame with kind, dimensions, URL and capture time', () => {
    const html = renderViewport({ viewport: VIEWPORT });

    expect(html).toContain('data-testid="oar-inspector-viewport-panel"');
    expect(html).toContain('data-status="ready"');
    expect(html).toContain('data-kind="browser"');
    expect(textOf(html, 'oar-viewport-meta')).toBe('Browser · 1280 × 720');

    const frame = tagOf(html, 'data-testid="oar-viewport-frame"');
    expect(frame).toContain(`src="${VIEWPORT.imageUrl ?? ''}"`);
    expect(frame).toContain('alt="Live viewport snapshot"');

    expect(textOf(html, 'oar-viewport-url')).toBe(VIEWPORT.url);
    expect(html).toContain('Captured 09:07');
    expect(count(html, 'oar-viewport-empty')).toBe(0);
    expect(count(html, 'oar-viewport-no-frame')).toBe(0);
  });

  test('says no frame was captured instead of showing an empty stage', () => {
    const html = renderViewport({ viewport: { ...VIEWPORT, imageUrl: null } });

    expect(html).toContain('data-testid="oar-viewport-no-frame"');
    expect(html).toContain('No frame captured yet');
    expect(count(html, 'oar-viewport-frame')).toBe(0);
    expect(count(html, 'oar-viewport-empty')).toBe(0);
  });

  test('shows the empty state only when no viewport is selected', () => {
    const html = renderViewport({ viewport: null, status: 'ready' });

    expect(html).toContain('data-testid="oar-viewport-empty"');
    expect(html).toContain('No viewport selected');
    expect(count(html, 'oar-viewport-frame')).toBe(0);
    expect(count(html, 'oar-viewport-no-frame')).toBe(0);
  });
});

describe('OarInspectorViewportPanel honest states', () => {
  test('shows loading without a frame or an empty claim', () => {
    const html = renderViewport({ viewport: VIEWPORT, status: 'loading' });

    expect(html).toContain('data-status="loading"');
    expect(html).toContain('data-testid="oar-viewport-loading"');
    expect(html).toContain('Loading viewport');
    expect(count(html, 'oar-viewport-frame')).toBe(0);
    expect(count(html, 'oar-viewport-empty')).toBe(0);
  });

  test('shows the error with its plain sentence and never claims empty', () => {
    const html = renderViewport({
      viewport: VIEWPORT,
      status: 'error',
      errorMessage: 'The runner stopped sending frames',
    });

    expect(html).toContain('data-status="error"');
    expect(html).toContain('data-testid="oar-viewport-error"');
    expect(html).toContain('Could not load the viewport');
    expect(textOf(html, 'oar-viewport-error-message')).toBe(
      'The runner stopped sending frames',
    );
    expect(count(html, 'oar-viewport-frame')).toBe(0);
    expect(count(html, 'oar-viewport-empty')).toBe(0);
  });

  test('keeps ready/loading/error distinct in the markup', () => {
    for (const status of ['ready', 'loading', 'error'] as const) {
      const html = renderViewport({ viewport: VIEWPORT, status });
      expect(html).toContain(`data-status="${status}"`);
    }
  });
});

describe('OarInspectorViewportPanel scans clean', () => {
  const viewportSource = readFileSync(join(SRC, 'oar/inspector-viewport-panel.tsx'), 'utf8');

  test('the file passes the i18n scanner with no CJK or Latin bypass', () => {
    for (const rel of ['oar/inspector-viewport-panel.tsx']) {
      const found = scanFile(join(SRC, rel), SRC, true, true);
      const cjk = found.filter(
        (item) => item.kind === 'literal' || item.kind === 'template' || item.kind === 'jsx-text',
      );
      const latin = found.filter((item) => item.kind.startsWith('latin'));
      expect(cjk).toEqual([]);
      expect(latin).toEqual([]);
    }
  });

  test('the file carries none of the unslop structural signs', () => {
    const banned: readonly (readonly [string, RegExp])[] = [
      ['uppercase', /(?:^|\s)uppercase(?:\s|$)|text-transform:\s*uppercase/],
      ['letter spacing', /\btracking-(?!normal(?![\w-]))[\w[\].-]+/],
      ['heavy weight', /font-(?:extrabold|black)|font-weight:\s*[89]\d\d/],
      ['italic chrome', /\bitalic\b|font-style:\s*italic/],
      ['transition all', /transition-all|transition(?:-property)?:\s*all/],
      ['state transform', /(?:hover|focus|focus-visible):-?(?:scale|translate|rotate)-/],
      ['gradient text', /bg-clip-text|background-clip:\s*text/],
      ['attention loop', /animate-(?:ping|bounce)/],
      ['sparkle icon', /\b(?:Sparkles?|WandSparkles|Wand2?)\b/],
      ['raw hex color', /#[0-9a-fA-F]{3,8}\b/],
    ];
    for (const source of [viewportSource]) {
      const offenders = banned.filter(([, pattern]) => pattern.test(source)).map(([name]) => name);
      expect(offenders).toEqual([]);
    }
  });
});
