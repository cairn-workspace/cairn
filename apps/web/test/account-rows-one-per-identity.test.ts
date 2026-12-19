import {
  ACCOUNT_VENDORS,
  type AccountVendor,
  accountIdentityKey,
  accountNeedsSignIn,
  type MachineAccountEntry,
  type MachineAccountsCapabilities,
} from '@cairn/shared';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { createElement, type ReactNode } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { MemoryRouter } from 'react-router';
import { describe, expect, test } from 'vitest';
import type { AccountHost } from '../src/api/runner-accounts.js';
import { HostAccountsMenu } from '../src/components/accounts/account-switch-menu.js';
import { AccountVendorDetail } from '../src/components/accounts/accounts-vendor-panel.js';
import { DropdownMenu } from '../src/components/ui/dropdown-menu.js';
import { TooltipProvider } from '../src/components/ui/tooltip.js';
import { I18nProvider } from '../src/i18n/provider.js';

const NOW = Date.UTC(2026, 11, 19, 12, 0);

type Runtimes = NonNullable<NonNullable<AccountHost['capabilities']>['runtimes']>;

const account = (id: string, who: string | null, over: Partial<MachineAccountEntry> = {}) =>
  ({
    id,
    label: who ?? 'Devin 订阅',
    ...(who === null ? {} : { identity: who }),
    state: 'signed-in',
    paused: false,
    ...over,
  }) as MachineAccountEntry;

const slot = (...accounts: MachineAccountEntry[]) => ({
  activeAccountId: accounts[0]?.id ?? null,
  accounts,
});

const runtimes = (installed: readonly string[], missing: readonly string[]): Runtimes =>
  [
    ...installed.map((runtime) => ({ runtime, installState: 'available' })),
    ...missing.map((runtime) => ({ runtime, installState: 'not_found' })),
  ] as Runtimes;

function host(
  id: string,
  name: string,
  accounts: MachineAccountsCapabilities,
  installed: readonly string[],
  missing: readonly string[],
): AccountHost {
  return {
    id,
    name,
    kind: 'remote',
    online: true,
    lastSeenAt: NOW,
    accounts,
    capabilities: { runtimes: runtimes(installed, missing) } as AccountHost['capabilities'],
  };
}

const EVERY = ['claude', 'codex', 'devin', 'opencode', 'antigravity', 'codebuddy'];

function fleetWhoseMiniLacksTheClis(): AccountHost[] {
  return [
    host(
      'm-mini',
      'mac-mini.local',
      {
        claude: slot(),
        codex: slot(),
        devin: slot(),
        opencode: slot(),
        antigravity: slot(account('ag-mini', 'owner.mini@example.com')),
        codebuddy: slot(),
      },
      ['antigravity'],
      ['claude', 'codex', 'devin', 'opencode', 'codebuddy'],
    ),
    host(
      'm-tw',
      'tw-dev',
      {
        claude: slot(account('cc-tw', 'owner@example.com')),
        codex: slot(account('cx-tw', 'owner@example.com')),
        devin: slot(account('dv-tw', null)),
        opencode: slot(account('oc-tw', 'owner@example.com')),
        antigravity: slot(account('ag-tw', 'owner.tw@example.com', { state: 'limited' })),
        codebuddy: slot(account('cb-tw', 'u-1234', { label: 'xmon' })),
      },
      EVERY,
      [],
    ),
    host(
      'm-mba',
      'MacBook Air',
      {
        claude: slot(),
        codex: slot(account('cx-mba', 'Owner@Example.com')),
        devin: slot(account('dv-mba', null)),
        opencode: slot(account('oc-mba', 'owner@example.com')),
        antigravity: slot(account('ag-mba', 'owner.mba@example.com')),
        codebuddy: slot(account('cb-mba', 'u-1234', { label: 'xmon', state: 'unknown' })),
      },
      EVERY,
      [],
    ),
  ];
}

function openCodeOnEveryRunner(): AccountHost[] {
  return fleetWhoseMiniLacksTheClis().map((row) =>
    row.id !== 'm-mini'
      ? row
      : {
          ...row,
          accounts: { ...row.accounts, opencode: slot(account('oc-mini', 'owner@example.com')) },
          capabilities: { runtimes: runtimes(['antigravity', 'opencode'], ['claude', 'codex']) },
        },
  ) as AccountHost[];
}

function shell(children: ReactNode): string {
  const qc = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  return renderToStaticMarkup(
    createElement(I18nProvider, {
      initialLocale: 'zh',
      children: createElement(QueryClientProvider, {
        client: qc,
        children: createElement(MemoryRouter, {
          children: createElement(TooltipProvider, null, children),
        }),
      }),
    }),
  );
}

const settingsPane = (vendor: AccountVendor, hosts: AccountHost[]) =>
  shell(
    createElement(AccountVendorDetail, {
      vendor,
      accountHosts: { hosts, runnerCount: hosts.length },
    }),
  );

