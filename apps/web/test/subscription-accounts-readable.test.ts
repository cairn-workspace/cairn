import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { MemoryRouter } from 'react-router';
import { describe, expect, it } from 'vitest';
import type { AccountHost } from '../src/api/runner-accounts.js';
import {
  AccountVendorDetail,
  accountVendorItem,
} from '../src/components/accounts/accounts-vendor-panel.js';
import { TooltipProvider } from '../src/components/ui/tooltip.js';
import { I18nProvider } from '../src/i18n/provider.js';
import { type TFunc, translate } from '../src/i18n/translate.js';
import { vendorListing } from '../src/resources/listed-providers.js';

const zhT: TFunc = (key, vars) => translate('zh', {}, key, vars);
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
              models: [],
            }),
          ),
        }),
      }),
    }),
  );
}

const text = (html: string) => html.replace(/<[^>]+>/g, ' ').replace(/\s+/g, ' ');

describe('subscription accounts read plainly', () => {
  it('shows the plan as a badge beside the account and names each machine with its OS', () => {
    const html = detail('claude');
    expect(html).toMatch(/<span[^>]*data-slot="badge"[^>]*>Ultra<\/span>/);
    expect(text(html)).not.toContain('Ultra · tw-dev');
    expect(text(html)).toContain('tw-dev · Linux');
    expect(text(html)).toContain('Mac mini');
    expect(text(html)).not.toContain('Ian\u2019s Mac mini');
    expect(html).toContain('data-slot="machine-os-icon"');
  });

  it('marks the current account with a check instead of a 当前使用 word', () => {
    const html = detail('claude');
    expect(text(html)).not.toContain('当前使用');
    expect(html).toMatch(/data-testid="account-current"[^>]*aria-label="当前使用"/);
  });

  it('says where the vendor is signed in, counting only online runners with a usable login', () => {
    const head = text(detail('claude'));
    expect(head).toContain('已在 2 台执行机上登录');
    expect(head).not.toContain('台执行机 · ');
    expect(head).not.toContain('目录隔离');
    const opencode = accountVendorItem(vendorListing('opencode'), { hosts: hosts(), runnerCount: 3 }, zhT, () => '');
    expect(opencode.secondary).toBe('未登录');
  });

  it('calls an account the runner cannot identify 未知账号, not the vendor-made name', () => {
    const html = detail('devin');
    expect(text(html)).toContain('未知账号');
    expect(text(html)).not.toContain('Devin 订阅');
  });

  it('offers one way to add an account and no second API-key or runner button', () => {
    const page = text(detail('claude'));
    expect(page.match(/添加账号/g)).toHaveLength(1);
    expect(page).not.toContain('添加 API Key 兜底');
    expect(page).not.toContain('管理执行机');
  });
});
