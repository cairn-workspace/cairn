import { act, createElement, Fragment, type ReactNode } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { MemoryRouter, useLocation } from 'react-router';
import { afterEach, expect, test, vi } from 'vitest';
import type { SidebarProjectActions } from '../src/board/sidebar.js';
import { installPresenceDom } from './presence-dom.js';

const harness = vi.hoisted(() => ({
  actions: undefined as SidebarProjectActions | undefined,
  live: true,
  location: { pathname: '', search: '' },
}));

vi.mock('../src/board/sidebar.js', () => ({
  BoardSidebar: ({ actions }: { actions?: SidebarProjectActions }) => {
    harness.actions = actions;
    return null;
  },
}));
vi.mock('../src/board/sidebar-peek.js', () => ({
  SidebarPeek: ({ children }: { children: ReactNode }) => children,
}));
vi.mock('../src/api/hooks.js', () => ({
  useApiMutations: () => ({
    setProjectArchived: {
      mutate: (
        _vars: { id: string; archived: boolean },
        options?: { onSuccess?: () => void },
      ) => {
        options?.onSuccess?.();
      },
    },
  }),
  useProjects: () => ({
    data: [
      { id: 'proj-1', name: 'Alpha', group: null, archivedAt: null },
      { id: 'proj-2', name: 'Beta', group: null, archivedAt: null },
    ],
  }),
  useSearchResults: () => ({}),
  useTodos: () => ({ data: [] }),
}));
vi.mock('../src/api/provider.js', () => ({
  useLiveData: () => ({
    live: harness.live,
    teamId: harness.live ? 'team-1' : undefined,
    instanceQuery: undefined,
  }),
}));
vi.mock('../src/board/use-tasks-view.js', () => ({
  useTasksView: () => ({ entries: [], questions: [] }),
}));
vi.mock('../src/board/sidebar-projects.js', () => ({
  projectStatuses: () => ({}),
  waitingProjectIds: () => new Set(),
}));
vi.mock('../src/board/tasks-sections.js', () => ({ needsYouBadge: () => 0 }));
vi.mock('../src/board/attention-title.js', () => ({
  routeTitleLabel: () => '',
  useAttentionTitle: () => {},
}));
vi.mock('../src/overlay/hotkeys.js', () => ({ useTypeToCompose: () => {} }));
vi.mock('../src/overlay/search-panel.js', () => ({
  SearchPanel: () => null,
  useSearchState: () => ({ open: false, query: '', setOpen: () => {}, setQuery: () => {} }),
}));
vi.mock('../src/board/archive-toast.js', () => ({
  toastArchived: () => {},
}));

import { AppSidebar } from '../src/board/app-sidebar.js';
import type { FixtureSet } from '../src/fixtures/records.js';
import { I18nProvider } from '../src/i18n/provider.js';

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

let root: Root | undefined;

afterEach(async () => {
  await act(async () => root?.unmount());
  root = undefined;
  harness.actions = undefined;
  harness.live = true;
  harness.location = { pathname: '', search: '' };
  vi.unstubAllGlobals();
});

function memoryStorage(): Storage {
  const map = new Map<string, string>();
  return {
    get length() {
      return map.size;
    },
    clear: () => map.clear(),
    getItem: (key: string) => map.get(key) ?? null,
    key: (index: number) => [...map.keys()][index] ?? null,
    removeItem: (key: string) => {
      map.delete(key);
    },
    setItem: (key: string, value: string) => {
      map.set(key, value);
    },
  };
}

function LocationProbe() {
  const { pathname, search } = useLocation();
  harness.location = { pathname, search };
  return null;
}

async function renderSidebar(url: string, live = true) {
  harness.live = live;
  const { host, win } = installPresenceDom({ localStorage: memoryStorage() });
  vi.stubGlobal('sessionStorage', memoryStorage());
  Object.assign(win, {
    matchMedia: (query: string) => ({
      matches: query === '(min-width: 1101px)',
      addEventListener: () => {},
      removeEventListener: () => {},
    }),
  });
  const fixture = {
    projectNames: { 'proj-1': 'Alpha' },
    todos: [],
  } as unknown as FixtureSet;
  root = createRoot(host as HTMLElement);
  await act(async () => {
    root?.render(
      createElement(I18nProvider, {
        initialLocale: 'zh',
        children: createElement(MemoryRouter, {
          initialEntries: [url],
          children: createElement(
            Fragment,
            null,
            createElement(LocationProbe),
            createElement(AppSidebar, { fixture, searchPanel: false }),
          ),
        }),
      }),
    );
  });
}

test('archiving the open project clears all project-scoped query params in live mode', async () => {
  await renderSidebar(
    '/app?project=proj-1&pane=tasks&task=todo-1&message=msg-1&artifact=qa-art&chat=1&tab=files',
    true,
  );
  expect(harness.actions).toBeDefined();
  await act(async () => {
    harness.actions?.archive('proj-1');
  });
  expect(harness.location).toEqual({ pathname: '/app', search: '' });
});

test('archiving the open project preserves only scenario and sim params', async () => {
  await renderSidebar(
    '/app?project=proj-1&pane=tasks&task=todo-1&artifact=qa-art&tab=files&scenario=demo&sim=1',
    true,
  );
  expect(harness.actions).toBeDefined();
  await act(async () => {
    harness.actions?.archive('proj-1');
  });
  expect(harness.location).toEqual({ pathname: '/app', search: '?scenario=demo&sim=1' });
});

test('archiving the open project in fixture mode also clears project-scoped query params', async () => {
  await renderSidebar(
    '/app?project=proj-1&pane=tasks&task=todo-1&message=msg-1&artifact=qa-art&chat=1&tab=files',
    false,
  );
  expect(harness.actions).toBeDefined();
  await act(async () => {
    harness.actions?.archive('proj-1');
  });
  expect(harness.location).toEqual({ pathname: '/app', search: '' });
});

test('archiving a different project keeps the current project URL intact', async () => {
  const initialSearch = '?project=proj-1&pane=tasks&task=todo-1';
  await renderSidebar(`/app${initialSearch}`, true);
  expect(harness.actions).toBeDefined();
  await act(async () => {
    harness.actions?.archive('proj-2');
  });
  expect(harness.location).toEqual({ pathname: '/app', search: initialSearch });
});
