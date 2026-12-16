import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { createElement as h, type ReactNode } from 'react';
import { flushSync } from 'react-dom';
import { createRoot, type Root } from 'react-dom/client';
import { MemoryRouter, Route, Routes } from 'react-router';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { descendants, installDom } from './mini-dom.js';

const ACTIVE_PROJECT = {
  id: 'proj-active-1',
  teamId: 'team-1',
  name: 'Active Repo',
  archivedAt: null,
};

const ARCHIVED_PROJECT = {
  id: 'proj-arch-1',
  teamId: 'team-1',
  name: 'Archived Repo',
  archivedAt: 1734000000000,
};

const SECRETS = [
  {
    id: 'sec-arch',
    teamId: 'team-1',
    projectId: ARCHIVED_PROJECT.id,
    name: 'ARCHIVED_PAY_URL',
    description: null,
    delivery: 'plaintext' as const,
    http: null,
    policyRevision: 1,
    kind: 'env' as const,
    value: 'https://pay.internal',
    updatedAt: 1734000000000,
  },
  {
    id: 'sec-active',
    teamId: 'team-1',
    projectId: ACTIVE_PROJECT.id,
    name: 'ACTIVE_API_URL',
    description: null,
    delivery: 'plaintext' as const,
    http: null,
    policyRevision: 1,
    kind: 'env' as const,
    value: 'https://active.internal',
    updatedAt: 1734000000000,
  },
  {
    id: 'sec-team',
    teamId: 'team-1',
    projectId: null,
    name: 'TEAM_PUBLIC_URL',
    description: null,
    delivery: 'plaintext' as const,
    http: null,
    policyRevision: 1,
    kind: 'env' as const,
    value: 'https://team.internal',
    updatedAt: 1734000000000,
  },
];

let capturedSecretDialogProps: {
  projects?: readonly { id: string; name: string }[];
  defaultProjectId?: string | null;
} | null = null;

vi.mock('../src/pages/shell.js', () => ({
  PageShell: ({ children }: { children: ReactNode }) => h('div', { 'data-page-shell': '' }, children),
}));

vi.mock('../src/components/ui/alert-dialog-shell.js', () => ({
  AlertDialogShell: () => null,
}));

vi.mock('../src/overlay/delete-confirm.js', () => ({
  DeleteConfirm: () => null,
}));

vi.mock('../src/components/info-tip.js', () => ({
  InfoTip: () => null,
}));

vi.mock('../src/components/icon-tooltip.js', () => ({
  IconTooltip: ({
    trigger,
    children,
    label,
  }: {
    trigger: ReactNode;
    children: ReactNode;
    label: string;
  }) => h('span', { 'data-tooltip-label': label }, trigger, children),
}));

vi.mock('../src/components/ui/dropdown-menu.js', () => ({
  DropdownMenu: ({ children }: { children: ReactNode }) => h('div', null, children),
  DropdownMenuTrigger: ({
    render,
    disabled,
  }: {
    render: ReactNode;
    disabled?: boolean;
  }) => h('span', { 'data-menu-trigger-disabled': String(Boolean(disabled)) }, render),
}));

vi.mock('../src/components/menu-keys.js', () => ({
  KeyedMenuContent: () => null,
  KeyedMenuItem: () => null,
}));

vi.mock('../src/resources/secret-dialog.js', () => ({
  SecretDialog: (props: {
    projects?: readonly { id: string; name: string }[];
    defaultProjectId?: string | null;
  }) => {
    capturedSecretDialogProps = props;
    return null;
  },
}));

vi.mock('../src/resources/bulk-secret-dialog.js', () => ({
  BulkSecretDialog: () => null,
}));

vi.mock('../src/api/provider.js', () => ({
  useLiveData: () => ({ live: true, teamId: 'team-1' }),
}));

vi.mock('../src/api/hooks.js', () => ({
  useSecrets: () => ({ data: SECRETS, isSuccess: true, isPending: false, isError: false }),
  useProjects: (_teamId: string | undefined, _enabled: boolean, options?: { includeArchived?: boolean }) => ({
    data: options?.includeArchived ? [ACTIVE_PROJECT, ARCHIVED_PROJECT] : [ACTIVE_PROJECT],
    isSuccess: true,
    isPending: false,
    isError: false,
  }),
  useApiMutations: () => ({
    createSecret: { mutate: vi.fn(), mutateAsync: vi.fn(), isPending: false },
    updateSecret: { mutate: vi.fn(), isPending: false },
    deleteSecret: { mutate: vi.fn(), isPending: false },
  }),
}));

vi.mock('../src/i18n/provider.js', () => ({
  useI18n: () => ({
    t: (text: string, vars?: Record<string, string | number>) =>
      vars ? text.replace(/\{(\w+)\}/g, (_, k) => String(vars[k] ?? '')) : text,
    locale: 'zh',
    setLocale: vi.fn(),
  }),
}));

import { SecretsPage } from '../src/resources/secrets-page.js';

describe('SecretsPage archived project scope and read-only state', () => {
  let root: Root | null = null;

  afterEach(() => {
    if (root) {
      flushSync(() => root?.unmount());
      root = null;
    }
    capturedSecretDialogProps = null;
    vi.clearAllMocks();
  });

  it('shows archived project scope, disables its action menu, and excludes archived projects from creation dialogs', () => {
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
            { initialEntries: [`/app/resources/secrets?project=${ARCHIVED_PROJECT.id}`] },
            h(
              Routes,
              null,
              h(Route, { path: '/app/resources/secrets', element: h(SecretsPage) }),
            ),
          ),
        ),
      );
    });

    const rows = descendants(host).filter((el) => el.getAttribute('data-kind') !== null);
    expect(rows).toHaveLength(3);

    const archivedRow = rows.find((r) => (r.textContent ?? '').includes('ARCHIVED_PAY_URL'));
    const activeRow = rows.find((r) => (r.textContent ?? '').includes('ACTIVE_API_URL'));
    const teamRow = rows.find((r) => (r.textContent ?? '').includes('TEAM_PUBLIC_URL'));

    expect(archivedRow?.textContent).toContain('仅 Archived Repo（已归档）');
    expect(activeRow?.textContent).toContain('仅 Active Repo');
    expect(teamRow?.textContent).not.toContain('仅 ');

    const menuButtonOf = (row: (typeof rows)[number] | undefined) =>
      row ? descendants(row).find((el) => el.getAttribute('data-testid') === 'secret-menu') : undefined;

    expect(menuButtonOf(archivedRow)?.hasAttribute('disabled')).toBe(true);
    expect(menuButtonOf(activeRow)?.hasAttribute('disabled')).toBe(false);
    expect(menuButtonOf(teamRow)?.hasAttribute('disabled')).toBe(false);

    expect(capturedSecretDialogProps?.projects).toEqual([
      { id: ACTIVE_PROJECT.id, name: ACTIVE_PROJECT.name },
    ]);
    expect(capturedSecretDialogProps?.defaultProjectId).toBeNull();
  });
});
