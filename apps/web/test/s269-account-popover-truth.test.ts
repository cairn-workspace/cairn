import type { AccountVendor, MachineAccountEntry } from '@cairn/shared';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { MemoryRouter } from 'react-router';
import { describe, expect, test } from 'vitest';
import type { AccountHost } from '../src/api/runner-accounts.js';
import { AccountSwitchGroup } from '../src/components/accounts/account-switch-menu.js';
import { DropdownMenu } from '../src/components/ui/dropdown-menu.js';
import { I18nProvider } from '../src/i18n/provider.js';

const VENDORS: Array<{ vendor: AccountVendor; genericLabel: string; email: string; plan: string; badge: string }> = [
  { vendor: 'antigravity', genericLabel: 'Antigravity', email: 'agy@example.com', plan: 'Google AI Pro', badge: 'Pro' },
  { vendor: 'claude', genericLabel: 'Claude', email: 'claude@example.com', plan: 'Max 5x', badge: 'Max 5x' },
  { vendor: 'codex', genericLabel: 'Codex', email: 'codex@example.com', plan: 'Plus', badge: 'Plus' },
  { vendor: 'devin', genericLabel: 'Devin 订阅', email: 'devin@example.com', plan: 'Teams', badge: 'Teams' },
];

function renderGroup(vendor: AccountVendor, entry: MachineAccountEntry, locale: 'zh' | 'en' = 'zh'): string {
  const qc = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  const host: AccountHost = {
    id: 'host_1',
    name: 'MacBook',
    kind: 'local',
    online: true,
    lastSeenAt: Date.now(),
    accounts: {
      [vendor]: {
        activeAccountId: entry.id,
        accounts: [entry],
      },
    },
  };
  return renderToStaticMarkup(
    createElement(I18nProvider, {
      initialLocale: locale,
      children: createElement(QueryClientProvider, {
        client: qc,
        children: createElement(MemoryRouter, {
          children: createElement(DropdownMenu, {
            open: true,
            children: createElement(AccountSwitchGroup, { host, vendor, leftCaption: true }),
          }),
        }),
      }),
    }),
  );
}

describe('AccountSwitchGroup truth across all subscription vendors', () => {
  for (const v of VENDORS) {
    test(`[${v.vendor}] unreadable quota renders email, plan, and honest unavailable label`, () => {
      const zhHtml = renderGroup(v.vendor, {
        id: `acct_${v.vendor}_1`,
        label: v.genericLabel,
        identity: v.email,
        plan: v.plan,
        state: 'signed-in',
        paused: false,
      });
      expect(zhHtml).toContain(v.email);
      expect(zhHtml).toMatch(new RegExp(`data-testid="account-plan"[^>]*>${v.badge}<`));
      if (v.vendor === 'devin') expect(zhHtml).not.toContain('未获取配额');
      else expect(zhHtml).toContain('未获取配额');
      expect(zhHtml).not.toContain('剩 0%');

      const enHtml = renderGroup(
        v.vendor,
        {
          id: `acct_${v.vendor}_en`,
          label: v.genericLabel,
          identity: v.email,
          plan: v.plan,
          state: 'signed-in',
          paused: false,
        },
        'en',
      );
      expect(enHtml).toContain(v.email);
      if (v.vendor === 'devin') expect(enHtml).not.toContain('Quota unavailable');
      else expect(enHtml).toContain('Quota unavailable');
    });

    test(`[${v.vendor}] populated quota renders email, plan, and real remaining percentage`, () => {
      const html = renderGroup(v.vendor, {
        id: `acct_${v.vendor}_2`,
        label: v.genericLabel,
        identity: v.email,
        plan: v.plan,
        state: 'signed-in',
        paused: false,
        usage: {
          windows: [{ name: 'five_hour', id: 'five_hour', usedPercent: 30 }],
          updatedAt: Date.now(),
        },
      });
      expect(html).toContain(v.email);
      expect(html).toMatch(new RegExp(`data-testid="account-plan"[^>]*>${v.badge}<`));
      expect(html).toContain('剩 70%');
      expect(html).not.toContain('未获取配额');
    });
  }
});
