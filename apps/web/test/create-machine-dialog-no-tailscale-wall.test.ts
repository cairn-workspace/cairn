import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { createElement, type ReactNode } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { MemoryRouter } from 'react-router';
import { afterEach, describe, expect, test, vi } from 'vitest';
import { LiveDataContext } from '../src/api/provider.js';
import { I18nProvider } from '../src/i18n/provider.js';
import { CreateMachineDialog, installCommand } from '../src/resources/create-machine-dialog.js';
import { MachineAuthorizePage } from '../src/routes/machine-authorize-page.js';

vi.mock('../src/components/ui/dialog-shell.js', () => ({
  DIALOG_PRIMARY_BUTTON: 'primary-btn',
  DIALOG_TITLE_CLS: 'dialog-title',
  DialogShell: ({ children, footer }: { children: ReactNode; footer?: ReactNode }) =>
    createElement('div', { 'data-testid': 'mock-dialog' }, children, footer),
}));

afterEach(() => {
  vi.unstubAllGlobals();
});

function renderWithProviders(initialEntry: string, child: ReactNode) {
  vi.stubGlobal('window', { location: { origin: 'http://127.0.0.1:8787' } });
  const qc = new QueryClient({
    defaultOptions: { queries: { retry: false, staleTime: Number.POSITIVE_INFINITY } },
  });
  return renderToStaticMarkup(
    createElement(I18nProvider, {
      initialLocale: 'zh',
      children: createElement(QueryClientProvider, {
        client: qc,
        children: createElement(MemoryRouter, {
          initialEntries: [initialEntry],
          children: createElement(LiveDataContext.Provider, {
            value: {
              live: false,
              teamId: 'team_1',
              userName: 'ian',
              user: { displayName: 'ian', avatarUrl: null },
              team: { id: 'team_1', name: 'Cairn' },
            } as never,
            children: child,
          }),
        }),
      }),
    }),
  );
}

function renderCreateMachine(search: string) {
  return renderWithProviders(
    `/app/resources/machines${search}`,
    createElement(CreateMachineDialog, {
      open: true,
      onClose: () => {},
      teamId: 'team_1',
    }),
  );
}

function renderMachineAuthorize(search: string) {
  return renderWithProviders(`/app/machines/authorize${search}`, createElement(MachineAuthorizePage));
}

describe('UI-02 manual runner pairing without Tailscale wall', () => {
  test('CreateMachineDialog shows manual commands and Done footer even when Tailscale is not installed, off, or needs-operator', () => {
    const missing = renderCreateMachine('?scenario=06&tailscale=not-installed');
    expect(missing).toContain('data-testid="add-machine-mode-tabs"');
    expect(missing).toContain('http://127.0.0.1:8787');
    expect(missing).toContain('下载 Tailscale');
    expect(missing).toContain('完成');

    const off = renderCreateMachine('?scenario=06&tailscale=off');
    expect(off).toContain('data-testid="add-machine-mode-tabs"');
    expect(off).toContain('http://127.0.0.1:8787');
    expect(off).toContain('开启');
    expect(off).toContain('完成');

    const operator = renderCreateMachine('?scenario=06&tailscale=needs-operator');
    expect(operator).toContain('data-testid="add-machine-mode-tabs"');
    expect(operator).toContain('http://127.0.0.1:8787');
    expect(operator).toContain('sudo tailscale set --operator=$USER');
  });

  test('MachineAuthorizePage shows install command, window.location.origin start command, and 8-character approval code input without Tailscale', () => {
    for (const tailscale of ['not-installed', 'not-connected', 'off']) {
      const html = renderMachineAuthorize(`?scenario=06&tailscale=${tailscale}`);
      expect(html).toContain(installCommand('http://127.0.0.1:8787'));
      expect(html).toContain('cairn start --server http://127.0.0.1:8787');
      expect(html).toContain('placeholder="XXXX-XXXX"');
      expect(html).not.toContain('先在执行机页的「添加执行机」里用 Tailscale 连通这台电脑');
    }
  });
});
