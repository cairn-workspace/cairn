import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { MemoryRouter } from 'react-router';
import { describe, expect, test } from 'vitest';
import { LiveDataContext } from '../src/api/provider.js';
import {
  type AccountHostRow,
  SidebarAccount,
  SidebarAccountPanel,
} from '../src/board/sidebar-account.js';
import { I18nProvider } from '../src/i18n/provider.js';

function renderTrigger(options: { live?: boolean; displayName?: string }) {
  const qc = new QueryClient({
    defaultOptions: { queries: { retry: false, staleTime: Number.POSITIVE_INFINITY } },
  });
  return renderToStaticMarkup(
    createElement(
      I18nProvider,
      {
        initialLocale: 'zh',
        children: createElement(QueryClientProvider, {
          client: qc,
          children: createElement(MemoryRouter, {
            initialEntries: ['/app'],
            children: createElement(LiveDataContext.Provider, {
              value: {
                live: options.live ?? true,
                teamId: 'team_1',
                userName: options.displayName ?? 'Local Ian',
                user: { displayName: options.displayName ?? 'Local Ian', avatarUrl: null },
                teamsQuery: undefined,
              },
              children: createElement(SidebarAccount),
            }),
          }),
        }),
      },
    ),
  );
}

const noop = () => {};

function renderPanel(options: {
  displayName: string;
  avatarUrl?: string | null;
  desktopHostAvailable?: boolean;
  onRemoteHost?: boolean;
  hosts?: readonly AccountHostRow[];
}) {
  return renderToStaticMarkup(
    createElement(I18nProvider, {
      initialLocale: 'zh',
      children: createElement(SidebarAccountPanel, {
        displayName: options.displayName,
        avatarSrc: options.avatarUrl ?? null,
        onRemoteHost: options.onRemoteHost ?? false,
        desktopHostAvailable: options.desktopHostAvailable ?? false,
        hosts: options.hosts,
        switchingHost: false,
        onCommandPalette: noop,
        onOpenDocs: noop,
        onFeedback: noop,
        onSwitchHost: noop,
      }),
    }),
  );
}

function hostRowTag(html: string, id: string): string {
  return html.match(new RegExp(`<button[^>]*data-host-id="${id}"[^>]*>`))?.[0] ?? '';
}

function hostRowIsDisabled(html: string, id: string): boolean {
  return / disabled(=|>|\s)/.test(hostRowTag(html, id).replace(/ class="[^"]*"/, ''));
}

describe('SidebarAccount', () => {
  test('shows local user display name in the sidebar trigger', () => {
    const html = renderTrigger({ displayName: 'Local Ian' });
    expect(html).toContain('data-testid="sidebar-account"');
    expect(html).toContain('Local Ian');
  });

  test('renders upward popover with local mode, docs/help utilities, and zero duplicate settings or cloud billing actions', () => {
    const html = renderPanel({
      displayName: 'Local Ian',
    });
    expect(html).toContain('Local Ian');
    expect(html).toContain('本机模式');
    expect(html).toContain('命令面板');
    expect(html).toContain('使用文档');
    expect(html).toContain('发送反馈');
    expect(html).toContain('data-testid="sidebar-account-docs"');
    expect(html).not.toContain('data-testid="sidebar-account-settings"');
    expect(html).not.toContain('登录 Cairn 账号');
    expect(html).not.toContain('开通 Cairn 云端');
    expect(html).not.toContain('$12/月');
    expect(html).not.toContain('管理订阅与发票');
    expect(html).not.toContain('迁移本机数据');
  });

  test('lists every desktop host in the account popover and marks the active one', () => {
    const html = renderPanel({
      displayName: 'Local Ian',
      desktopHostAvailable: true,
      hosts: [
        { id: 'local', label: '本机', active: true, local: true, switchable: false },
        { id: 'remote-1', label: 'Mac mini', active: false, local: false, switchable: true },
      ],
    });
    expect(html).toContain('data-testid="account-host-list"');
    expect(html).toContain('Mac mini');
    expect(hostRowIsDisabled(html, 'remote-1')).toBe(false);
    expect(hostRowIsDisabled(html, 'local')).toBe(true);
    expect(hostRowTag(html, 'local')).toContain('data-host-active="true"');
    expect(html).toContain('当前');
  });

  test('offers only this computer while the workspace runs on a remote host', () => {
    const html = renderPanel({
      displayName: 'Remote Ian',
      desktopHostAvailable: true,
      onRemoteHost: true,
      hosts: [
        { id: 'local', label: '本机', active: false, local: true, switchable: true },
        { id: 'remote-1', label: 'Mac mini', active: true, local: false, switchable: false },
      ],
    });
    expect(hostRowIsDisabled(html, 'local')).toBe(false);
    expect(hostRowIsDisabled(html, 'remote-1')).toBe(true);
    expect(hostRowTag(html, 'remote-1')).toContain('data-host-active="true"');
    expect(html).toContain('data-testid="account-host-hint"');
    expect(html).toContain('使用文档');
  });

  test('shows no host list when this computer is the only host or in a browser tab', () => {
    const singleHost = renderPanel({
      displayName: 'Local Ian',
      desktopHostAvailable: true,
    });
    expect(singleHost).not.toContain('data-testid="account-host-list"');
    const browser = renderPanel({
      displayName: 'Local Ian',
      hosts: [
        { id: 'local', label: '本机', active: true, local: true, switchable: false },
        { id: 'remote-1', label: 'Mac mini', active: false, local: false, switchable: true },
      ],
    });
    expect(browser).not.toContain('data-testid="account-host-list"');
  });

  test('falls back to local display in fixture mode', () => {
    const html = renderTrigger({ live: false, displayName: '我' });
    expect(html).toContain('我');
  });
});
