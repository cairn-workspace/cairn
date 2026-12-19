import type { AccountVendor, MachineAccountEntry } from '@cairn/shared';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { MemoryRouter } from 'react-router';
import { describe, expect, test } from 'vitest';
import type { AccountHost } from '../src/api/runner-accounts.js';
import {
  AccountVendorDetail,
} from '../src/components/accounts/accounts-vendor-panel.js';
import { TooltipProvider } from '../src/components/ui/tooltip.js';
import { I18nProvider } from '../src/i18n/provider.js';

const NOW = Date.UTC(2026, 11, 18, 4, 0);

const codexOn = (id: string, updatedAt: number, usedPercent: number): MachineAccountEntry => ({
  id,
  label: 'xmon345@gmail.com',
  identity: 'xmon345@gmail.com',
  plan: 'plus',
  state: 'signed-in',
  paused: false,
  usage: {
    updatedAt,
    windows: [
      { name: 'five_hour', id: 'five_hour', durationMs: 18_000_000, usedPercent },
      { name: 'seven_day', id: 'seven_day', durationMs: 604_800_000, usedPercent },
    ],
  },
});

function host(id: string, name: string, accounts: AccountHost['accounts']): AccountHost {
  return { id, name, kind: 'remote', online: true, lastSeenAt: NOW, accounts };
}

function ownerHosts(): AccountHost[] {
  return [
    host('m-tw-dev', 'tw-dev', {
      codex: { activeAccountId: 'cx-tw', accounts: [codexOn('cx-tw', NOW, 0)] },
      claude: {
        activeAccountId: 'cc-tw',
        accounts: [
          {
            id: 'cc-tw',
            label: 'xiechimon@outlook.com',
            identity: 'xiechimon@outlook.com',
            plan: 'Ultra',
            state: 'signed-in',
            paused: false,
            usage: {
              updatedAt: NOW,
              windows: [{ name: 'seven_day', id: 'seven_day', usedPercent: 15 }],
            },
          },
        ],
      },
    }),
    host('m-mba', "xmon's MacBook Air", {
      codex: { activeAccountId: 'cx-mba', accounts: [codexOn('cx-mba', NOW - 600_000, 0)] },
      claude: {
        activeAccountId: 'cc-mba',
        accounts: [
          {
            id: 'cc-mba',
            label: 'xiechimon@outlook.com',
            identity: 'xiechimon@outlook.com',
            state: 'signed-out',
            paused: false,
          },
        ],
      },
    }),
  ];
}

function render(vendor: AccountVendor, hosts: AccountHost[]): string {
  const qc = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  return renderToStaticMarkup(
    createElement(I18nProvider, {
      initialLocale: 'zh',
      children: createElement(QueryClientProvider, {
        client: qc,
        children: createElement(MemoryRouter, {
          children: createElement(
            TooltipProvider,
            null,
            createElement(AccountVendorDetail, {
              vendor,
              accountHosts: { hosts, runnerCount: hosts.length },
            }),
          ),
        }),
      }),
    }),
  );
}

const rows = (html: string) =>
  (html.split('data-testid="provider-models"')[0] ?? '')
    .split('data-testid="account-row"')
    .slice(1);
const decode = (html: string) =>
  html.replace(/&#x27;/g, "'").replace(/&amp;/g, '&').replace(/&quot;/g, '"');
const text = (html: string | undefined) =>
  decode((html ?? '').replace(/^[^>]*>/, '').replace(/<[^>]*(>|$)/g, ' '))
    .replace(/\s+/g, ' ')
    .trim();
const all = (html: string | undefined, testId: string) =>
  [...(html ?? '').matchAll(new RegExp(`data-testid="${testId}"[^>]*>([^<]*)<`, 'g'))].map(
    (match) => decode(match[1] ?? '').trim(),
  );
const count = (html: string | undefined, testId: string) =>
  (html ?? '').split(`data-testid="${testId}"`).length - 1;
const currentLabel = (html: string | undefined) => all(html, 'account-current').join(' | ');
const hostIds = (html: string | undefined) =>
  [...(html ?? '').matchAll(/data-testid="account-host" data-host-id="([^"]+)"/g)].map(
    (match) => match[1],
  );

