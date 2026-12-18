import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { act, type ReactNode } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { MemoryRouter, Route, Routes, useLocation, useNavigate, useParams } from 'react-router';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { installDom } from './mini-dom.js';

let capturedOnPick: ((pick: { section: string; row: string | null }) => void) | null = null;

vi.mock('../src/components/ui/dialog-shell.js', () => ({
  DialogShell: ({ open, children }: { open?: boolean; children?: ReactNode }) =>
    open === false ? null : <div data-testid="mock-dialog-shell">{children}</div>,
}));

vi.mock('../src/settings/settings-search.js', () => ({
  SettingsSearch: ({
    onPick,
  }: {
    onPick: (pick: { section: string; row: string | null }) => void;
  }) => {
    capturedOnPick = onPick;
    return <div data-testid="mock-settings-search" />;
  },
}));

vi.mock('../src/settings/settings-nav.js', () => ({
  SettingsNav: ({ search }: { search?: ReactNode }) => (
    <nav data-testid="mock-settings-nav">{search}</nav>
  ),
  SettingsTabStrip: () => null,
}));

vi.mock('../src/components/icon-tooltip.js', () => ({
  ICON_BTN: '',
  IconTooltip: ({ trigger, children }: { trigger?: ReactNode; children?: ReactNode }) => (
    <>
      {trigger}
      {children}
    </>
  ),
}));

vi.mock('../src/api/provider.js', () => ({
  useLiveData: () => ({ live: false, teamId: undefined }),
}));

vi.mock('../src/api/hooks.js', () => ({
  useMachines: () => ({ data: [], isSuccess: true, isPending: false, isError: false }),
  useServerVersion: () => null,
}));

vi.mock('../src/i18n/provider.js', () => ({
  useI18n: () => ({
    t: (text: string) => text,
    locale: 'zh',
    setLocale: vi.fn(),
  }),
}));

vi.mock('../src/hooks/use-media-query.js', () => ({
  useMediaQuery: () => false,
}));

vi.mock('../src/settings/settings-route-lazy.js', () => ({
  AccountSectionLazy: () => <div data-testid="panel-account" />,
  RoutingSectionLazy: () => <div data-testid="panel-routing" />,
  MachinesSectionLazy: () => <div data-testid="panel-machines" />,
  SkillsSectionLazy: () => <div data-testid="panel-skills" />,
  McpSectionLazy: () => <div data-testid="panel-mcp" />,
  SecretsSectionLazy: () => <div data-testid="panel-secrets" />,
  RemoteSectionLazy: () => <div data-testid="panel-remote" />,
  ImSectionLazy: () => <div data-testid="panel-im" />,
}));

import { SettingsDialog } from '../src/settings/settings-page.js';

interface RouteState {
  pathname: string;
  search: string;
  navigate: ReturnType<typeof useNavigate>;
}

let root: Root | null = null;

afterEach(() => {
  if (root) {
    act(() => root?.unmount());
    root = null;
  }
  capturedOnPick = null;
});

function RouteHarness({ onState }: { onState: (state: RouteState) => void }) {
  const { section = '' } = useParams();
  const loc = useLocation();
  const navigate = useNavigate();
  onState({ pathname: loc.pathname, search: loc.search, navigate });
  return <SettingsDialog section={section} open={true} onClose={() => undefined} />;
}

describe('SettingsDialog SettingsSearch cross-section navigation (#5588)', () => {
  it('navigates to section root instead of restoring cached ?tab=routing subview', () => {
    installDom();
    const host = document.createElement('div');
    document.body.appendChild(host);
    HTMLElement.prototype.querySelector = () => null;
    const qc = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    const stateRef: { current: RouteState | null } = { current: null };

    root = createRoot(host);
    act(() => {
      root?.render(
        <QueryClientProvider client={qc}>
          <MemoryRouter initialEntries={['/app/settings/routing?tab=routing']}>
            <Routes>
              <Route
                path="/app/settings/:section"
                element={
                  <RouteHarness
                    onState={(next) => {
                      stateRef.current = next;
                    }}
                  />
                }
              />
            </Routes>
          </MemoryRouter>
        </QueryClientProvider>,
      );
    });

    expect(stateRef.current?.pathname).toBe('/app/settings/routing');
    expect(stateRef.current?.search).toBe('?tab=routing');

    act(() => {
      stateRef.current?.navigate('/app/settings/account');
    });
    expect(stateRef.current?.pathname).toBe('/app/settings/account');

    expect(capturedOnPick).not.toBeNull();
    act(() => {
      capturedOnPick?.({ section: 'routing', row: '添加服务商' });
    });

    expect(stateRef.current?.pathname).toBe('/app/settings/routing');
    expect(stateRef.current?.search).toBe('');
  });

  it('preserves global scenario and sim params while clearing cached subview params', () => {
    installDom();
    const host = document.createElement('div');
    document.body.appendChild(host);
    HTMLElement.prototype.querySelector = () => null;
    const qc = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    const stateRef: { current: RouteState | null } = { current: null };

    root = createRoot(host);
    act(() => {
      root?.render(
        <QueryClientProvider client={qc}>
          <MemoryRouter initialEntries={['/app/settings/routing?tab=routing&scenario=demo&sim=1']}>
            <Routes>
              <Route
                path="/app/settings/:section"
                element={
                  <RouteHarness
                    onState={(next) => {
                      stateRef.current = next;
                    }}
                  />
                }
              />
            </Routes>
          </MemoryRouter>
        </QueryClientProvider>,
      );
    });

    act(() => {
      stateRef.current?.navigate('/app/settings/account?scenario=demo&sim=1');
    });

    act(() => {
      capturedOnPick?.({ section: 'routing', row: '添加服务商' });
    });

    expect(stateRef.current?.pathname).toBe('/app/settings/routing');
    expect(stateRef.current?.search).toBe('?scenario=demo&sim=1');
  });
});