const runnerMenu = (row: AccountHost) =>
  shell(
    createElement(DropdownMenu, { open: true }, createElement(HostAccountsMenu, { host: row })),
  );

const rowsOf = (html: string, testId: string) =>
  (html.split('data-testid="provider-models"')[0] ?? '').split(`data-testid="${testId}"`).slice(1);

const accountIdOf = (row: string) => /data-account-id="([^"]+)"/.exec(row)?.[1];

function entryOf(hosts: readonly AccountHost[], vendor: AccountVendor, id: string | undefined) {
  for (const row of hosts) {
    const found = row.accounts[vendor]?.accounts.find((entry) => entry.id === id);
    if (found !== undefined) return found;
  }
  return undefined;
}

const keysOf = (hosts: readonly AccountHost[], vendor: AccountVendor, rows: readonly string[]) =>
  rows.map((row) => {
    const entry = entryOf(hosts, vendor, accountIdOf(row));
    return entry === undefined ? `missing:${accountIdOf(row)}` : accountIdentityKey(entry);
  });

const installed = (row: AccountHost, vendor: AccountVendor) => {
  const runtime = row.capabilities?.runtimes?.find((entry) => entry.runtime === vendor);
  return row.accounts[vendor] !== undefined && (runtime === undefined || runtime.installState === 'available');
};

const runnerWouldGainAccount = (hosts: readonly AccountHost[], vendor: AccountVendor, key: string) =>
  hosts.some((row) => {
    if (!row.online || !installed(row, vendor)) return false;
    const held = row.accounts[vendor]?.accounts.find((entry) => accountIdentityKey(entry) === key);
    return held === undefined || accountNeedsSignIn(held);
  });

const shownVendors = (hosts: readonly AccountHost[]) =>
  ACCOUNT_VENDORS.filter((vendor) =>
    hosts.some((row) => (row.accounts[vendor]?.accounts.length ?? 0) > 0),
  );

describe.each([
  ['the production fleet', fleetWhoseMiniLacksTheClis],
  ['OpenCode on every runner', openCodeOnEveryRunner],
])('%s: one row per account, and one sync action only where it adds a runner', (_, hostsOf) => {
  const hosts = hostsOf();

  test.each(shownVendors(hosts))('Settings › %s', (vendor) => {
    const rows = rowsOf(settingsPane(vendor, hosts), 'account-row');
    const keys = keysOf(hosts, vendor, rows);
    expect(keys.filter((key, index) => keys.indexOf(key) !== index), 'two rows, one identity').toEqual([]);
    const expected = new Set(
      hosts.flatMap((row) => (row.accounts[vendor]?.accounts ?? []).map(accountIdentityKey)),
    );
    expect(new Set(keys), 'every identity has its row').toEqual(expected);
    expect(rows.filter((row) => row.includes('data-testid="account-sync-open"')), 'a row of its own sync').toEqual([]);
    const head = settingsPane(vendor, hosts).split('data-testid="provider-models"')[0] ?? '';
    expect(head.split('data-testid="account-sync-open"').length - 1, `${vendor}: one 同步账号`).toBe(
      keys.some((key) => runnerWouldGainAccount(hosts, vendor, key)) ? 1 : 0,
    );
  });

  test.each(hosts.map((row) => [row.name, row] as const))('runner menu › %s', (_, row) => {
    const html = runnerMenu(row);
    for (const vendor of shownVendors([row])) {
      const group = html.split(`data-testid="account-switch-group" data-vendor="${vendor}"`)[1] ?? '';
      const items = group.split('data-testid="account-switch-group"')[0]?.split('data-testid="account-switch-item"').slice(1) ?? [];
      const ids = items.map((item) => /data-account-id="([^"]+)"/.exec(item)?.[1]);
      const keys = ids.map((id) => accountIdentityKey(entryOf([row], vendor, id) ?? account(`missing:${id}`, null)));
      expect(keys.filter((key, index) => keys.indexOf(key) !== index), `${row.name} ${vendor}`).toEqual([]);
      expect(new Set(keys)).toEqual(new Set((row.accounts[vendor]?.accounts ?? []).map(accountIdentityKey)));
    }
  });
});

test('the same login reported twice by one runner is one row in its menu and in Settings', () => {
  const hosts = fleetWhoseMiniLacksTheClis().map((row) =>
    row.id !== 'm-tw'
      ? row
      : {
          ...row,
          accounts: {
            ...row.accounts,
            codex: slot(account('cx-tw', 'owner@example.com'), account('cx-tw-copy', 'owner@example.com')),
          },
        },
  ) as AccountHost[];
  expect(rowsOf(settingsPane('codex', hosts), 'account-row')).toHaveLength(1);
  const tw = hosts.find((row) => row.id === 'm-tw') as AccountHost;
  const group = runnerMenu(tw).split('data-testid="account-switch-group" data-vendor="codex"')[1] ?? '';
  expect(group.split('data-testid="account-switch-group"')[0]?.split('data-testid="account-switch-item"').length).toBe(2);
});
