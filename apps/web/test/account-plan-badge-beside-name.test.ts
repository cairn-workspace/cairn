import {
  ACCOUNT_VENDORS,
  type AccountVendor,
  type MachineAccountEntry,
  type MachineAccountsCapabilities,
} from '@cairn/shared';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { createElement, type ReactNode } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { MemoryRouter } from 'react-router';
import { describe, expect, test } from 'vitest';
import type { AccountHost } from '../src/api/runner-accounts.js';
import { AccountLine, AccountTitle } from '../src/components/accounts/account-row.js';
import { HostAccountsMenu } from '../src/components/accounts/account-switch-menu.js';
import {
  AccountSyncOfferItems,
  accountSyncOffers,
} from '../src/components/accounts/account-sync-dialog.js';
import { AccountVendorDetail } from '../src/components/accounts/accounts-vendor-panel.js';
import { DropdownMenu } from '../src/components/ui/dropdown-menu.js';
import { TooltipProvider } from '../src/components/ui/tooltip.js';
import { I18nProvider } from '../src/i18n/provider.js';

const NOW = Date.UTC(2026, 11, 20, 3, 0);

const PLAN: Record<AccountVendor, string> = {
  claude: 'max',
  codex: 'plus',
  devin: 'Pro',
  opencode: 'Console',
  antigravity: 'Google AI Ultra',
  codebuddy: 'Pro',
  xai: 'SuperGrok',
  copilot: 'GitHub Copilot Pro',
  doubao: 'Pro',
};

const account = (vendor: AccountVendor, who: string): MachineAccountEntry =>
  ({
    id: `${vendor}-${who}`,
    label: `${who}@example.com`,
    identity: `${who}@example.com`,
    plan: PLAN[vendor],
    state: 'signed-in',
    paused: false,
  }) as MachineAccountEntry;

function host(id: string, name: string, who: string): AccountHost {
  const accounts = Object.fromEntries(
    ACCOUNT_VENDORS.map((vendor) => {
      const entry = account(vendor, who);
      return [vendor, { activeAccountId: entry.id, accounts: [entry] }];
    }),
  ) as MachineAccountsCapabilities;
  return {
    id,
    name,
    kind: 'remote',
    online: true,
    lastSeenAt: NOW,
    accounts,
    capabilities: {
      runtimes: ACCOUNT_VENDORS.map((runtime) => ({ runtime, installState: 'available' })),
    } as AccountHost['capabilities'],
  };
}

const HOSTS = [host('m-tw', 'tw-dev', 'owner.tw'), host('m-mba', 'MacBook Air', 'owner.mba')];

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

const inMenu = (children: ReactNode) => shell(createElement(DropdownMenu, { open: true }, children));

const CONTEXTS: ReadonlyArray<readonly [string, (vendor: AccountVendor) => string]> = [
  [
    'Settings › 模型 › 服务商',
    (vendor) =>
      shell(
        createElement(AccountVendorDetail, {
          vendor,
          accountHosts: { hosts: HOSTS, runnerCount: HOSTS.length },
        }),
      ),
  ],
  [
    'the runner menu',
    () =>
      shell(
        createElement(DropdownMenu, { open: true }, createElement(HostAccountsMenu, { host: HOSTS[0] as AccountHost })),
      ),
  ],
  [
    'the sign-in result',
    (vendor) => shell(createElement(AccountLine, { vendor, account: account(vendor, 'owner.tw') })),
  ],
  [
    'the sync dialog',
    (vendor) => shell(createElement(AccountTitle, { vendor, account: account(vendor, 'owner.tw') })),
  ],
  [
    'the 同步账号 menu',
    (vendor) =>
      inMenu(
        createElement(AccountSyncOfferItems, {
          offers: accountSyncOffers(vendor, HOSTS, []),
          hosts: HOSTS,
        }),
      ),
  ],
];

const OPEN_TAG = /<[a-z]+\b[^>]*>/g;
const NAME_THEN_TAG = /<span\b[^>]*data-testid="account-name"[^>]*>[^<]*<\/span>(<[a-z]+\b[^>]*>)/g;

function planTags(html: string): string[] {
  return (html.match(OPEN_TAG) ?? []).filter((tag) => tag.includes('data-testid="account-plan"'));
}

function tagsRightAfterNames(html: string): string[] {
  return [...html.matchAll(NAME_THEN_TAG)].map((match) => match[1] as string);
}

describe.each(CONTEXTS)('%s: the plan is the shared Badge right after the name', (_, render) => {
  test.each(ACCOUNT_VENDORS)('%s', (vendor) => {
    const html = render(vendor);
    const plans = planTags(html);
    expect(plans.length, 'a plan renders').toBeGreaterThan(0);
    for (const tag of plans) expect(tag, 'the plan is the shared Badge').toContain('data-slot="badge"');
    const afterNames = tagsRightAfterNames(html).filter((tag) => tag.includes('data-testid="account-plan"'));
    expect(afterNames.length, 'every plan sits right after its name').toBe(plans.length);
  });
});

const ANTIGRAVITY_STATES: AccountHost[] = [
  {
    ...host('m-tw', 'tw-dev', 'owner.tw'),
    accounts: {
      antigravity: {
        activeAccountId: 'antigravity-owner.tw',
        accounts: [
          {
            ...account('antigravity', 'owner.tw'),
            state: 'limited',
            limitedUntil: Date.now() + 3 * 3_600_000,
          },
        ],
      },
    } as MachineAccountsCapabilities,
  },
  {
    ...host('m-mba', 'MacBook Air', 'owner.mba'),
    accounts: {
      antigravity: {
        activeAccountId: 'antigravity-owner.mba',
        accounts: [{ ...account('antigravity', 'owner.mba'), state: 'unknown' }],
      },
    } as MachineAccountsCapabilities,
  },
];

const rowOf = (html: string, accountId: string) =>
  html.split('data-testid="account-row"').find((row) => row.includes(`data-account-id="${accountId}"`)) ?? '';

describe('a state word sits where it did before the shared row', () => {
  const pane = shell(
    createElement(AccountVendorDetail, {
      vendor: 'antigravity',
      accountHosts: { hosts: ANTIGRAVITY_STATES, runnerCount: 2 },
    }),
  );

  test('Settings: 额度用完 follows the name with when it comes back, and its quota still shows', () => {
    const row = rowOf(pane, 'antigravity-owner.tw');
    const at = row.search(/>额度用完 · [^<]* 恢复</);
    expect(at).toBeGreaterThan(-1);
    expect(at).toBeLessThan(row.indexOf('data-testid="account-hosts"'));
    expect(row).toContain('data-testid="account-usage"');
  });

  test('Settings: 未检查 sits on the runner line, where the quota would be', () => {
    const row = rowOf(pane, 'antigravity-owner.mba');
    expect(row.indexOf('>未检查<')).toBeGreaterThan(row.indexOf('data-testid="account-hosts"'));
  });

  test('the runner menu: 额度用完 closes the name line and takes the quota’s place', () => {
    const menu = shell(
      createElement(
        DropdownMenu,
        { open: true },
        createElement(HostAccountsMenu, { host: ANTIGRAVITY_STATES[0] as AccountHost }),
      ),
    );
    expect(menu).toMatch(/>额度用完 · [^<恢]*</);
    expect(menu).not.toContain('恢复');
    expect(menu).not.toContain('data-testid="account-usage"');
  });
});
