import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, test } from 'vitest';
import { I18nProvider } from '../src/i18n/provider.js';
import OarInspectorDiffPanel, {
  type OarDiffFileStatus,
  type OarInspectorDiffFile,
  type OarInspectorDiffPanelProps,
} from '../src/oar/inspector-diff-panel.js';

/**
 * Gate 5 (OAR vNext): the diff/files surface must stay usable at 50+ changed
 * files with a Unified/Split toggle. This test is the measured counterpart to
 * the structural assertions in `oar-inspector-diff-panel.test.tsx`: it builds
 * a realistic 60-file fixture, renders it repeatedly with both layouts, and
 * reports the timings it actually observed (no synthetic pass numbers).
 *
 * Rendering is server-side on purpose: it isolates React's render cost from
 * browser layout/paint, so the number is a reproducible upper bound on the
 * work the browser tab must do for one diff render. Virtualization of the file
 * list is asserted by DOM row count, not by trusting a prop.
 */

const STATUSES: readonly OarDiffFileStatus[] = ['added', 'modified', 'deleted', 'renamed'];
const FILE_COUNT = 60;
const HUNKS_PER_FILE = 3;
const LINES_PER_HUNK = 80;
const MAX_HUNK_LINES = 400;

interface Fixture {
  files: OarInspectorDiffFile[];
  oversizedPath: string;
}

function makeFixture(
  count: number,
  hunksPerFile = HUNKS_PER_FILE,
  linesPerHunk = LINES_PER_HUNK,
): Fixture {
  const files: OarInspectorDiffFile[] = [];
  for (let index = 0; index < count; index += 1) {
    const status = STATUSES[index % STATUSES.length] ?? 'modified';
    const hunks = Array.from({ length: hunksPerFile }, (_, hunkIndex) => ({
      header: `@@ -${hunkIndex * linesPerHunk + 1},${linesPerHunk} +${hunkIndex * linesPerHunk + 1},${linesPerHunk} @@ path ${index}`,
      lines: Array.from({ length: linesPerHunk }, (_, lineIndex) => ({
        kind: (lineIndex % 5 === 0 ? 'add' : lineIndex % 7 === 0 ? 'remove' : 'context') as
          | 'add'
          | 'remove'
          | 'context',
        text: `file-${index} hunk-${hunkIndex} line-${lineIndex} ${'x'.repeat(24)}`,
        oldNumber: hunkIndex * linesPerHunk + lineIndex + 1,
        newNumber: hunkIndex * linesPerHunk + lineIndex + 1,
      })),
    }));
    files.push({
      path: `src/modules/module-${String(index).padStart(3, '0')}/index.ts`,
      previousPath: status === 'renamed' ? `src/legacy/module-${index}.ts` : null,
      status,
      additions: hunksPerFile * linesPerHunk,
      deletions: Math.floor(hunksPerFile * linesPerHunk / 3),
      hunks,
    });
  }
  const oversizedPath = files[0]?.path ?? '';
  if (files[0] !== undefined) {
    files[0] = {
      ...files[0],
      hunks: [
        {
          header: '@@ -1,600 +1,600 @@ oversized file',
          lines: Array.from({ length: MAX_HUNK_LINES + 200 }, (_, lineIndex) => ({
            kind: 'context' as const,
            text: `oversized-line-${lineIndex}`,
            oldNumber: lineIndex + 1,
            newNumber: lineIndex + 1,
          })),
        },
      ],
    };
  }
  return { files, oversizedPath };
}

function render(props: Partial<OarInspectorDiffPanelProps>): string {
  return renderToStaticMarkup(
    createElement(I18nProvider, {
      initialLocale: 'en',
      children: createElement(OarInspectorDiffPanel, {
        files: [],
        maxHunkLines: MAX_HUNK_LINES,
        ...props,
      }),
    }),
  );
}

function count(html: string, testId: string): number {
  return html.split(`data-testid="${testId}"`).length - 1;
}

function percentile(samples: readonly number[], fraction: number): number {
  const sorted = [...samples].sort((a, b) => a - b);
  const index = Math.min(sorted.length - 1, Math.ceil(fraction * sorted.length) - 1);
  return sorted[index] ?? 0;
}

function median(samples: readonly number[]): number {
  const sorted = [...samples].sort((a, b) => a - b);
  const middle = Math.floor(sorted.length / 2);
  if (sorted.length % 2 === 0) return ((sorted[middle - 1] ?? 0) + (sorted[middle] ?? 0)) / 2;
  return sorted[middle] ?? 0;
}

