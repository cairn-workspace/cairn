import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, test } from 'vitest';
import {
  CONTEXT_PERCENT_SHOW_THRESHOLD,
  clampContextPercent,
  ContextMeterPanel,
  ContextMeterRing,
  contextMeterLines,
  contextPercentOf,
  formatContextTokens,
  MOCK_CONTEXT_PERCENT,
  shouldShowContextPercent,
} from '../src/coordinator/context-meter-ring.js';
import { I18nProvider } from '../src/i18n/provider.js';

function renderRing(props: Parameters<typeof ContextMeterRing>[0] = {}): string {
  return renderToStaticMarkup(
    createElement(I18nProvider, {
      initialLocale: 'zh',
      children: createElement(ContextMeterRing, props),
    }),
  );
}

describe('context meter reading', () => {
  test('clamps and rounds the filled share', () => {
    expect(clampContextPercent(-3)).toBe(0);
    expect(clampContextPercent(5.4)).toBe(5);
    expect(clampContextPercent(100.9)).toBe(100);
    expect(contextPercentOf(null)).toBeNull();
    expect(contextPercentOf({ tokens: 10, contextWindow: 0 })).toBeNull();
    expect(contextPercentOf({ tokens: 23_456, contextWindow: 128_000 })).toBe(18);
  });

  test('formats compact token counts', () => {
    expect(formatContextTokens(640)).toBe('640');
    expect(formatContextTokens(3_640)).toBe('3.6K');
    expect(formatContextTokens(76_000)).toBe('76K');
    expect(formatContextTokens(1_000_000)).toBe('1M');
  });

  test('names used, window and the compaction point', () => {
    const t = (source: string, vars?: Record<string, string | number>) =>
      source.replace(/\{(\w+)\}/g, (_, name: string) => String(vars?.[name] ?? ''));
    expect(contextMeterLines(t, { tokens: 76_000, contextWindow: 200_000, compactAt: 92_000 })).toEqual([
      '上下文 76K / 200K',
      '92K 时自动压缩',
    ]);
    expect(contextMeterLines(t, { tokens: 88_400, contextWindow: 200_000, compactAt: 92_000 })[1]).toBe(
      '再用 3.6K 就自动压缩',
    );
  });
});

describe('ContextMeterRing', () => {
  test('keeps a quiet mock ring before the first reading', () => {
    const html = renderRing();
    expect(html).toContain('data-testid="composer-context-meter"');
    expect(html).toContain('data-mock=""');
    expect(html).toContain(`data-percent="${MOCK_CONTEXT_PERCENT}"`);
    expect(html).toContain('aria-label="上下文（示意）"');
  });

  test('fills against the model window and exposes the compact tick', () => {
    const html = renderRing({
      context: { tokens: 49_376, contextWindow: 500_000, compactAt: 150_000 },
    });
    expect(html).toContain('data-percent="10"');
    expect(html).not.toContain('data-mock');
    expect(html).toContain('aria-label="上下文 49K / 500K, 150K 时自动压缩"');
    expect(html).toContain('data-compact-tick');
  });

  test('loading never claims a mock reading', () => {
    const html = renderRing({ loading: true });
    expect(html).toContain('aria-busy="true"');
    expect(html).toContain('aria-label="正在加载用量…"');
    expect(html).not.toContain('上下文（示意）');
  });

  test('meter panel shows reading and auto-compact point without a manual compact button', () => {
    const html = renderToStaticMarkup(
      createElement(I18nProvider, {
        initialLocale: 'zh',
        children: createElement(ContextMeterPanel, {
          context: { tokens: 96_000, contextWindow: 200_000, compactAt: 150_000 },
        }),
      }),
    );
    expect(html).toContain('data-testid="context-panel-reading"');
    expect(html).toContain('96K / 200K');
    expect(html).toContain('data-testid="context-panel-compact"');
    expect(html).toContain('150K');
    expect(html).not.toContain('data-testid="context-panel-compact-btn"');
    expect(html).not.toContain('压缩上下文');
  });

  test('1A threshold hides percent below 75% and reveals it at or above 75% or near compaction', () => {
    expect(CONTEXT_PERCENT_SHOW_THRESHOLD).toBe(75);
    expect(shouldShowContextPercent({ tokens: 74_000, contextWindow: 100_000 }, false)).toBe(false);
    expect(shouldShowContextPercent({ tokens: 75_000, contextWindow: 100_000 }, false)).toBe(true);
    expect(
      shouldShowContextPercent({ tokens: 40_000, contextWindow: 100_000, compactAt: 42_000 }, false),
    ).toBe(true);
    expect(shouldShowContextPercent({ tokens: 90_000, contextWindow: 100_000 }, true)).toBe(false);

    const lowHtml = renderRing({
      inPill: true,
      context: { tokens: 12_000, contextWindow: 100_000 },
    });
    expect(lowHtml).toContain('data-show-percent="false"');
    expect(lowHtml).toContain('data-pill-zone="meter"');
    expect(lowHtml).toContain('w-6');
    expect(lowHtml).toContain('p-0');
    expect(lowHtml).toContain('border-0');
    expect(lowHtml).not.toContain('w-auto');
    expect(lowHtml).not.toContain('data-testid="composer-context-percent"');

    const highHtml = renderRing({
      inPill: true,
      context: { tokens: 78_000, contextWindow: 100_000 },
    });
    expect(highHtml).toContain('data-show-percent="true"');
    expect(highHtml).toContain('data-pill-zone="meter"');
    expect(highHtml).toContain('w-auto');
    expect(highHtml).toContain('border-0');
    expect(highHtml).toContain('data-testid="composer-context-percent"');
    expect(highHtml).toContain('78%');

    const compactHtml = renderRing({
      inPill: true,
      context: { tokens: 40_000, contextWindow: 100_000, compactAt: 42_000 },
    });
    expect(compactHtml).toContain('data-show-percent="true"');
    expect(compactHtml).toContain('40%');
  });
});
