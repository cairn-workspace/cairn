import { describe, expect, test } from 'vitest';
import { chartSlots, chartTableMarkdown, chatChartSchema } from '../src/protocol/chat-chart.js';

describe('chartTableMarkdown', () => {
  test('escapes backslashes before pipes and flattens newlines in cells', () => {
    const markdown = chartTableMarkdown({
      type: 'bar',
      title: 'A\\|B',
      categories: ['row\\|1\nnext'],
      series: [{ name: 'val\\|x', values: [42] }],
    });
    expect(markdown).toContain('**A\\\\\\|B**');
    expect(markdown).toContain('|  | val\\\\\\|x |');
    expect(markdown).toContain('| row\\\\\\|1 next | 42 |');
  });
  test('renders optional unit and summary and omits trailing block when summary is undefined', () => {
    const withMeta = chartTableMarkdown({
      type: 'line',
      title: 'Latency',
      unit: 'ms',
      categories: ['p50', 'p95'],
      series: [{ name: 'API', values: [12, 45] }],
      summary: 'Within SLO.',
    });
    expect(withMeta).toContain('|  | API (ms) |');
    expect(withMeta.endsWith('\n\nWithin SLO.')).toBe(true);

    const withoutSummary = chartTableMarkdown({
      type: 'bar',
      title: 'Counts',
      categories: ['a'],
      series: [{ name: 'S1', values: [1] }],
    });
    expect(withoutSummary.endsWith('| a | 1 |')).toBe(true);
  });

  test('chatChartSchema enforces matching series value counts and chartSlots reserves before/after slots', () => {
    expect(
      chatChartSchema.safeParse({
        type: 'bar',
        title: 'Valid',
        categories: ['Q1', 'Q2'],
        series: [{ name: 'A', values: [1, 2] }],
      }).success,
    ).toBe(true);

    expect(
      chatChartSchema.safeParse({
        type: 'bar',
        title: 'Mismatch',
        categories: ['Q1', 'Q2'],
        series: [{ name: 'A', values: [1] }],
      }).success,
    ).toBe(false);

    expect(
      chartSlots({
        series: [
          { name: 'Old', values: [1], role: 'before' },
          { name: 'New', values: [2], role: 'after' },
          { name: 'Baseline', values: [3] },
        ],
      }),
    ).toEqual([2, 1, 3]);

    expect(
      chartSlots({
        series: [
          { name: 'First', values: [1] },
          { name: 'Second', values: [2] },
        ],
      }),
    ).toEqual([1, 3]);
  });
});
