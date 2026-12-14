import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, test } from 'vitest';
import { I18nProvider } from '../src/i18n/provider.js';
import OarInspectorDiffPanel, {
  type OarDiffFileStatus,
  type OarDiffMode,
  type OarInspectorDiffFile,
  type OarInspectorDiffPanelProps,
  type OarInspectorDiffStatus,
} from '../src/oar/inspector-diff-panel.js';

const STATUSES: readonly OarDiffFileStatus[] = ['added', 'modified', 'deleted', 'renamed'];

function diffFile(index: number): OarInspectorDiffFile {
  const status = STATUSES[index % STATUSES.length] ?? 'modified';
  return {
    path: `src/module-${index}.ts`,
    status,
    additions: index + 1,
    deletions: index % 4,
    hunks: [
      {
        header: `@@ -1,2 +1,3 @@ module ${index}`,
        lines: [
          { kind: 'context', text: `unique-line-${index}`, oldNumber: 1, newNumber: 1 },
          { kind: 'add', text: `added-${index}`, newNumber: 2 },
          { kind: 'remove', text: `removed-${index}`, oldNumber: 2 },
        ],
      },
    ],
  };
}

function files(count: number): OarInspectorDiffFile[] {
  return Array.from({ length: count }, (_, index) => diffFile(index));
}

function render(props: Partial<OarInspectorDiffPanelProps> = {}): string {
  return renderToStaticMarkup(
    createElement(I18nProvider, {
      initialLocale: 'en',
      children: createElement(OarInspectorDiffPanel, {
        files: [],
        ...props,
      }),
    }),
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

describe('OarInspectorDiffPanel file list', () => {
  test('renders a bounded window for 60+ changed files instead of every row', () => {
    const html = render({ files: files(63) });

    expect(html).toContain('data-testid="oar-inspector-diff-panel"');
    expect(html).toContain('63 files');

    const rows = count(html, 'oar-diff-file-row');
    expect(rows).toBeGreaterThan(0);
    expect(rows).toBeLessThan(63);

    expect(html).toContain('src/module-0.ts');
    expect(html).not.toContain('src/module-62.ts');
  });

  test('shows every file status badge and its +/- line counts', () => {
    const html = render({ files: files(4), selectedPath: null });

    expect(html).toContain('>Added<');
    expect(html).toContain('>Modified<');
    expect(html).toContain('>Deleted<');
    expect(html).toContain('>Renamed<');

    expect(textOf(html, 'oar-diff-file-additions')).toBe('+1');
    expect(textOf(html, 'oar-diff-file-deletions')).toBe('−0');
    expect(html).toContain('>+4<');
    expect(html).toContain('data-testid="oar-diff-file-additions"');
    expect(html).toContain('data-testid="oar-diff-file-deletions"');
  });

  test('selects a file by prop and shows only that file diff', () => {
    const list = files(12);
    const selected = list[9];
    if (selected === undefined) throw new Error('fixture missing');
    const html = render({ files: list, selectedPath: selected.path });

    const row = tagOf(html, `data-path="${selected.path}"`);
    expect(row).toContain('aria-selected="true"');

    expect(html).toContain('unique-line-9');
    expect(html).not.toContain('unique-line-0');
  });

  test('defaults the selection to the first file', () => {
    const html = render({ files: files(3) });

    expect(html).toContain('unique-line-0');
    expect(html).not.toContain('unique-line-1');
  });
});

describe('OarInspectorDiffPanel diff mode', () => {
  test('renders unified mode with both line-number gutters by default', () => {
    const html = render({ files: files(1) });

    expect(html).toContain('data-mode="unified"');
    expect(html).toContain('data-testid="oar-diff-line"');
    expect(html).toContain('data-no="old"');
    expect(html).toContain('data-no="new"');
    expect(html).not.toContain('data-testid="oar-diff-split-row"');
  });

  test('switches to split mode from the diffMode prop', () => {
    const html = render({ files: files(1), diffMode: 'split' });

    expect(html).toContain('data-mode="split"');
    expect(html).toContain('data-testid="oar-diff-split-row"');
    expect(html).toContain('data-side="left"');
    expect(html).toContain('data-side="right"');
    expect(html).not.toContain('data-testid="oar-diff-line"');
  });

  test('marks the active mode control pressed and exposes a change handler', () => {
    const modes: OarDiffMode[] = ['unified', 'split'];
    for (const mode of modes) {
      const html = render({ files: files(1), diffMode: mode, onDiffModeChange: () => {} });
      expect(tagOf(html, `data-testid="oar-diff-mode-${mode}"`)).toContain('aria-pressed="true"');
    }
  });
});

describe('OarInspectorDiffPanel honest states', () => {
  test('shows the empty state when there are no changed files', () => {
    const html = render({ files: [], status: 'ready' });

    expect(html).toContain('data-testid="oar-diff-empty"');
    expect(html).toContain('No changed files');
    expect(count(html, 'oar-diff-file-row')).toBe(0);
  });

  test('shows the loading state without rendering file rows', () => {
    const html = render({ files: files(5), status: 'loading' });

    expect(html).toContain('data-testid="oar-diff-loading"');
    expect(html).toContain('Loading changes');
    expect(count(html, 'oar-diff-file-row')).toBe(0);
  });

  test('shows the error state with the provided plain sentence', () => {
    const html = render({
      files: files(5),
      status: 'error',
      errorMessage: 'Git diff did not return any output',
    });

    expect(html).toContain('data-testid="oar-diff-error"');
    expect(html).toContain('Could not load changes');
    expect(textOf(html, 'oar-diff-error-message')).toBe('Git diff did not return any output');
    expect(count(html, 'oar-diff-file-row')).toBe(0);
  });

  test('says a selected file has no hunks instead of rendering an empty diff', () => {
    const html = render({
      files: [{ path: 'src/empty.ts', status: 'modified', additions: 0, deletions: 0, hunks: [] }],
      status: 'ready',
    });

    expect(html).toContain('data-testid="oar-diff-no-hunks"');
    expect(html).toContain('No changes to show');
  });
});

describe('OarInspectorDiffPanel status typing', () => {
  test('keeps ready/loading/error statuses distinct in the markup', () => {
    const statuses: OarInspectorDiffStatus[] = ['ready', 'loading', 'error'];
    for (const status of statuses) {
      const html = render({ files: files(1), status });
      expect(html).toContain(`data-status="${status}"`);
    }
  });
});
