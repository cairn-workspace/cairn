import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { MemoryRouter } from 'react-router';
import { describe, expect, test } from 'vitest';
import { type AccountHost, COORDINATOR_HOST_ID } from '../src/api/runner-accounts.js';
import {
  accountDetail,
  headlineWindow,
  visibleUsageWindows,
  windowLabel,
} from '../src/components/accounts/account-vendors.js';
import {
  AccountVendorDetail,
  accountVendorItem,
  vendorHosts,
} from '../src/components/accounts/accounts-vendor-panel.js';
import { EN } from '../src/i18n/en.js';
import { I18nProvider } from '../src/i18n/provider.js';
import { type TFunc, translate } from '../src/i18n/translate.js';
import { vendorListing } from '../src/resources/listed-providers.js';

const zhT: TFunc = (key, vars) => translate('zh', {}, key, vars);
const enT: TFunc = (key, vars) => translate('en', EN, key, vars);

describe('s284 accounts panel consistency, email dedup, and quota parity', () => {
  test('Antigravity renders all 4 usage windows so detail matches the headline summary window with localized labels', () => {
    const account = {
      id: 'acct_agy',
      label: 'Antigravity',
      identity: 'xmon267@gmail.com',
      plan: 'Google AI Ultra',
      state: 'signed-in' as const,
      paused: false,
      usage: {
        updatedAt: Date.now(),
        windows: [
          {
            id: 'gemini-weekly',
            name: 'gemini-weekly',
            durationMs: 604_800_000,
            scope: { kind: 'models' as const, name: 'Gemini Models' },
            usedPercent: 12.2,
          },
          {
            id: 'gemini-5h',
            name: 'gemini-5h',
            durationMs: 18_000_000,
            scope: { kind: 'models' as const, name: 'Gemini Models' },
            usedPercent: 6.2,
          },
          {
            id: '3p-weekly',
            name: '3p-weekly',
            durationMs: 604_800_000,
            scope: { kind: 'models' as const, name: 'Claude and GPT models' },
            usedPercent: 75.2,
          },
          {
            id: '3p-5h',
            name: '3p-5h',
            durationMs: 18_000_000,
            scope: { kind: 'models' as const, name: 'Claude and GPT models' },
            usedPercent: 100,
          },
        ],
      },
    };

    const visible = visibleUsageWindows(account);
    expect(visible.map((w) => w.id)).toEqual([
      'gemini-weekly',
      'gemini-5h',
      '3p-weekly',
      '3p-5h',
    ]);
    expect(headlineWindow(account)?.usedPercent).toBe(12.2);
    expect(visible.some((w) => w.usedPercent === headlineWindow(account)?.usedPercent)).toBe(true);
    expect(windowLabel(visible[0]!, zhT)).toBe('Gemini · 每周');
    expect(windowLabel(visible[2]!, zhT)).toBe('Claude / GPT · 每周');
    expect(windowLabel(visible[2]!, enT)).toBe('Claude / GPT · Weekly');
  });

  test('accountDetail deduplicates identity matching label case-insensitively and preserves plan', () => {
    expect(
      accountDetail({
        id: 'a1',
        label: 'xmon345@gmail.com',
        identity: 'Xmon345@gmail.com',
        plan: 'plus',
      }),
    ).toBe('plus');
    expect(
      accountDetail({
        id: 'a2',
        label: 'Codex',
        identity: 'xmon345@gmail.com',
        plan: 'plus',
      }),
    ).toBe('plus');
    expect(
      accountDetail({
        id: 'a3',
        label: 'Work Account',
        identity: 'xmon345@gmail.com',
        plan: 'plus',
      }),
    ).toBe('xmon345@gmail.com · plus');
  });

  test('vendorHosts omits empty phantom Coordinator row when runner hosts exist and omits fake server header', () => {
    const hosts: AccountHost[] = [
      {
        id: COORDINATOR_HOST_ID,
        name: 'Coordinator',
        kind: 'remote',
        online: true,
        lastSeenAt: null,
        accounts: {
          codex: { activeAccountId: null, accounts: [] },
          xai: { activeAccountId: null, accounts: [] },
        },
      },
      {
        id: 'm1',
        name: 'tw-dev',
        kind: 'remote',
        online: true,
        lastSeenAt: Date.now(),
        accounts: {
          codex: {
            activeAccountId: 'a1',
            accounts: [
              {
                id: 'a1',
                label: 'xmon345@gmail.com',
                identity: 'xmon345@gmail.com',
                plan: 'plus',
                state: 'signed-in',
                paused: false,
              },
            ],
          },
        },
      },
    ];

    const codexRows = vendorHosts(hosts, 'codex');
    expect(codexRows.map((r) => r.host.id)).toEqual(['m1']);
    const codexItem = accountVendorItem(vendorListing('codex'), { hosts, runnerCount: 1 }, zhT, () => '1h');
    expect(codexItem.secondary).toBe('1 台执行机 · 1 个账号');

    const qc = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    const xaiHtml = renderToStaticMarkup(
      createElement(I18nProvider, {
        initialLocale: 'zh',
        children: createElement(QueryClientProvider, {
          client: qc,
          children: createElement(MemoryRouter, {
            children: createElement(AccountVendorDetail, {
              vendor: 'xai',
              accountHosts: { hosts, runnerCount: 1 },
            }),
          }),
        }),
      }),
    );
    expect(xaiHtml).toContain('未登录');
    expect(xaiHtml).not.toContain('Coordinator');
    expect(xaiHtml).not.toContain('在线');
  });
});