function bench(label: string, renderOnce: () => string, iterations = 12): number[] {
  for (let index = 0; index < 2; index += 1) renderOnce();
  const samples: number[] = [];
  for (let index = 0; index < iterations; index += 1) {
    const started = performance.now();
    const html = renderOnce();
    samples.push(performance.now() - started);
    if (html.length === 0) throw new Error(`${label}: empty render`);
  }
  const p50 = median(samples);
  const p95 = percentile(samples, 0.95);
  console.log(
    `[gate5] ${label}: n=${iterations} p50=${p50.toFixed(2)}ms p95=${p95.toFixed(2)}ms ` +
      `min=${Math.min(...samples).toFixed(2)}ms max=${Math.max(...samples).toFixed(2)}ms`,
  );
  return samples;
}

describe('Gate 5: 50+ file diff render (measured, 实测)', () => {
  const fixture = makeFixture(FILE_COUNT);

  test('60-file fixture renders a windowed file list in both layouts', () => {
    for (const mode of ['unified', 'split'] as const) {
      const html = render({ files: fixture.files, diffMode: mode });
      expect(html).toContain('60 files');
      const rows = count(html, 'oar-diff-file-row');
      expect(rows, 'file list must be windowed, not one DOM node per file').toBeGreaterThan(0);
      expect(rows).toBeLessThan(FILE_COUNT);
      expect(html).not.toContain('module-059/index.ts');
      expect(html, 'one file diff must be mounted at a time').toContain('module-000/index.ts');
    }
  });

  test('unified and split layouts render bounded hunks with an honest truncation note', () => {
    const unified = render({
      files: fixture.files,
      selectedPath: fixture.oversizedPath,
      diffMode: 'unified',
    });
    const split = render({
      files: fixture.files,
      selectedPath: fixture.oversizedPath,
      diffMode: 'split',
    });

    expect(count(unified, 'oar-diff-line')).toBeLessThanOrEqual(MAX_HUNK_LINES);
    expect(count(split, 'oar-diff-split-row')).toBeLessThanOrEqual(MAX_HUNK_LINES);
    expect(unified).toContain('data-testid="oar-diff-truncated"');
    expect(split).toContain('data-testid="oar-diff-truncated"');
    expect(unified).toContain('200 more lines not shown');
    expect(count(split, 'oar-diff-split-cell')).toBeGreaterThan(0);
    expect(split).toContain('data-side="left"');
    expect(split).toContain('data-side="right"');
  });

  test('60-file unified render timing stays bounded', () => {
    const samples = bench(
      `60 files / ${MAX_HUNK_LINES} hunk lines / unified`,
      () => render({ files: fixture.files, diffMode: 'unified' }),
    );
    expect(median(samples)).toBeLessThan(1500);
    expect(percentile(samples, 0.95)).toBeLessThan(2500);
  });

  test('60-file split render timing stays bounded', () => {
    const samples = bench(
      `60 files / ${MAX_HUNK_LINES} hunk lines / split`,
      () => render({ files: fixture.files, diffMode: 'split' }),
    );
    expect(median(samples)).toBeLessThan(1500);
    expect(percentile(samples, 0.95)).toBeLessThan(2500);
  });

  test('walking selection across all 60 files is bounded per file', () => {
    const started = performance.now();
    const perFile: number[] = [];
    for (const file of fixture.files) {
      const t0 = performance.now();
      const html = render({
        files: fixture.files,
        selectedPath: file.path,
        diffMode: 'unified',
      });
      perFile.push(performance.now() - t0);
      expect(html).toContain('data-testid="oar-diff-file-diff"');
    }
    const total = performance.now() - started;
    console.log(
      `[gate5] 60 sequential file selections: total=${total.toFixed(2)}ms ` +
        `p50=${median(perFile).toFixed(2)}ms p95=${percentile(perFile, 0.95).toFixed(2)}ms ` +
        `max=${Math.max(...perFile).toFixed(2)}ms`,
    );
    expect(percentile(perFile, 0.95)).toBeLessThan(1500);
  });

  test('virtualization keeps a 100-file fixture bounded too', () => {
    const hundred = makeFixture(100);
    const html = render({ files: hundred.files, diffMode: 'unified' });
    expect(html).toContain('100 files');
    expect(count(html, 'oar-diff-file-row')).toBeLessThan(100);
  });
});
