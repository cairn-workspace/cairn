import { renderToStaticMarkup } from 'react-dom/server';
import { MemoryRouter } from 'react-router';
import { describe, expect, test } from 'vitest';
import { TaskChangesPanel, TaskChangesToggle } from '../src/board/task-changes-panel.js';
import type { TaskShipView } from '../src/board/task-ship.js';
import { StatusChip } from '../src/components/ui/status-chip.js';
import { TooltipProvider } from '../src/components/ui/tooltip.js';
import { I18nProvider } from '../src/i18n/provider.js';
import { RunTraceLink } from '../src/runs/run-trace-link.js';

const READY_VIEW: TaskShipView = {
  state: 'ready',
  receipt: {
    branch: 'cairn/task-s186',
    headSha: '1234567890abcdef',
    ahead: 1,
    files: ['apps/web/src/board/column-count.ts', 'apps/web/src/board/drag-end.ts'],
    pushed: true,
    reason: null,
  },
  target: 'main',
  custom: false,
};

function renderWithProviders(node: React.ReactNode): string {
  return renderToStaticMarkup(
    <MemoryRouter>
      <I18nProvider>
        <TooltipProvider>{node}</TooltipProvider>
      </I18nProvider>
    </MemoryRouter>,
  );
}

describe('s186 changes panel & header craft', () => {
  test('TaskChangesToggle renders 改动 toggle with file count and no nested badge box (C25, V4)', () => {
    const html = renderWithProviders(
      <TaskChangesToggle view={READY_VIEW} open={false} onToggle={() => {}} />,
    );
    expect(html).toMatch(/改动|Changes/);
    expect(html).toContain('>2<');
    expect(html).not.toContain('bg-secondary');
  });

  test('TaskChangesPanel enforces Option B (no 合并 button, no branch strip, no 合并到 wording) and allows long diff scroll', () => {
    const html = renderWithProviders(
      <TaskChangesPanel
        sessionId="sess-1"
        view={READY_VIEW}
        diffFixture={{
          files: [
            {
              path: 'apps/web/src/board/column-count.ts',
              additions: 1,
              deletions: 0,
              hunks: [
                {
                  header: '@@ -1,1 +1,2 @@',
                  lines: [
                    {
                      kind: 'add',
                      oldLine: null,
                      newLine: 1,
                      text: 'const veryLongLineForHorizontalScrollVerification = "a_very_long_string_that_must_not_be_clipped_at_the_right_edge_of_the_changes_panel";',
                    },
                  ],
                },
              ],
            },
          ],
        }}
        onClose={() => {}}
      />,
    );
    expect(html).toMatch(/2 个改动文件|2 changed files/);
    expect(html).not.toContain('合并到');
    expect(html).not.toContain('task-changes-ship-button');
    expect(html).not.toContain('task-ship-button');
    expect(html).not.toContain('task-changes-meta');
    expect(html).toContain('overflow-x-auto');
  });

  test('StatusChip inline variant and RunTraceLink toolbar appearance remove pill and underline clutter', () => {
    const html = renderWithProviders(
      <div>
        <StatusChip tone="done" variant="inline">
          已完成
        </StatusChip>
        <RunTraceLink runId="sess-1" appearance="toolbar" />
      </div>,
    );
    expect(html).toContain('已完成');
    expect(html).toMatch(/详情|Details/);
    expect(html).not.toContain('underline');
    expect(html).not.toContain('rounded-full bg-secondary');
  });
  test('a failed merge shows why it failed on one quiet line, full text on hover', () => {
    const view: TaskShipView = {
      state: 'failed',
      target: 'cairn/task-s186',
      reason: '自定义合并指令执行后远端目标分支未更新。',
      detail:
        '合并指令退出码 1：\ncomment-source-gate (exit 1)\n[preflight] fast gate failed; nothing was pushed.',
    };
    const html = renderWithProviders(
      <TaskChangesPanel sessionId="sess-1" view={view} onClose={() => {}} />,
    );
    expect(html).toContain('data-testid="task-changes-detail"');
    expect(html).toContain('合并指令退出码 1 · [preflight] fast gate failed; nothing was pushed.');
    expect(html).toContain('title="合并指令退出码 1：');
  });
});
