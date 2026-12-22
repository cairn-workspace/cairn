import type { MemoryRecord } from '@cairn/shared';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { createElement as h, type ReactNode } from 'react';
import { flushSync } from 'react-dom';
import type { Root } from 'react-dom/client';
import { MemoryRouter } from 'react-router';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { LiveDataContext } from '../src/api/provider.js';
import { I18nProvider } from '../src/i18n/provider.js';
import type { TodoRecord } from '../src/types/records.js';
import { createHostRoot, descendants, type ElementNode, installDom, TestEvent } from './mini-dom.js';

const sampleMemories: MemoryRecord[] = [
  {
    id: 'mem-1',
    agentId: 'agent-1',
    teamId: 'team-1',
    projectId: null,
    sourceTodoId: null,
    sourceBuildId: null,
    layer: 'core',
    title: 'MEMORY.md',
    content: 'Team memory body',
    source: 'agent',
    createdAt: 1_700_000_000_000,
    updatedAt: 1_700_000_000_000,
  },
];

vi.mock('../src/coordinator/memory-edit-composer.js', () => ({
  MemoryEditComposer: () => null,
  memoryEditTouchedFiles: () => new Set<string>(),
}));

vi.mock('../src/board/project-instructions-field.js', () => ({
  ProjectInstructionsField: () => null,
}));

vi.mock('../src/api/hooks.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../src/api/hooks.js')>();
  const emptyOk = () => ({ data: [], isSuccess: true, isPending: false, isError: false, error: null });
  const idleMut = () => ({ isPending: false, isError: false, mutate: vi.fn(), reset: vi.fn() });
  return {
    ...actual,
    useMemories: () => ({ data: sampleMemories, isSuccess: true, isPending: false, isError: false, error: null }),
    useMemoryCorrections: emptyOk,
    useProjects: emptyOk,
    useChiefMemoryUsage: () => ({ data: undefined, isPending: false, isError: false, error: null }),
    useCurrentMemoryEdit: () => ({ data: undefined, isPending: false, isError: false, error: null }),
    useProjectRepoInstructions: emptyOk,
    useSchedules: emptyOk,
    useApiMutations: () => new Proxy({}, { get: () => idleMut() }),
  };
});

vi.mock('../src/components/ui/dialog-shell.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../src/components/ui/dialog-shell.js')>();
  return {
    ...actual,
    DialogShell: ({ open = true, title }: { open?: boolean; title: string }) =>
      open ? h('div', { role: 'dialog', 'aria-label': title }, title) : null,
  };
});

vi.mock('../src/components/ui/alert-dialog-shell.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../src/components/ui/alert-dialog-shell.js')>();
  return {
    ...actual,
    AlertDialogShell: ({ open = true, title }: { open?: boolean; title: string }) =>
      open ? h('div', { role: 'alertdialog', 'aria-label': title }, title) : null,
  };
});

vi.mock('../src/components/ui/dropdown-menu.js', () => ({
  DropdownMenu: ({ children }: { children: ReactNode }) => h('div', null, children),
  DropdownMenuTrigger: ({ render }: { render?: ReactNode }) => render ?? null,
  DropdownMenuContent: ({ children }: { children: ReactNode }) => h('div', null, children),
  DropdownMenuItem: ({ children, onClick, ...rest }: { children?: ReactNode; onClick?: () => void }) =>
    h('button', { type: 'button', onClick, ...rest }, children),
  DropdownMenuSeparator: () => null,
}));

vi.mock('../src/components/menu-keys.js', () => ({
  KeyedMenuContent: ({ children }: { children: ReactNode }) => h('div', null, children),
  KeyedMenuItem: ({ children, onClick, ...rest }: { children?: ReactNode; onClick?: () => void }) =>
    h('button', { type: 'button', onClick, ...rest }, children),
}));

import { TaskRowMenu } from '../src/board/task-row-menu.js';
import { TasksScheduleList } from '../src/board/tasks-schedule-list.js';
import { MemoryPanel } from '../src/coordinator/memory-panel.js';

let root: Root | null = null;
afterEach(async () => {
  if (root !== null) {
    flushSync(() => root?.unmount());
    root = null;
  }
  await new Promise<void>((resolve) => setImmediate(() => setImmediate(resolve)));
  vi.unstubAllGlobals();
});

