import type { AccountVendor, MachineAccountEntry } from '@cairn/shared';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { MemoryRouter } from 'react-router';
import { describe, expect, test } from 'vitest';
import type { AccountHost } from '../src/api/runner-accounts.js';
import {
  AccountSwitchGroup,
  hostSummary,
} from '../src/components/accounts/account-switch-menu.js';
import { headlineWindow } from '../src/components/accounts/account-vendors.js';
import { DropdownMenu } from '../src/components/ui/dropdown-menu.js';
import { I18nProvider } from '../src/i18n/provider.js';
import { type TFunc, translate } from '../src/i18n/translate.js';

const zhT: TFunc = (key, vars) => translate('zh', {}, key, vars);

const gemini = { kind: 'models' as const, name: 'Gemini Models' };
const claudeGpt = { kind: 'models' as const, name: 'Claude and GPT models' };

const antigravityWithSpentPool: MachineAccountEntry = {
  id: 'acct_agy',
  label: 'Antigravity',
  identity: 'alice.dev@example.com',
  plan: 'Google AI Ultra',
  state: 'signed-in',
  paused: false,
  usage: {
    updatedAt: Date.now(),
    windows: [
      { id: 'gemini-weekly', name: 'gemini-weekly', durationMs: 604_800_000, scope: gemini, usedPercent: 47.5 },
      { id: 'gemini-5h', name: 'gemini-5h', durationMs: 18_000_000, scope: gemini, usedPercent: 34.5 },
      { id: '3p-weekly', name: '3p-weekly', durationMs: 604_800_000, scope: claudeGpt, usedPercent: 100 },
      { id: '3p-5h', name: '3p-5h', durationMs: 18_000_000, scope: claudeGpt, usedPercent: 0 },
    ],
  },
};

function hostWith(vendor: AccountVendor, entry: MachineAccountEntry): AccountHost {
  return {
    id: 'host_1',
    name: 'tw-dev',
    kind: 'local',
    online: true,
    lastSeenAt: Date.now(),
    accounts: { [vendor]: { activeAccountId: entry.id, accounts: [entry] } },
  };
}

function renderPopoverRow(vendor: AccountVendor, entry: MachineAccountEntry): string {
  const qc = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  return renderToStaticMarkup(
    createElement(I18nProvider, {
      initialLocale: 'zh',
      children: createElement(QueryClientProvider, {
        client: qc,
        children: createElement(MemoryRouter, {
          children: createElement(DropdownMenu, {
            open: true,
            children: createElement(AccountSwitchGroup, {
              host: hostWith(vendor, entry),
              vendor,
              leftCaption: true,
            }),
          }),
        }),
      }),
    }),
  );
}

describe('account popover shows every quota window', () => {
  test('an Antigravity row lists all four windows, its own pool first', () => {
    const html = renderPopoverRow('antigravity', antigravityWithSpentPool);
    const windows = html.match(/data-testid="account-usage-window"/g) ?? [];
    expect(windows).toHaveLength(4);
    const order = ['Gemini · 每周', 'Gemini · 5 小时', 'Claude / GPT · 每周', 'Claude / GPT · 5 小时'].map(
      (label) => html.indexOf(label),
    );
    expect(order.every((at) => at >= 0)).toBe(true);
    expect([...order].sort((a, b) => a - b)).toEqual(order);
    expect(html).toContain('剩 53%');
    expect(html).toContain('剩 0%');
  });

  test('a signed-in Antigravity account with no reading still says quota is unavailable', () => {
    const { usage: _usage, ...bare } = antigravityWithSpentPool;
    expect(renderPopoverRow('antigravity', bare)).toContain('未获取配额');
  });

  test('Devin has no quota to fetch, so its row claims no failure', () => {
    const html = renderPopoverRow('devin', {
      id: 'acct_devin',
      label: 'alice@example.com',
      plan: 'Free',
      state: 'signed-in',
      paused: false,
    });
    expect(html).toContain('alice@example.com');
    expect(html).not.toContain('未获取配额');
  });
});

describe('a spent secondary pool is never the vendor headline', () => {
  test('headline is the tightest window of the account’s own pool', () => {
    expect(headlineWindow(antigravityWithSpentPool)?.id).toBe('gemini-weekly');
  });

  test('a vendor with only a scoped window still has a headline', () => {
    const onlyFable: MachineAccountEntry = {
      id: 'acct_c',
      label: 'Claude',
      state: 'signed-in',
      paused: false,
      usage: {
        updatedAt: 1,
        windows: [{ id: 'model_scoped:Fable', name: 'model_scoped:Fable', scope: { kind: 'model', name: 'Fable' }, usedPercent: 10 }],
      },
    };
    expect(headlineWindow(onlyFable)?.usedPercent).toBe(10);
  });

  test('the machine line reports Gemini’s 53% left and names the spent Claude / GPT pool apart', () => {
    const line = hostSummary(hostWith('antigravity', antigravityWithSpentPool), zhT, Date.now());
    expect(line).toBe('Antigravity 剩 53%，Claude / GPT 用完');
    expect(line).not.toContain('剩 0%');
  });
});
