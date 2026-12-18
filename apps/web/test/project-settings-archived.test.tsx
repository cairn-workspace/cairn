import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { createElement as h, type ReactNode } from 'react';
import { flushSync } from 'react-dom';
import { createRoot, type Root } from 'react-dom/client';
import { MemoryRouter, Route, Routes } from 'react-router';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { descendants, installDom } from './mini-dom.js';

const mockPatchMutate = vi.fn();
const mockArchiveMutate = vi.fn();

const ARCHIVED_PROJECT = {
  id: 'proj-arch-1',
  teamId: 'team-1',
  name: 'Archived Repo',
  description: 'Original goal',
  shipInstruction: 'Merge via PR',
  repoKind: 'github' as const,
  githubRepo: 'acme/demo',
  repoName: 'acme/demo',
  baseBranch: 'main',
  archivedAt: 1734000000000,
  createdAt: 1733000000000,
  updatedAt: 1734000000000,
};

vi.mock('../src/overlay/route-dialog.js', () => ({
  RouteDialog: ({ children }: { children: ReactNode }) => h('div', { 'data-mock-dialog': '' }, children),
}));

vi.mock('../src/components/ui/dialog-shell.js', () => ({
  DIALOG_BUTTON: '',
}));

vi.mock('../src/components/ui/alert-dialog-shell.js', () => ({
  AlertDialogShell: () => null,
  AlertDialogActions: () => null,
}));

vi.mock('../src/components/filter-picker.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../src/components/filter-picker.js')>()),
  FilterPicker: ({
    disabled,
    triggerTestId,
    label,
  }: {
    disabled?: boolean;
    triggerTestId?: string;
    label?: string;
  }) => h('button', { type: 'button', disabled: Boolean(disabled), 'data-testid': triggerTestId, 'aria-label': label }),
}));

vi.mock('../src/board/project-icon-picker.js', () => ({
  ProjectIconPicker: ({ disabled }: { disabled?: boolean }) =>
    h('button', { type: 'button', disabled: Boolean(disabled), 'data-testid': 'project-icon-picker-btn' }),
}));

vi.mock('../src/components/info-tip.js', () => ({
  InfoTip: () => null,
}));

vi.mock('../src/components/ui/toaster.js', () => ({
  toastError: vi.fn(),
  toastSuccess: vi.fn(),
}));

vi.mock('../src/api/provider.js', () => ({
  useLiveData: () => ({ live: true, teamId: 'team-1' }),
}));

vi.mock('../src/api/hooks.js', () => ({
  useProjects: () => ({ data: [ARCHIVED_PROJECT], isError: false, isFetching: false, refetch: vi.fn() }),
  useMachines: () => ({ data: [] }),
  useModelSources: () => ({ data: { sources: [] } }),
  usePatchProject: () => ({ mutate: mockPatchMutate, isPending: false }),
  useApiMutations: () => ({
    patchProject: { mutate: mockPatchMutate, isPending: false },
    setProjectArchived: { mutate: mockArchiveMutate, isPending: false },
  }),
}));

vi.mock('../src/api/routing-settings.js', () => ({
  useRoutingSettings: () => ({ data: { rules: [], policies: [] } }),
}));

vi.mock('../src/api/client.js', () => ({
  api: {
    get: vi.fn().mockResolvedValue({ defaultBranch: 'main', branches: [{ name: 'main' }] }),
  },
}));

vi.mock('../src/i18n/provider.js', () => ({
  useI18n: () => ({ t: (s: string) => s, locale: 'zh', setLocale: vi.fn() }),
}));

import { ProjectSettingsPage } from '../src/pages/project-settings-page.js';

describe('ProjectSettingsPage archived read-only state', () => {
  let root: Root | null = null;

  afterEach(() => {
    if (root) {
      flushSync(() => root?.unmount());
      root = null;
    }
    vi.clearAllMocks();
  });

  it('disables all project edit controls when archived while keeping unarchive enabled', async () => {
    const { host } = installDom();
    const qc = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    root = createRoot(host as unknown as Element);

    flushSync(() => {
      root?.render(
        h(
          QueryClientProvider,
          { client: qc },
          h(
            MemoryRouter,
            { initialEntries: ['/app/project/proj-arch-1/settings'] },
            h(
              Routes,
              null,
              h(Route, { path: '/app/project/:id/settings', element: h(ProjectSettingsPage) }),
            ),
          ),
        ),
      );
    });

    await new Promise((r) => setTimeout(r, 0));

    const nodes = descendants(host);
    const byTestId = (id: string) => nodes.find((n) => n.getAttribute('data-testid') === id);
    const isDisabled = (n: { getAttribute(k: string): string | null; disabled?: boolean } | undefined) =>
      n?.disabled === true || n?.getAttribute('disabled') !== null;

    const iconBtn = byTestId('project-icon-picker-btn');
    const nameInput = byTestId('project-name-input');
    const goalInput = byTestId('project-goal-input');
    const shipInput = byTestId('project-ship-instruction');
    const repoInput = nodes.find(
      (n) => n.tagName === 'INPUT' && n.getAttribute('aria-label') === 'GitHub 仓库（owner/repo）',
    );
    const branchBtn = byTestId('project-base-branch');
    const modelWrap = byTestId('project-model-coordinator');
    const modelBtn = modelWrap ? descendants(modelWrap).find((n) => n.tagName === 'BUTTON') : undefined;
    const archiveBtn = byTestId('project-archive');

    expect(isDisabled(iconBtn)).toBe(true);
    expect(isDisabled(nameInput)).toBe(true);
    expect(isDisabled(goalInput)).toBe(true);
    expect(isDisabled(shipInput)).toBe(true);
    expect(isDisabled(repoInput)).toBe(true);
    expect(isDisabled(branchBtn)).toBe(true);
    expect(isDisabled(modelBtn)).toBe(true);
    expect(isDisabled(archiveBtn)).toBe(false);
  });
});
