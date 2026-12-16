import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, test } from 'vitest';
import {
  clampContextPercent,
  ContextMeterPanel,
  ContextMeterRing,
  contextMeterLines,
  contextPercentOf,
  formatContextTokens,
  MOCK_CONTEXT_PERCENT,
} from '../src/chief/context-meter-ring.js';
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
});