function createHarness() {
  const { host } = installDom();
  const qc = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  const liveValue = {
    live: true,
    teamId: 'team-1',
    userName: 'Test',
    user: null,
    instanceQuery: {} as never,
    setLive: () => {},
    retrying: false,
    retry: () => {},
  };
  root = createHostRoot(host);
  const render = (element: ReactNode) => {
    flushSync(() => {
      root?.render(
        <QueryClientProvider client={qc}>
          <I18nProvider>
            <LiveDataContext.Provider value={liveValue as never}>
              <MemoryRouter>{element}</MemoryRouter>
            </LiveDataContext.Provider>
          </I18nProvider>
        </QueryClientProvider>,
      );
    });
  };
  return { host, render };
}

function findDialogs(host: ElementNode): ElementNode[] {
  return descendants(host).filter((node) => {
    const role = node.getAttribute('role');
    return role === 'dialog' || role === 'alertdialog';
  });
}

describe('right-drawer keep-alive active gating for Portal dialogs (#5802)', () => {
  it('hides MemoryPanel DialogShell when active becomes false and resets on project switch', () => {
    const { host, render } = createHarness();
    const renderPanel = (
      active: boolean,
      project: { id: string; name: string; instructions?: string | undefined } | null = null,
    ) => render(<MemoryPanel live teamId="team-1" project={project} active={active} />);

    renderPanel(true, null);
    const row = descendants(host).find((node) => node.getAttribute('data-slot') === 'memory-row');
    if (row === undefined) throw new Error('memory-row not found');
    flushSync(() => {
      row.dispatchEvent(new TestEvent('click'));
    });
    expect(findDialogs(host).length).toBe(1);

    renderPanel(false, null);
    expect(findDialogs(host).length).toBe(0);

    renderPanel(true, null);
    expect(findDialogs(host).length).toBe(1);

    renderPanel(true, { id: 'proj-a', name: 'Project A' });
    expect(findDialogs(host).length).toBe(0);
  });

  it('hides TasksScheduleList ScheduleDialog when active becomes false', () => {
    const { host, render } = createHarness();
    const renderList = (active: boolean) =>
      render(<TasksScheduleList projectId={null} now={1_700_000_000_000} candidates={[]} candidatesQuery={undefined} active={active} />);

    renderList(true);
    const btn = descendants(host).find(
      (node) => node.tagName === 'BUTTON' && /新建定时|添加定时/.test(node.textContent ?? ''),
    );
    if (btn === undefined) throw new Error('create schedule button not found');
    flushSync(() => {
      btn.dispatchEvent(new TestEvent('click'));
    });
    expect(findDialogs(host).length).toBe(1);

    renderList(false);
    expect(findDialogs(host).length).toBe(0);
  });

  it('hides TaskRowMenu DeleteConfirm when active becomes false', () => {
    const { host, render } = createHarness();
    const todo: TodoRecord = {
      id: 'todo-1',
      teamId: 'team-1',
      projectId: 'proj-1',
      title: 'Fix drawer dialog leak',
      spec: '',
      phase: 'todo',
      phaseAt: 1_700_000_000_000,
      archivedAt: null,
      seqNum: 1,
      orderIndex: 0,
      assignment: null,
      agent: null,
      latestBuildId: null,
      lastRunAt: null,
      hasChanges: false,
      hasPlan: false,
      buildHistory: [],
      sourceTodo: null,
      v: 1,
      sourceKind: null,
      sourceRef: null,
      output: 'code',
      owner: null,
    };
    const renderMenu = (active: boolean) =>
      render(
        <TaskRowMenu
          todo={todo}
          deadEndBlockers={[]}
          onOpen={() => {}}
          onMarkDone={() => {}}
          active={active}
        />,
      );

    renderMenu(true);
    const delBtn = descendants(host).find((node) => node.getAttribute('data-action') === 'delete');
    if (delBtn === undefined) throw new Error('delete menu item not found');
    flushSync(() => {
      delBtn.dispatchEvent(new TestEvent('click'));
    });
    expect(findDialogs(host).length).toBe(1);

    renderMenu(false);
    expect(findDialogs(host).length).toBe(0);
  });
});
