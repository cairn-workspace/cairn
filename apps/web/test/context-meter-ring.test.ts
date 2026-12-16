import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, test } from 'vitest';
import {
  clampContextPercent,
  ContextMeterRing,
  contextMeterLines,
  contextPercentOf,
  formatContextTokens,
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
  test('stays out of the composer before a reading, while loading, and below half of the compaction point', () => {
    expect(renderRing()).toBe('');
    expect(renderRing({ loading: true })).toBe('');
    expect(renderRing({ context: { tokens: 49_376, contextWindow: 500_000, compactAt: 150_000 } })).toBe('');
    expect(renderRing({ context: { tokens: 90_000, contextWindow: 200_000 } })).toBe('');
  });

  test('from half of the compaction point it shows a filled pie, not a spinner-like ring, with the compact tick', () => {
    const html = renderRing({
      context: { tokens: 90_000, contextWindow: 500_000, compactAt: 150_000 },
    });
    expect(html).toContain('data-percent="18"');
    expect(html).toContain('data-slot="context-pie"');
    expect(html).not.toContain('stroke-dasharray');
    expect(html).toContain('aria-label="上下文 90K / 500K, 150K 时自动压缩"');
    expect(html).toContain('data-compact-tick');
  });

  test('with no compaction point it shows from half the window', () => {
    const html = renderRing({ context: { tokens: 100_000, contextWindow: 200_000 } });
    expect(html).toContain('data-slot="context-pie"');
    expect(html).toContain('data-percent="50"');
    expect(html).not.toContain('data-compact-tick');
  });

  test('shows exactly at half of the compaction point and not one token before', () => {
    expect(renderRing({ context: { tokens: 74_999, contextWindow: 500_000, compactAt: 150_000 } })).toBe(
      '',
    );
    expect(
      renderRing({ context: { tokens: 75_000, contextWindow: 500_000, compactAt: 150_000 } }),
    ).toContain('data-slot="context-pie"');
  });
});
