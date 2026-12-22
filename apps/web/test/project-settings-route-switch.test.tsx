import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { act, createElement as h, type ReactNode } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { MemoryRouter, Route, Routes, useNavigate } from 'react-router';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { descendants, installDom } from './mini-dom.js';

const mockPatchMutate = vi.fn();
const mockArchiveMutate = vi.fn();
const memoryPanelMountIds: string[] = [];

const PROJECT_A = {
  id: 'proj-a',
  teamId: 'team-1',
  name: 'Demo Web App',
  description: 'Web app description',
  shipInstruction: 'Merge via PR',
  repoKind: 'github' as const,
  githubRepo: 'acme/demo',
  repoName: 'acme/demo',
  baseBranch: 'main',
  archivedAt: null,
  createdAt: 1733000000000,
  updatedAt: 1733000000000,
};

const PROJECT_B = {
  id: 'proj-b',
  teamId: 'team-1',
  name: 'Mobile Notes',
  description: 'Mobile notes description',
  shipInstruction: 'Merge via PR',
  repoKind: 'github' as const,
  githubRepo: 'acme/mobile',
  repoName: 'acme/mobile',
  baseBranch: 'main',
  archivedAt: null,
  createdAt: 1733000000000,
  updatedAt: 1733000000000,
};

vi.mock('../src/overlay/route-dialog.js', () => ({
  RouteDialog: ({ children }: { children: ReactNode }) =>
    h('div', { 'data-mock-dialog': '' }, children),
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
  }) =>
    h('button', {
      type: 'button',
      disabled: Boolean(disabled),
      'data-testid': triggerTestId,
      'aria-label': label,
    }),
}));

vi.mock('../src/board/project-icon-picker.js', () => ({
  ProjectIconPicker: ({ disabled }: { disabled?: boolean }) =>
    h('button', {
      type: 'button',
      disabled: Boolean(disabled),
      'data-testid': 'project-icon-picker-btn',
    }),
}));

vi.mock('../src/components/info-tip.js', () => ({
  InfoTip: () => null,
}));

vi.mock('../src/components/ui/toaster.js', () => ({
  toastError: vi.fn(),
  toastSuccess: vi.fn(),
}));

vi.mock('../src/coordinator/memory-panel.js', async () => {
  const { useEffect } = await import('react');
  return {
    MemoryPanel: ({ project }: { project: { id: string } | null }) => {
      useEffect(() => {
        memoryPanelMountIds.push(project?.id ?? 'none');
      }, []);
      return h('div', { 'data-testid': 'mock-memory-panel', 'data-project-id': project?.id ?? '' });
    },
  };
});

vi.mock('../src/api/provider.js', () => ({
  useLiveData: () => ({ live: true, teamId: 'team-1' }),
}));

vi.mock('../src/api/hooks.js', () => ({
  useProjects: () => ({
    data: [PROJECT_A, PROJECT_B],
    isError: false,
    isFetching: false,
    refetch: vi.fn(),
  }),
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

import { I18nProvider } from '../src/i18n/provider.js';
import { ProjectSettingsPage } from '../src/pages/project-settings-page.js';

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

let activeRoot: Root | null = null;

afterEach(() => {
  if (activeRoot !== null) {
    act(() => activeRoot?.unmount());
    activeRoot = null;
  }
  mockPatchMutate.mockReset();
  mockArchiveMutate.mockReset();
  memoryPanelMountIds.length = 0;
});

function reactPropsOf(node: unknown): Record<string, unknown> {
  const obj = node as Record<string, unknown>;
  const key = Object.keys(obj).find((k) => k.startsWith('__reactProps$'));
  return key ? (obj[key] as Record<string, unknown>) : {};
}

function toContainer(node: unknown): Element {
  if (!(node instanceof Element)) {
    throw new Error('Expected test host to be an Element');
  }
  return node;
}

describe('ProjectSettingsPage route :id switch resets local state (#5742)', () => {
  it('resets unsaved nameDraft when navigating from project A to project B and does not overwrite B on blur', () => {
    const { host } = installDom();
    const qc = new QueryClient({
      defaultOptions: { queries: { retry: false, staleTime: Number.POSITIVE_INFINITY } },
    });
    let go: ((to: string) => void) | null = null;
    function NavCapture() {
      const navigate = useNavigate();
      go = (to: string) => navigate(to);
      return null;
    }
    const root = createRoot(toContainer(host));
    activeRoot = root;
    act(() =>
      root.render(
        <QueryClientProvider client={qc}>
          <I18nProvider initialLocale="zh">
            <MemoryRouter initialEntries={['/app/project/proj-a/settings']}>
              <NavCapture />
              <Routes>
                <Route path="/app/project/:id/settings" element={<ProjectSettingsPage />} />
              </Routes>
            </MemoryRouter>
          </I18nProvider>
        </QueryClientProvider>,
      ),
    );

    const findNameInput = () =>
      descendants(host).find((n) => n.getAttribute('data-testid') === 'project-name-input');

    const inputA = findNameInput();
    expect(inputA).toBeDefined();
    expect(inputA?.value).toBe('Demo Web App');

    const propsA = reactPropsOf(inputA);
    act(() => {
      (propsA.onChange as (e: { target: { value: string }; currentTarget: { value: string } }) => void)({
        target: { value: 'Demo Web App Unsaved Draft' },
        currentTarget: { value: 'Demo Web App Unsaved Draft' },
      });
    });
    expect(findNameInput()?.value).toBe('Demo Web App Unsaved Draft');

    act(() => {
      go?.('/app/project/proj-b/settings');
    });

    const inputB = findNameInput();
    expect(inputB).toBeDefined();
    expect(inputB?.value).toBe('Mobile Notes');

    const propsB = reactPropsOf(inputB);
    act(() => {
      (propsB.onBlur as (e: { currentTarget: { value: string } }) => void)({ currentTarget: { value: String(inputB?.value ?? '') } });
    });
    expect(mockPatchMutate).not.toHaveBeenCalled();
  });

  it('remounts MemoryPanel when switching project :id on the memory tab', () => {
    const { host } = installDom();
    const qc = new QueryClient({
      defaultOptions: { queries: { retry: false, staleTime: Number.POSITIVE_INFINITY } },
    });
    let go: ((to: string) => void) | null = null;
    function NavCapture() {
      const navigate = useNavigate();
      go = (to: string) => navigate(to);
      return null;
    }
    const root = createRoot(toContainer(host));
    activeRoot = root;
    act(() =>
      root.render(
        <QueryClientProvider client={qc}>
          <I18nProvider initialLocale="zh">
            <MemoryRouter initialEntries={['/app/project/proj-a/settings?tab=memory']}>
              <NavCapture />
              <Routes>
                <Route path="/app/project/:id/settings" element={<ProjectSettingsPage />} />
              </Routes>
            </MemoryRouter>
          </I18nProvider>
        </QueryClientProvider>,
      ),
    );

    expect(memoryPanelMountIds).toEqual(['proj-a']);

    act(() => {
      go?.('/app/project/proj-b/settings?tab=memory');
    });

    expect(memoryPanelMountIds).toEqual(['proj-a', 'proj-b']);
  });
});
