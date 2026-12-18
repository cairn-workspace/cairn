import { readFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { cloneElement, createElement, type ReactElement, type ReactNode } from 'react';
import { flushSync } from 'react-dom';
import { createRoot } from 'react-dom/client';
import { renderToStaticMarkup } from 'react-dom/server';
import { MemoryRouter } from 'react-router';
import { afterEach, describe, expect, test, vi } from 'vitest';
import { DrawerHead } from '../src/board/drawer-head.js';
import { MadeSearch } from '../src/board/made-search.js';
import { TaskChangesPanel } from '../src/board/task-changes-panel.js';
import type { TaskShipView } from '../src/board/task-ship.js';
import { TaskRelationLine } from '../src/components/thread/task-relation-line.js';
import { TooltipProvider } from '../src/components/ui/tooltip.js';
import { EN } from '../src/i18n/en.js';
import { I18nProvider } from '../src/i18n/provider.js';
import { type TFunc, translate } from '../src/i18n/translate.js';
import { shipOarSession } from '../src/oar/api.js';
import { CoordinatorStreamPageView } from '../src/oar/coordinator-stream-page.js';
import { HelperSubRows } from '../src/oar/helper-sub-rows.js';
import { OarInspectorContainer } from '../src/oar/inspector-container.js';
import OarInspectorDiffPanel from '../src/oar/inspector-diff-panel.js';
import { OarSessionsPageView } from '../src/oar/sessions-list-panel.js';
import { scheduleCountdown } from '../src/pages/schedule-summary.js';
import { WebhookUrlRevealDialog } from '../src/schedules/schedule-dialog.js';
import { descendants, installDom, TestEvent } from './mini-dom.js';

vi.mock('../src/components/ui/alert-dialog-shell.js', () => ({
  AlertDialogShell: ({
    open,
    children,
    footer,
  }: {
    open: boolean;
    children: ReactNode;
    footer?: ReactNode;
  }) => (open ? createElement('div', { role: 'alertdialog' }, children, footer) : null),
  AlertDialogActions: () => null,
}));

vi.mock('../src/components/icon-tooltip.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../src/components/icon-tooltip.js')>()),
  IconTooltip: ({
    label,
    trigger,
    children,
  }: {
    label: string;
    trigger: ReactElement<Record<string, unknown>>;
    children: ReactNode;
  }) => cloneElement(trigger, { 'aria-label': label }, children),
}));

const HERE = dirname(fileURLToPath(import.meta.url));
const WEB_SRC = resolve(HERE, '../src');

function render(node: ReactNode): string {
  return renderToStaticMarkup(
    <MemoryRouter>
      <I18nProvider>
        <TooltipProvider>{node}</TooltipProvider>
      </I18nProvider>
    </MemoryRouter>,
  );
}

afterEach(async () => {
  await new Promise<void>((resolve) => setImmediate(() => setImmediate(resolve)));
  vi.unstubAllGlobals();
});

