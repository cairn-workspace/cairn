import { act, createElement, type ReactNode } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { MemoryRouter } from 'react-router';
import { afterEach, expect, test, vi } from 'vitest';
import { installPresenceDom } from './presence-dom.js';

const seen = vi.hoisted(() => ({ docked: [] as boolean[], peeks: 0 }));

vi.mock('../src/board/sidebar.js', () => ({
  BoardSidebar: ({ collapsed }: { collapsed?: boolean }) => {
    seen.docked.push(collapsed !== true);
    return null;
  },
}));
vi.mock('../src/board/sidebar-peek.js', () => ({
  SidebarPeek: ({ children }: { children: ReactNode }) => {
    seen.peeks += 1;
    return children;
  },
}));
vi.mock('../src/api/hooks.js', () => ({
  useApiMutations: () => ({}),
  useProjects: () => ({ data: [] }),
  useSearchResults: () => ({}),
  useTodos: () => ({ data: [] }),
}));
vi.mock('../src/api/provider.js', () => ({
  useLiveData: () => ({ live: false, teamId: undefined, instanceQuery: undefined }),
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

import { AppSidebar } from '../src/board/app-sidebar.js';
import type { FixtureSet } from '../src/fixtures/records.js';
import { I18nProvider } from '../src/i18n/provider.js';

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

let root: Root | undefined;
afterEach(async () => {
  await act(async () => root?.unmount());
  root = undefined;
  seen.docked = [];
  seen.peeks = 0;
  vi.unstubAllGlobals();
});

function memoryStorage(initial: Record<string, string> = {}): Storage {
  const map = new Map(Object.entries(initial));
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

async function renderWide(url: string, stored: Record<string, string> = {}) {
  const { host, win } = installPresenceDom({ localStorage: memoryStorage(stored) });
  vi.stubGlobal('sessionStorage', memoryStorage());
  Object.assign(win, {
    matchMedia: (query: string) => ({
      matches: query === '(min-width: 1101px)',
      addEventListener: () => {},
      removeEventListener: () => {},
    }),
  });
  const fixture = { todos: [] } as unknown as FixtureSet;
  root = createRoot(host as HTMLElement);
  await act(async () => {
    root?.render(
      createElement(I18nProvider, {
        initialLocale: 'zh',
        children: createElement(MemoryRouter, {
          initialEntries: [url],
          children: createElement(AppSidebar, { fixture, searchPanel: false }),
        }),
      }),
    );
  });
}

test('a wide page opened with a side panel keeps the sidebar docked', async () => {
  await renderWide('/app?pane=tasks');
  expect(seen.peeks).toBe(0);
  expect(seen.docked.at(-1)).toBe(true);
});

test('a wide page opened with a task thread keeps the sidebar docked', async () => {
  await renderWide('/app?thread=todo-1');
  expect(seen.peeks).toBe(0);
  expect(seen.docked.at(-1)).toBe(true);
});

test('a sidebar the owner collapsed stays collapsed beside a side panel', async () => {
  await renderWide('/app?pane=tasks', { 'cairn.sidebar-collapsed': '1' });
  expect(seen.peeks).toBeGreaterThan(0);
  expect(seen.docked.at(-1)).toBe(false);
});
