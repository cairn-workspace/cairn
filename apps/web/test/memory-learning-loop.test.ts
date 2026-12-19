import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { createElement, type ReactNode } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { MemoryRouter } from 'react-router';
import { describe, expect, test, vi } from 'vitest';
import { type MessageRow, mapChiefStream } from '../src/api/mappers.js';
import { type LiveData, LiveDataContext } from '../src/api/provider.js';
import { CHIEF_ROW_CLASS } from '../src/coordinator/chief-row-kinds.js';
import { MemoryPanel } from '../src/coordinator/memory-panel.js';
import { MemoryReceiptRow } from '../src/coordinator/memory-receipt-row.js';
import { MessageScroller, MessageScrollerProvider } from '../src/components/ui/message-scroller.js';
import type { FixtureSet } from '../src/types/records.js';
import { I18nProvider } from '../src/i18n/provider.js';
import { SearchPanel } from '../src/overlay/search-panel.js';

vi.mock('../src/components/ui/dialog-shell.js', () => ({
  DIALOG_BODY_CLS: 'dialog-body',
  DIALOG_CLOSE_CLS: 'dialog-close',
  DIALOG_FACE: 'dialog-face',
  DIALOG_HEAD_CLS: 'dialog-head',
  DIALOG_PANEL_CLS: 'dialog-panel',
  DIALOG_BUTTON: 'dialog-btn',
  DIALOG_SUBTITLE_CLS: 'dialog-subtitle',
  DIALOG_TITLE_CLS: 'dialog-title',
  DialogFootRow: ({ children }: { children?: ReactNode }) => createElement('div', null, children),
  dialogWidth: (size: string) => `min(100% - 2rem, var(--dialog-w-${size}))`,
  DialogShell: ({ open, children }: { open?: boolean; children: ReactNode }) =>
    open ? createElement('div', { 'data-mock-dialog': '' }, children) : null,
}));

const MINIMAL_FIXTURE = { todos: [] } as unknown as FixtureSet;

const LIVE_DATA: LiveData = {
  live: true,
  teamId: 'team-1',
  userName: '我',
  user: { displayName: '我', avatarUrl: null },
  instanceQuery: undefined,
};

const NOW = 1_758_000_000_000;

function renderWithQuery(
  qc: QueryClient,
  node: ReturnType<typeof createElement>,
  route = '/app',
): string {
  return renderToStaticMarkup(
    createElement(QueryClientProvider, {
      client: qc,
      children: createElement(MemoryRouter, {
        initialEntries: [route],
        children: createElement(I18nProvider, {
          initialLocale: 'zh',
          children: createElement(MessageScrollerProvider, {
            children: createElement(MessageScroller, { children: node }),
          }),
        }),
      }),
    }),
  );
}

