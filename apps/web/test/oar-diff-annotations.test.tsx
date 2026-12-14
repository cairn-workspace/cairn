import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, test, vi } from 'vitest';
import { I18nProvider } from '../src/i18n/provider.js';
import {
  formatDiffAnnotationsPrompt,
  formatFixWithAiPrompt,
  type OarDiffLineAnnotation,
} from '../src/oar/diff-annotations.js';
import OarInspectorDiffPanel from '../src/oar/inspector-diff-panel.js';

describe('Area 2: Diff Line-Level Annotations -> Send to agent + Fix with AI', () => {
  test('renders + annotate button beside diff lines, pinned annotation cards, and Send to agent count', () => {
    const annotations: OarDiffLineAnnotation[] = [
      {
        id: 'ann-1',
        path: 'src/a.ts',
        side: 'new',
        line: 12,
        lineText: 'const x = 1;',
        comment: 'Rename x to count',
        resolved: false,
        createdAt: 1000,
      },
      {
        id: 'ann-2',
        path: 'src/b.ts',
        side: 'new',
        line: 20,
        lineText: 'return null;',
        comment: 'Throw explicit error instead',
        resolved: false,
        createdAt: 2000,
      },
      {
        id: 'ann-3',
        path: 'src/a.ts',
        side: 'new',
        line: 14,
        lineText: 'return x;',
        comment: 'Already resolved',
        resolved: true,
        createdAt: 3000,
      },
    ];

    const html = renderToStaticMarkup(
      createElement(I18nProvider, {
        initialLocale: 'en',
        children: createElement(OarInspectorDiffPanel, {
          files: [
            {
              path: 'src/a.ts',
              status: 'modified',
              additions: 1,
              deletions: 0,
              hunks: [
                {
                  header: '@@ -1,1 +1,2 @@',
                  lines: [{ kind: 'add', newNumber: 12, text: 'const x = 1;' }],
                },
              ],
            },
          ],
          annotations,
          onSendToAgent: vi.fn(),
        }),
      }),
    );

    expect(html).toContain('data-testid="oar-diff-add-annotation"');
    expect(html).toContain('data-testid="oar-diff-annotation-card"');
    expect(html).toContain('Rename x to count');
    expect(html).not.toContain('Already resolved');
    expect(html).toContain('data-testid="oar-diff-send-to-agent"');
    expect(html).toContain('Send to agent (2)');
  });

  test('renders Fix with AI banner on failed pre-commit hook or PR CI check', () => {
    const html = renderToStaticMarkup(
      createElement(I18nProvider, {
        initialLocale: 'en',
        children: createElement(OarInspectorDiffPanel, {
          files: [],
          failureBanner: {
            kind: 'pre-commit',
            title: 'biome check',
            logs: 'Found 1 lint error in src/a.ts',
            stagedDiff: '+const x = 1;',
          },
          onFixWithAi: vi.fn(),
        }),
      }),
    );

    expect(html).toContain('data-testid="oar-diff-failure-banner"');
    expect(html).toContain('Pre-commit hook failed: biome check');
    expect(html).toContain('data-testid="oar-diff-fix-with-ai"');
    expect(html).toContain('Fix with AI');
  });

  test('formats multi-file anchored rework prompt and Fix with AI prompt without bypassing hooks', () => {
    expect(formatDiffAnnotationsPrompt([])).toBe('');

    const prompt = formatDiffAnnotationsPrompt([
      {
        id: '1',
        path: 'src/a.ts',
        side: 'new',
        line: 12,
        lineText: 'const x = 1;',
        comment: 'Rename x to count',
        createdAt: 1,
      },
      {
        id: '2',
        path: 'src/b.ts',
        side: 'old',
        line: 8,
        lineText: 'oldCall();',
        comment: 'Ensure fallback is preserved',
        createdAt: 2,
      },
      {
        id: '3',
        path: 'src/a.ts',
        side: 'new',
        line: 5,
        lineText: 'resolved()',
        comment: 'Done',
        resolved: true,
        createdAt: 3,
      },
    ]);

    expect(prompt).toContain('### src/a.ts');
    expect(prompt).toContain('src/a.ts:12 (new)');
    expect(prompt).toContain('Rename x to count');
    expect(prompt).toContain('### src/b.ts');
    expect(prompt).toContain('src/b.ts:8 (old)');
    expect(prompt).not.toContain('Done');

    const hookPrompt = formatFixWithAiPrompt({
      kind: 'pre-commit',
      title: 'biome check',
      logs: 'Lint failed on line 4',
      stagedDiff: '+const x = 1;',
    });
    expect(hookPrompt).toContain('never use --no-verify');
    expect(hookPrompt).toContain('Lint failed on line 4');
    expect(hookPrompt).toContain('+const x = 1;');

    const ciPrompt = formatFixWithAiPrompt({
      kind: 'pr-ci',
      title: 'typecheck',
      logs: 'TS2322: Type string is not assignable to number',
    });
    expect(ciPrompt).toContain('PR CI check failed (typecheck)');
    expect(ciPrompt).toContain('TS2322');
  });
});