describe('batch 4 drawer, task, viewer, and schedule regression suite', () => {
  test('P0-05: inspector and diff panels declare container queries instead of viewport breakpoints', () => {
    const inspectorHtml = render(
      <OarInspectorContainer
        slots={{
          diff: (
            <OarInspectorDiffPanel
              diffMode="split"
              files={[
                {
                  path: 'apps/web/src/a.ts',
                  status: 'modified',
                  additions: 1,
                  deletions: 1,
                  hunks: [
                    {
                      header: '@@ -1 +1 @@',
                      lines: [
                        { kind: 'remove', oldNumber: 1, newNumber: null, text: 'old' },
                        { kind: 'add', oldNumber: null, newNumber: 1, text: 'new' },
                      ],
                    },
                  ],
                },
              ]}
            />
          ),
        }}
      />,
    );
    expect(inspectorHtml).toContain('@container/oar-inspector');
    expect(inspectorHtml).toContain('@container/oar-diff');
    expect(inspectorHtml).toContain('@[40rem]/oar-diff:flex-row');
    expect(inspectorHtml).toContain('@[36rem]/oar-diff:grid-cols-2');
    expect(inspectorHtml).not.toMatch(/\bsm:flex-row\b/);
    expect(inspectorHtml).not.toMatch(/\bsm:grid-cols-2\b/);

    const memorySrc = readFileSync(resolve(WEB_SRC, 'chief/memory-panel.tsx'), 'utf8');
    expect(memorySrc).toContain('@container/memory');
    expect(memorySrc).toContain('@[36rem]/memory:grid-cols-[minmax(0,1fr)_minmax(0,1fr)_auto]');
    expect(memorySrc).not.toContain('max-sm:hidden');
  });

  test('P0-06: TaskChangesPanel renders container-queried aside, branch metadata strip, and ship button', async () => {
    const view: TaskShipView = {
      state: 'ready',
      receipt: {
        branch: 'cairn/task-batch4-long-feature-branch-name',
        headSha: 'abcdef1234567890',
        ahead: 3,
        files: ['apps/web/src/board/task-changes-panel.tsx'],
        pushed: true,
        reason: null,
      },
      target: 'main',
      custom: false,
    };
    const html = render(
      <TaskChangesPanel sessionId="sess-b4" view={view} diffFixture={null} onClose={() => {}} />,
    );
    expect(html).toContain('@[44rem]/task-view:static');
    expect(html).not.toMatch(/\bmd:static\b/);
    expect(html).toContain('data-testid="task-changes-meta"');
    expect(html).toContain('abcdef1');
    expect(html).toContain('main');
    expect(html).toContain('data-testid="task-ship-button"');

    const headHtml = render(
      <DrawerHead
        toolbarSlot={null}
        subRow={<h2 data-testid="task-stream-title">完整任务标题防压碎验证</h2>}
        onClose={() => {}}
      >
        <span />
      </DrawerHead>,
    );
    expect(headHtml).toContain('h-8.5');
    expect(headHtml).toContain('data-testid="task-stream-title"');

    let calledUrl = '';
    const shipped = await shipOarSession('sess-b4', async (input) => {
      calledUrl = String(input);
      return new Response(JSON.stringify({ shipId: 'ship_b4' }), {
        status: 202,
        headers: { 'content-type': 'application/json' },
      });
    });
    expect(calledUrl).toBe('/api/oar/sessions/sess-b4/ship');
    expect(shipped).toEqual({ shipId: 'ship_b4' });
  });

  test('P0-07: lightbox & docx CSS isolate ink, and /oar/* pages wrap content in .sheet with inset clearance', () => {
    const appCss = readFileSync(resolve(WEB_SRC, 'styles/app.css'), 'utf8');
    const shadcnCss = readFileSync(resolve(WEB_SRC, 'styles/shadcn.css'), 'utf8');
    expect(shadcnCss).toContain('--page-preview-ink: #1f2328;');
    expect(appCss).toContain('[data-slot="lightbox"]');
    expect(appCss).toContain('--secondary-foreground: var(--lightbox-ink);');
    expect(appCss).toContain('.artifact-docx {\n  color-scheme: light;');
    expect(appCss).toContain('color: var(--page-preview-ink);');

    const sessionsHtml = render(
      <OarSessionsPageView state={{ status: 'ready', sessions: [], error: null }} />,
    );
    expect(sessionsHtml).toContain(
      'class="sheet relative flex min-h-0 flex-1 flex-col overflow-hidden"',
    );
    expect(sessionsHtml).toContain('var(--titlebar-inset-left)');
    expect(sessionsHtml).toContain('overflow-y-auto');

    const coordHtml = render(
      <CoordinatorStreamPageView
        state={{
          status: 'ready',
          items: [],
          hasOlder: false,
          loadingOlder: false,
          olderLoaded: false,
          loadOlderError: null,
          error: null,
        }}
      />,
    );
    expect(coordHtml).toContain(
      'class="sheet relative flex min-h-0 flex-1 flex-col overflow-hidden"',
    );
    expect(coordHtml).toContain('var(--titlebar-inset-left)');
  });

  test('P1-07: TaskRelationLine and HelperSubRows align on pl-10.5 and MadeSearch renders clear button when non-empty', () => {
    const relHtml = render(
      <TaskRelationLine
        links={[{ kind: 'source', todoId: 't1', label: { key: '基于' } }]}
        onOpenThread={() => {}}
      />,
    );
    expect(relHtml).toContain('pl-10.5');
    expect(relHtml).toContain('left-4.5');

    const now = 1_700_000_000_000;
    const helperHtml = render(
      <HelperSubRows
        now={now}
        helpers={[
          {
            id: 'h1',
            teamId: 'team-1',
            kind: 'worker',
            status: 'active',
            runtime: 'codex',
            runtimeSessionId: null,
            machineId: null,
            parentSessionId: 'p1',
            workspaceMode: 'shared',
            runEpoch: 1,
            nextGlobalSeq: 1,
            epochCursors: {},
            checkpointEveryRecords: 20,
            disposeAfterIdleMs: null,
            createdAt: now - 120_000,
            updatedAt: now - 60_000,
            closedAt: null,
          },
        ]}
      />,
    );
    expect(helperHtml).toContain('pl-10.5');

    const searchWithValue = render(
      <MadeSearch value="报告" onChange={() => {}} onClose={() => {}} />,
    );
    expect(searchWithValue).toContain('data-testid="made-search-clear"');

    const searchEmpty = render(<MadeSearch value="" onChange={() => {}} onClose={() => {}} />);
    expect(searchEmpty).not.toContain('data-testid="made-search-clear"');
  });

  test('P2-02: scheduleCountdown formats <24h upcoming runs and omits past or >=24h runs', () => {
    const t: TFunc = (source, vars) => translate('zh', EN, source, vars);
    const tEn: TFunc = (source, vars) => translate('en', EN, source, vars);
    const now = 1_700_000_000_000;
    expect(scheduleCountdown(null, now, t)).toBeNull();
    expect(scheduleCountdown(now - 60_000, now, t)).toBeNull();
    expect(scheduleCountdown(now + 24 * 60 * 60_000, now, t)).toBeNull();
    expect(scheduleCountdown(now + 20_000, now, t)).toBe('1m 后');
    expect(scheduleCountdown(now + 45 * 60_000, now, t)).toBe('45m 后');
    expect(scheduleCountdown(now + 2 * 60 * 60_000, now, t)).toBe('2h 后');
    expect(scheduleCountdown(now + (2 * 60 + 15) * 60_000, now, t)).toBe('2h 15m 后');
    expect(scheduleCountdown(now + 45 * 60_000, now, tEn)).toBe('in 45m');
    expect(scheduleCountdown(now + (2 * 60 + 15) * 60_000, now, tEn)).toBe('in 2h 15m');
  });

  test('P2-02: WebhookUrlRevealDialog requires second confirmation before closing uncopied URL and resets on new URL', () => {
    const { host } = installDom();
    const root = createRoot(host as unknown as Element);
    let doneCount = 0;
    const renderDialog = (webhookUrl: string | null) => {
      flushSync(() => {
        root.render(
          <I18nProvider initialLocale="zh">
            <WebhookUrlRevealDialog
              webhookUrl={webhookUrl}
              onDone={() => {
                doneCount += 1;
              }}
            />
          </I18nProvider>,
        );
      });
    };
    const byTestId = (id: string) =>
      descendants(host).find((el) => el.getAttribute('data-testid') === id);
    try {
      renderDialog('https://cairn.example.test/api/webhook/schedule/wh-1');
      const savedBtn = byTestId('schedule-webhook-saved');
      expect(savedBtn?.textContent).toBe('我已保存');
      expect(byTestId('form-actions-hint')).toBeUndefined();

      flushSync(() => {
        savedBtn?.dispatchEvent(new TestEvent('click'));
      });
      expect(doneCount).toBe(0);
      expect(byTestId('form-actions-hint')?.textContent).toBe('尚未复制地址，再次点击仍将关闭');
      expect(byTestId('schedule-webhook-saved')?.textContent).toBe('仍要关闭');

      flushSync(() => {
        byTestId('schedule-webhook-saved')?.dispatchEvent(new TestEvent('click'));
      });
      expect(doneCount).toBe(1);

      renderDialog('https://cairn.example.test/api/webhook/schedule/wh-2');
      expect(byTestId('form-actions-hint')).toBeUndefined();
      expect(byTestId('schedule-webhook-saved')?.textContent).toBe('我已保存');

      flushSync(() => {
        byTestId('schedule-webhook-url')?.dispatchEvent(new TestEvent('copy'));
      });
      flushSync(() => {
        byTestId('schedule-webhook-saved')?.dispatchEvent(new TestEvent('click'));
      });
      expect(doneCount).toBe(2);
    } finally {
      flushSync(() => root.unmount());
    }
  });
});