describe('UI-05 & UI-06 memory learning loop and search', () => {
  test('mapChiefStream turns save_memory tool calls into NoticeLine memory receipts without exposing raw tool rows', () => {
    const messages: MessageRow[] = [
      { id: 'u-mem', role: 'user', content: 'Remember to always run pnpm typecheck first', createdAt: NOW } as MessageRow,
      {
        id: 'tc-mem',
        role: 'assistant',
        content: {
          kind: 'toolcall',
          call: {
            id: 'call-mem-1',
            name: 'save_memory',
            arguments: {
              scope: 'team',
              file: 'workflow-rules.md',
              content: 'Always run pnpm typecheck before commit',
            },
            startedAt: NOW + 100,
            endedAt: NOW + 200,
            result: [
              {
                type: 'text',
                text: JSON.stringify({
                  id: 'mem-123',
                  file: 'workflow-rules.md',
                  content: 'Always run pnpm typecheck before commit',
                }),
              },
            ],
          },
        },
        createdAt: NOW + 200,
      } as MessageRow,
    ];

    const stream = mapChiefStream(messages);
    expect(JSON.stringify(stream)).not.toContain('call-mem-1');
    const receipt = stream.find((item) => (item as { kind: string }).kind === 'memory-receipt');
    expect(receipt).toBeDefined();
    expect(CHIEF_ROW_CLASS['memory-receipt' as keyof typeof CHIEF_ROW_CLASS]).toBe('status');

    const rowsSrc = readFileSync(
      resolve(import.meta.dirname, '../src/coordinator/chief-message-rows.tsx'),
      'utf8',
    );
    expect(rowsSrc).toContain("item.kind === 'memory-receipt'");
    expect(rowsSrc).toContain('<MemoryReceiptRow');

    const qc = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    const html = renderWithQuery(
      qc,
      createElement(
        LiveDataContext.Provider,
        {
          value: LIVE_DATA,
        },
        createElement(MemoryReceiptRow, {
          item: receipt as Extract<(typeof stream)[number], { kind: 'memory-receipt' }>,
        }),
      ),
    );
    expect(html).toContain('data-testid="chief-memory-receipt"');
    expect(html).toContain('data-variant="separator"');
    expect(html).toContain('已记住：');
    expect(html).toContain('查看');
    expect(html).toContain('撤销');
  });

  test('sidebar keeps memory button hover-revealed and MemoryPanel folds recurring corrections into a counted row', () => {
    const qc = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    qc.setQueryData(['memories', 'team-1'], [
      {
        id: 'mem-1',
        agentId: 'chief',
        teamId: 'team-1',
        title: 'style-guide.md',
        content: 'Use Chinese when replying to owner',
        projectId: null,
        sourceTodoId: null,
        sourceBuildId: null,
        createdAt: NOW,
        updatedAt: NOW,
      },
    ]);
    qc.setQueryData(['memory-corrections', 'team-1'], {
      corrections: [
        {
          id: 'corr-1',
          projectId: null,
          pointedFile: 'MEMORY.md',
          pointedRule: 'Run typecheck before pushing',
          inTurnIndex: true,
          buildId: 'b-1',
          stepId: 's-1',
          ownerMessageId: 'u-1',
          ownerWords: 'Always run typecheck before commit',
          createdAt: NOW,
        },
      ],
    });
    qc.setQueryData(['projects', 'team-1'], [{ id: 'proj-1', name: 'cairn' }]);

    const sidebarSrc = readFileSync(
      resolve(import.meta.dirname, '../src/board/sidebar.tsx'),
      'utf8',
    );
    const homeSrc = readFileSync(
      resolve(import.meta.dirname, '../src/board/home-c.tsx'),
      'utf8',
    );
    expect(sidebarSrc).not.toContain('sidebar-coordinator-memory');
    expect(homeSrc).toContain('drawer-tab-memory');
    expect(homeSrc).toContain('legacyPanelRedirect(searchParams)');

    const panelHtml = renderWithQuery(
      qc,
      createElement(
        LiveDataContext.Provider,
        {
          value: LIVE_DATA,
        },
        createElement(MemoryPanel, { live: true, teamId: 'team-1', project: null }),
      ),
    );
    expect(panelHtml).toContain('data-testid="memory-corrections"');
    expect(panelHtml).toContain('纠正与规则固化');
    expect(panelHtml).toContain('1 条');
  });

  test('MemoryPanel disables creating correction check tasks on archived projects', () => {
    const qc = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    qc.setQueryData(['memories', 'team-1'], []);
    qc.setQueryData(['memory-corrections', 'team-1'], {
      corrections: [
        {
          id: 'corr-arch-1',
          projectId: 'proj-arch',
          pointedFile: 'MEMORY.md',
          pointedRule: 'Run typecheck before pushing',
          inTurnIndex: true,
          buildId: 'b-1',
          stepId: 's-1',
          ownerMessageId: 'u-1',
          ownerWords: 'Always run typecheck before commit',
          createdAt: NOW,
        },
      ],
    });
    const archivedProject = {
      id: 'proj-arch',
      teamId: 'team-1',
      name: 'archived-repo',
      repoUrl: null,
      repoPath: null,
      defaultBranch: null,
      instructions: null,
      archivedAt: NOW,
      createdAt: NOW,
      updatedAt: NOW,
    };
    qc.setQueryData(['projects', 'team-1'], [archivedProject]);

    const panelHtml = renderWithQuery(
      qc,
      createElement(
        LiveDataContext.Provider,
        { value: LIVE_DATA },
        createElement(MemoryPanel, {
          live: true,
          teamId: 'team-1',
          project: archivedProject as never,
        }),
      ),
    );
    expect(panelHtml).toMatch(
      /<textarea[^>]*data-testid="project-instructions-input"[^>]*disabled=""/,
    );
    const panelSrc = readFileSync(
      resolve(import.meta.dirname, '../src/coordinator/memory-panel.tsx'),
      'utf8',
    );
    expect(panelSrc).toContain('resolveCorrectionCheckProjectId');
    expect(panelSrc).toMatch(/!connected\s*\|\|\s*projectArchived\s*\|\|/);
  });

  test('Cmd+K search indexes Memory & Rules navigation and matching saved memories', () => {
    const qc = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    qc.setQueryData(['memories', 'team-1'], [
      {
        id: 'mem-search-1',
        agentId: 'chief',
        teamId: 'team-1',
        title: 'release-checklist.md',
        content: 'Verify production SHA after merge',
        projectId: null,
        sourceTodoId: null,
        sourceBuildId: null,
        createdAt: NOW,
        updatedAt: NOW,
      },
    ]);

    const emptyQueryHtml = renderWithQuery(
      qc,
      createElement(
        LiveDataContext.Provider,
        {
          value: LIVE_DATA,
        },
        createElement(SearchPanel, {
          fixture: MINIMAL_FIXTURE,
          query: '',
          onQuery: () => {},
          open: true,
          onClose: () => {},
        }),
      ),
    );
    expect(emptyQueryHtml).toContain('记忆与规则');

    const hitHtml = renderWithQuery(
      qc,
      createElement(
        LiveDataContext.Provider,
        {
          value: LIVE_DATA,
        },
        createElement(SearchPanel, {
          fixture: MINIMAL_FIXTURE,
          query: 'release-checklist',
          onQuery: () => {},
          open: true,
          onClose: () => {},
        }),
      ),
    );
    expect(hitHtml).toContain('data-row-kind="memory"');
    expect(hitHtml).toContain('release-checklist.md');
  });

  test('mapChiefStream unwraps mcp_cairn_call_tool update_memory, create_todo, and show_diff', () => {
    const messages: MessageRow[] = [
      { id: 'u-mcp', role: 'user', content: 'Remember this preference and track it', createdAt: NOW } as MessageRow,
      {
        id: 'tc-mcp-mem-obj',
        role: 'assistant',
        content: {
          kind: 'toolcall',
          call: {
            id: 'call-mcp-mem-1',
            name: 'mcp_cairn_call_tool',
            arguments: {
              name: 'update_memory',
              arguments: {
                scope: 'team',
                file: 'MEMORY.md',
                baseVersion: 'v0',
                content: '- Always keep summaries under 3 bullets',
              },
            },
            startedAt: NOW + 100,
            result: {
              id: 'mem-update-1',
              file: 'MEMORY.md',
              content: '- Always keep summaries under 3 bullets',
            },
          },
        },
        createdAt: NOW + 200,
      } as MessageRow,
      {
        id: 'tc-mcp-mem-envelope',
        role: 'assistant',
        content: {
          kind: 'toolcall',
          call: {
            id: 'call-mcp-mem-2',
            name: 'mcp_cairn_call_tool',
            arguments: {
              name: 'update_memory',
              arguments: {
                scope: 'team',
                file: 'MEMORY.md',
                baseVersion: 'v1',
                content: '- Envelope decoded summary',
              },
            },
            startedAt: NOW + 250,
            endedAt: NOW + 300,
            result: {
              content: [
                {
                  type: 'text',
                  text: JSON.stringify({
                    id: 'mem-update-2',
                    file: 'MEMORY.md',
                    content: '- Envelope decoded summary',
                  }),
                },
              ],
            },
          },
        },
        createdAt: NOW + 300,
      } as MessageRow,
      {
        id: 'tc-mcp-todo',
        role: 'assistant',
        content: {
          kind: 'toolcall',
          call: {
            id: 'call-mcp-todo-1',
            name: 'mcp_cairn_call_tool',
            arguments: {
              name: 'create_todo',
              arguments: { projectId: 'proj-1', title: 'Track fix' },
            },
            startedAt: NOW + 400,
            endedAt: NOW + 500,
            result: [{ type: 'text', text: JSON.stringify({ id: 'todo-1', seqNum: 42, title: 'Track fix' }) }],
          },
        },
        createdAt: NOW + 500,
      } as MessageRow,
      {
        id: 'tc-mcp-diff',
        role: 'assistant',
        content: {
          kind: 'toolcall',
          call: {
            id: 'call-mcp-diff-1',
            name: 'mcp_cairn_call_tool',
            arguments: { name: 'show_diff', arguments: {} },
            startedAt: NOW + 600,
            endedAt: NOW + 700,
            result: {
              content: [
                {
                  type: 'text',
                  text: JSON.stringify({
                    block: 'diff',
                    glance: {
                      path: 'src/index.ts',
                      lines: [{ kind: 'add', new: 1, text: 'export {};' }],
                    },
                    fallbackMarkdown: 'src/index.ts\n```diff\n+export {};\n```',
                  }),
                },
              ],
            },
          },
        },
        createdAt: NOW + 700,
      } as MessageRow,
      { id: 'a-mcp', role: 'assistant', content: 'Done.', createdAt: NOW + 800 } as MessageRow,
    ];

    const stream = mapChiefStream(messages);
    const receipts = stream.filter(
      (item): item is Extract<(typeof stream)[number], { kind: 'memory-receipt' }> =>
        item.kind === 'memory-receipt',
    );
    expect(receipts).toHaveLength(2);
    expect(receipts[0]).toMatchObject({
      kind: 'memory-receipt',
      memoryId: 'mem-update-1',
      file: 'MEMORY.md',
      action: 'update',
    });
    expect(receipts[1]).toMatchObject({
      kind: 'memory-receipt',
      memoryId: 'mem-update-2',
      file: 'MEMORY.md',
      action: 'update',
    });
    expect(stream.some((item) => item.kind === 'task-card' && item.todoId === 'todo-1')).toBe(true);
    expect(
      stream.some((item) => item.kind === 'chat-block' && item.tool === 'diff' && item.state === 'ready'),
    ).toBe(true);
  });

  test('MemoryReceiptRow enables undo for full-content update_memory from memory history and disables after superseded', () => {
    const item = {
      kind: 'memory-receipt' as const,
      id: 'tc-mem-update',
      memoryId: 'mem-update-1',
      file: 'MEMORY.md',
      summary: 'Always keep summaries under 3 bullets',
      action: 'update' as const,
    };

    const qcActive = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    qcActive.setQueryData(['memories', 'team-1'], [
      {
        id: 'mem-update-1',
        agentId: 'chief',
        teamId: 'team-1',
        title: 'MEMORY.md',
        content: '- Always keep summaries under 3 bullets',
        projectId: null,
        sourceTodoId: null,
        sourceBuildId: null,
        createdAt: NOW,
        updatedAt: NOW,
        history: [{ title: 'MEMORY.md', content: '', updatedAt: NOW - 1000 }],
      },
    ]);
    const activeHtml = renderWithQuery(
      qcActive,
      createElement(
        LiveDataContext.Provider,
        {
          value: LIVE_DATA,
        },
        createElement(MemoryReceiptRow, { item }),
      ),
    );
    expect(activeHtml).toContain('data-testid="memory-receipt-undo"');

    const qcSuperseded = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    qcSuperseded.setQueryData(['memories', 'team-1'], [
      {
        id: 'mem-update-next',
        agentId: 'chief',
        teamId: 'team-1',
        title: 'MEMORY.md',
        content: '',
        projectId: null,
        sourceTodoId: null,
        sourceBuildId: null,
        createdAt: NOW + 1000,
        updatedAt: NOW + 1000,
        history: [{ title: 'MEMORY.md', content: '- Always keep summaries under 3 bullets', updatedAt: NOW }],
      },
    ]);
    const supersededHtml = renderWithQuery(
      qcSuperseded,
      createElement(
        LiveDataContext.Provider,
        {
          value: LIVE_DATA,
        },
        createElement(MemoryReceiptRow, { item }),
      ),
    );
    expect(supersededHtml).not.toContain('data-testid="memory-receipt-undo"');
  });
});
