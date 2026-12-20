import {
  ACCOUNT_VENDOR_NAMES,
  ACCOUNT_VENDORS,
  type AccountVendor,
  type MachineAccountEntry,
  type ProviderRecord,
  type SubscriptionModelsRecord,
} from '@cairn/shared';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { createElement, type ReactNode } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { MemoryRouter } from 'react-router';
import { afterEach, describe, expect, test, vi } from 'vitest';
import * as liveData from '../src/api/provider.js';
import type { AccountHost } from '../src/api/runner-accounts.js';
import { HostAccountsMenu } from '../src/components/accounts/account-switch-menu.js';
import { AccountVendorDetail } from '../src/components/accounts/accounts-vendor-panel.js';
import { DropdownMenu } from '../src/components/ui/dropdown-menu.js';
import { TooltipProvider } from '../src/components/ui/tooltip.js';
import { I18nProvider } from '../src/i18n/provider.js';
import { TeamProviderEditor } from '../src/resources/provider-editors.js';
import { stripHtmlTags } from './strip-html-tags.js';

afterEach(() => vi.restoreAllMocks());

const TEAM = 't-panes';
const NOW = Date.UTC(2026, 11, 19, 12, 0);

const NAMED = [
  { id: 'gpt-6.3-astra', name: 'GPT-6.3-Astra' },
  { id: 'gemini-pro-orchestrator-neon', name: 'Orchestrator (Neon)' },
  { id: '9', name: 'Auto' },
  { id: 'person-kimi-k3-1-pro-highspeed-261111', name: 'Kimi K3.1 Pro 高速' },
];
const NAMELESS = [
  { id: 'bare-upstream-id', name: '' },
  { id: 'same-as-id', name: 'same-as-id' },
];

const RUNNER_UUID = 'dc9a1fbd-8ea0-42bd-bcd0-80fa1b7b030d';
const OTHER_UUID = '0f3c2b1a-1111-4222-8333-944444444444';

function shell(client: QueryClient, children: ReactNode): string {
  return renderToStaticMarkup(
    createElement(I18nProvider, {
      initialLocale: 'zh',
      children: createElement(QueryClientProvider, {
        client,
        children: createElement(MemoryRouter, {
          children: createElement(TooltipProvider, null, children),
        }),
      }),
    }),
  );
}

function liveClient(): QueryClient {
  vi.spyOn(liveData, 'useLiveData').mockReturnValue({
    live: true,
    teamId: TEAM,
    userName: 'Test user',
    user: { displayName: 'Test user', avatarUrl: null },
    instanceQuery: undefined,
  });
  return new QueryClient({ defaultOptions: { queries: { retry: false, gcTime: Infinity } } });
}

const account = (id: string, label: string, over: Partial<MachineAccountEntry> = {}) =>
  ({ id, label, state: 'signed-in', paused: false, ...over }) as MachineAccountEntry;

function host(id: string, name: string, accounts: AccountHost['accounts']): AccountHost {
  return {
    id,
    name,
    kind: 'remote',
    online: true,
    lastSeenAt: NOW,
    accounts,
    capabilities: { osPlatform: 'linux' } as AccountHost['capabilities'],
  };
}

const pane = (client: QueryClient, vendor: AccountVendor, hosts: AccountHost[]) =>
  shell(
    client,
    createElement(AccountVendorDetail, {
      vendor,
      accountHosts: { hosts, runnerCount: hosts.length },
    }),
  );

const runnerMenu = (client: QueryClient, row: AccountHost) =>
  shell(
    client,
    createElement(DropdownMenu, { open: true }, createElement(HostAccountsMenu, { host: row })),
  );

function modelRows(html: string): Map<string, string> {
  const section = html.slice(html.indexOf('data-testid="provider-models"'));
  return new Map(
    section
      .split('data-testid="provider-model"')
      .slice(1)
      .map((chunk) => [/data-model-id="([^"]*)"/.exec(chunk)?.[1] ?? '', chunk] as const),
  );
}

function expectNamesOverIds(html: string, where: string) {
  const rows = modelRows(html);
  expect([...rows.keys()].sort(), where).toEqual([...NAMED, ...NAMELESS].map((m) => m.id).sort());
  for (const model of NAMED) {
    const row = rows.get(model.id) ?? '';
    expect(stripHtmlTags(row), `${where} ${model.id}`).toContain(model.name);
    expect(row, `${where} ${model.id} shows its id`).not.toMatch(
      new RegExp(`<code[^>]*>${model.id.replace(/[.()]/g, '\\$&')}</code>`),
    );
  }
  for (const model of NAMELESS) {
    expect(rows.get(model.id) ?? '', `${where} ${model.id}`).toMatch(
      new RegExp(`<code[^>]*>${model.id}</code>`),
    );
  }
}

const subscriptionRecord = (vendor: AccountVendor): SubscriptionModelsRecord => ({
  vendor,
  models: [...NAMED, ...NAMELESS],
  chosen: true,
  missing: [],
  hosts: ['tw-dev'],
  testable: true,
  updatedAt: NOW,
});

