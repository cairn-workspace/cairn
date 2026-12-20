import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { MemoryRouter } from 'react-router';
import { describe, expect, it } from 'vitest';
import type { AccountHost } from '../src/api/runner-accounts.js';
import { AccountVendorDetail } from '../src/components/accounts/accounts-vendor-panel.js';
import { TooltipProvider } from '../src/components/ui/tooltip.js';
import { I18nProvider } from '../src/i18n/provider.js';
const NOW = Date.UTC(2026, 11, 19, 6, 0);
const signedIn = { state: 'signed-in', paused: false } as const;
const on = (osPlatform: 'linux' | 'darwin' | 'windows') => ({ osPlatform, mcpServers: [], skills: [] });

function hosts(): AccountHost[] {
  return [
    {
      id: 'm-tw-dev',
      name: 'tw-dev',
      kind: 'local',
      online: true,
      lastSeenAt: NOW,
      capabilities: on('linux'),
      accounts: {
        claude: {
          activeAccountId: 'c-ultra',
          accounts: [
            { id: 'c-ultra', label: 'owner@outlook.com', identity: 'owner@outlook.com', plan: 'Ultra', ...signedIn },
          ],
        },
        devin: {
          activeAccountId: 'static-devin',
          accounts: [{ id: 'static-devin', label: 'Devin 订阅', ...signedIn }],
        },
        opencode: { activeAccountId: null, accounts: [] },
      },
    },
    {
      id: 'm-mac-mini',
      name: 'Ian\u2019s Mac mini',
      kind: 'remote',
      online: true,
      lastSeenAt: NOW,
      capabilities: on('darwin'),
      accounts: {
        claude: {
          activeAccountId: 'c-ultra',
          accounts: [
            { id: 'c-ultra', label: 'owner@outlook.com', identity: 'owner@outlook.com', plan: 'Ultra', ...signedIn },
          ],
        },
        devin: { activeAccountId: null, accounts: [] },
        opencode: { activeAccountId: null, accounts: [] },
      },
    },
    {
      id: 'm-windows',
      name: 'DESKTOP-7K2Q',
      kind: 'remote',
      online: false,
      lastSeenAt: NOW - 3 * 3_600_000,
      capabilities: on('windows'),
      accounts: {
        claude: { activeAccountId: null, accounts: [] },
        devin: { activeAccountId: null, accounts: [] },
        opencode: { activeAccountId: null, accounts: [] },
      },
    },
  ];
}

function detail(vendor: 'claude' | 'devin'): string {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  return renderToStaticMarkup(
    createElement(I18nProvider, {
      initialLocale: 'zh',
      children: createElement(QueryClientProvider, {
        client,
        children: createElement(MemoryRouter, {
          initialEntries: ['/app/settings/routing?scenario=multi-account'],
          children: createElement(
            TooltipProvider,
            null,
            createElement(AccountVendorDetail, {
              vendor,
              accountHosts: { hosts: hosts(), runnerCount: 3 },
            }),
          ),
        }),
      }),
    }),
  );
}

const text = (html: string) => html.replace(/<[^>]+>/g, ' ').replace(/\s+/g, ' ');

describe('subscription accounts read plainly', () => {
  it('badges the plan beside the account name, then names the machines it is on in one line, marked by their OS icon', () => {
    const html = detail('claude');
    expect(html).toMatch(
      /data-testid="account-name"[^>]*>[^<]*<\/span><span[^>]*data-slot="badge"[^>]*data-testid="account-plan"[^>]*>Ultra<\/span>/,
    );
    expect(html).toMatch(/data-testid="account-hosts"[^>]*><span[^>]*data-testid="account-host"/);
    expect(text(html)).toContain('tw-dev');
    expect(text(html)).not.toContain('· Linux');
    expect(text(html)).toContain('Mac mini');
    expect(text(html)).not.toContain('Ian\u2019s Mac mini');
    expect(html).toContain('data-slot="machine-os-icon"');
  });

  it('says nothing about which account is current when each runner has only one', () => {
    const html = detail('claude');
    expect(text(html)).not.toContain('当前使用');
    expect(html).not.toContain('data-testid="account-current"');
  });

  it('says where the vendor is signed in, counting only online runners with a usable login', () => {
    const head = text(detail('claude'));
    expect(head).toContain('已在 2 台执行机上登录');
    expect(head).not.toContain('台执行机 · ');
    expect(head).not.toContain('目录隔离');
  });

  it('names an account the runner cannot identify after its vendor, as Orca does, never 未知账号', () => {
    const html = detail('devin');
    expect(html).toMatch(/data-testid="account-name"[^>]*>Devin 账号<\/span>/);
    expect(text(html)).not.toContain('未知账号');
    expect(text(html)).not.toContain('Devin 订阅');
  });

  it('lists its models in the same 模型 section an API key has', () => {
    const html = detail('claude');
    expect(html).toContain('data-testid="provider-models"');
    expect(text(html)).toContain('从上游选择');
    expect(text(html)).toContain('全部测试');
  });

  it('offers one way to add an account and no second API-key or runner button', () => {
    const page = text(detail('claude'));
    expect(page.match(/添加账号/g)).toHaveLength(1);
    expect(page).not.toContain('添加 API Key 兜底');
    expect(page).not.toContain('管理执行机');
  });
});
