import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { MemoryRouter } from 'react-router';
import { describe, expect, test } from 'vitest';
import { LiveDataContext } from '../src/api/provider.js';
import { SidebarAccount, SidebarAccountPanel } from '../src/board/sidebar-account.js';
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
                instanceQuery: undefined,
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
}) {
  return renderToStaticMarkup(
    createElement(I18nProvider, {
      initialLocale: 'zh',
      children: createElement(SidebarAccountPanel, {
        displayName: options.displayName,
        avatarSrc: options.avatarUrl ?? null,
        ...(options.desktopHostAvailable === true ? { onChangeHost: noop } : {}),
        onCommandPalette: noop,
        onOpenDocs: noop,
        onFeedback: noop,
      }),
    }),
  );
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

  test('the desktop app offers one 更换主机 entry and no host row that switches on a click', () => {
    const html = renderPanel({ displayName: 'Local Ian', desktopHostAvailable: true });
    expect(html).toContain('data-testid="account-host-change"');
    expect(html).toContain('更换主机');
    expect(html).not.toContain('data-host-id=');
  });

  test('a browser tab shows no host entry', () => {
    const html = renderPanel({ displayName: 'Local Ian' });
    expect(html).not.toContain('data-testid="account-host-change"');
  });

  test('falls back to local display in fixture mode', () => {
    const html = renderTrigger({ live: false, displayName: '我' });
    expect(html).toContain('我');
  });
});