const OPENCODE_GO: ProviderRecord = {
  kind: 'custom',
  providerId: 'opencode-go',
  id: 'p-opencode-go',
  label: 'OpenCode Go',
  accountName: null,
  baseUrl: 'https://opencode.ai/inference/go/openai/v1',
  api: 'openai-completions',
  authHeader: false,
  compat: {},
  configurationFingerprint: 'a'.repeat(32),
  models: [...NAMED, ...NAMELESS],
  createdBy: 'owner',
  createdAt: NOW,
  updatedAt: NOW,
} as ProviderRecord;

const keyEditor = (client: QueryClient, record: ProviderRecord) =>
  shell(
    client,
    createElement(TeamProviderEditor, {
      record,
      deadModels: new Set<string>(),
      actions: { patch: () => Promise.resolve(record), remove: () => Promise.resolve() },
    }),
  );

describe('a model row shows the name the picker shows, and its id only when it has no name', () => {
  test.each(ACCOUNT_VENDORS)('subscription %s', (vendor) => {
    const client = liveClient();
    client.setQueryData(['subscription-models', TEAM, vendor], subscriptionRecord(vendor));
    const hosts = [host('m-tw', 'tw-dev', { [vendor]: { activeAccountId: null, accounts: [] } })];
    expectNamesOverIds(pane(client, vendor, hosts), vendor);
  });

  test('an API key', () => {
    expectNamesOverIds(keyEditor(liveClient(), OPENCODE_GO), 'OpenCode Go');
  });

  test('豆包 models keep the family marks its own pane gave them', () => {
    const client = liveClient();
    client.setQueryData(['subscription-models', TEAM, 'doubao'], subscriptionRecord('doubao'));
    const hosts = [host('m-mba', 'MacBook Air', { doubao: { activeAccountId: null, accounts: [] } })];
    const families = new Map(
      [...pane(client, 'doubao', hosts).matchAll(/data-model-id="([^"]+)"[\s\S]*?data-model-family="([^"]+)"/g)].map(
        (match) => [match[1], match[2]],
      ),
    );
    expect(families.get('9')).toBe('doubao');
    expect(families.get('person-kimi-k3-1-pro-highspeed-261111')).toBe('moonshot');
  });
});

describe('a runner-minted account id is never shown, on any vendor', () => {
  const hostsFor = (vendor: AccountVendor) => [
    host('m-tw', 'tw-dev', {
      [vendor]: {
        activeAccountId: 'a-mail',
        accounts: [
          account('a-mail', 'owner@example.com', { identity: `ID ${RUNNER_UUID}`, plan: 'plus' }),
          account('a-bare', ACCOUNT_VENDOR_NAMES[vendor], { identity: `ID ${OTHER_UUID}` }),
          account('a-id-label', `ID ${OTHER_UUID}`),
        ],
      },
    }),
  ];

  test.each(ACCOUNT_VENDORS)('%s: Settings and the runner menu', (vendor) => {
    const client = liveClient();
    const hosts = hostsFor(vendor);
    for (const [where, html] of [
      ['Settings', pane(client, vendor, hosts)],
      ['runner menu', runnerMenu(client, hosts[0] as AccountHost)],
    ] as const) {
      const text = stripHtmlTags(html);
      expect(text, `${vendor} ${where}`).not.toContain(RUNNER_UUID);
      expect(text, `${vendor} ${where}`).not.toContain(OTHER_UUID);
      expect(text, `${vendor} ${where}`).toContain('owner@example.com');
      expect(text, `${vendor} ${where}`).toContain(`${ACCOUNT_VENDOR_NAMES[vendor]} 账号`);
    }
  });

  test('an account known only by a short number keeps 「ID …」 as its name', () => {
    const client = liveClient();
    const hosts = [
      host('m-mba', 'MacBook Air', {
        doubao: {
          activeAccountId: 'db',
          accounts: [account('db', '豆包', { identity: 'ID 1014187177031284' })],
        },
      }),
    ];
    const names = [
      ...pane(client, 'doubao', hosts).matchAll(/data-testid="account-name"[^>]*>([^<]*)</g),
    ].map((match) => match[1]);
    expect(names).toEqual(['ID 1014187177031284']);
  });
});

describe('OpenCode Go reads like every other subscription', () => {
  test('its head says where the key lives, and its key row has the handle and menu an account row has', () => {
    const html = keyEditor(liveClient(), OPENCODE_GO);
    const head = html.slice(0, html.indexOf('data-testid="provider-connection"'));
    expect(stripHtmlTags(head)).toContain('API key 保存在服务器上');
    expect(stripHtmlTags(head)).not.toContain('订阅');
    expect(head).not.toContain('data-testid="provider-more-actions"');
    const row = html.slice(
      html.indexOf('data-testid="provider-key-row"'),
      html.indexOf('data-testid="provider-models"'),
    );
    expect(row).toContain('data-testid="account-drag-grip"');
    expect(row).toContain('data-testid="provider-more-actions"');
  });
});