describe('a subscription account signed in on several runners', () => {
  test('two runners with the same Codex identity render one row with its quota once', () => {
    const root = render('codex', ownerHosts());
    expect(rows(root)).toHaveLength(1);
    const row = rows(root)[0];
    expect(all(row, 'account-name')).toEqual(['xmon345@gmail.com']);
    expect(count(row, 'account-usage-window')).toBe(2);
    expect(all(row, 'account-tag')).toEqual([]);
    expect(hostIds(row)).toEqual(['m-tw-dev', 'm-mba']);
    expect(text(row)).toContain('MacBook Air');
    expect(text(row)).not.toContain("xmon's");
    expect(text(/data-testid="provider-kind"[^>]*>(.*?)<\/span><\/span>/.exec(root)?.[1])).toBe('已在 2 台执行机上登录');
  });

  test('a runner that needs sign-in shows as a quiet line under the one row', () => {
    const root = render('claude', ownerHosts());
    expect(rows(root)).toHaveLength(1);
    const row = rows(root)[0];
    const lines = (row ?? '').split('data-testid="account-place-line"').slice(1);
    expect(lines).toHaveLength(1);
    expect(lines[0]).toMatch(/^ data-host-id="m-mba"/);
    const [line, syncEntry] = (lines[0] ?? '').split('data-testid="account-sync-open"');
    expect(text(line)).toBe('MacBook Air 需要登录 · 重新登录');
    expect(text(syncEntry)).toBe('同步到所有执行机');
    expect(count(lines[0], 'account-relogin')).toBe(1);
    expect(all(row, 'account-tag')).toEqual([]);
    expect(hostIds(row)).toEqual(['m-tw-dev', 'm-mba']);
    expect(count(row, 'account-usage-window')).toBe(1);
  });

  const other = (state: MachineAccountEntry['state'] = 'signed-in'): MachineAccountEntry => ({
    id: 'cx-other',
    label: 'other@example.com',
    identity: 'other@example.com',
    state,
    paused: false,
  });

  test('当前使用 names the runners an account is current on when it is not current everywhere', () => {
    const hosts = ownerHosts();
    for (const runner of hosts) runner.accounts.codex?.accounts.push(other());
    const mba = hosts[1]?.accounts.codex;
    if (mba !== undefined) mba.activeAccountId = 'cx-other';
    const root = render('codex', hosts);
    expect(rows(root)).toHaveLength(2);
    const shared = rows(root).find((row) => text(row).includes('xmon345@gmail.com'));
    expect(currentLabel(shared)).toBe('tw-dev 当前使用');
    const second = rows(root).find((row) => text(row).includes('other@example.com'));
    expect(currentLabel(second)).toBe('MacBook Air 当前使用');
  });

  test('an account a runner uses stays marked 当前使用 when its quota runs out', () => {
    const hosts = ownerHosts();
    const tw = hosts[0]?.accounts.codex;
    if (tw !== undefined) {
      tw.accounts.push(other());
      const first = tw.accounts[0];
      if (first !== undefined) {
        first.state = 'limited';
        first.limitedUntil = NOW + 86_400_000;
      }
    }
    const root = render('codex', hosts.slice(0, 1));
    const used = rows(root).find((row) => text(row).includes('xmon345@gmail.com'));
    expect(currentLabel(used)).toBe('当前使用');
    expect(currentLabel(rows(root).find((row) => text(row).includes('other@example.com')))).toBe('');
  });

  test('a runner with only one account has nothing to choose, so no row says 当前使用', () => {
    const root = render('codex', ownerHosts());
    expect(count(root, 'account-current')).toBe(0);
  });
});
