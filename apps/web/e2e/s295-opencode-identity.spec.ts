import { mkdirSync } from 'node:fs';
import { expect, test } from '@playwright/test';
import { accountsServer, mountAccounts, NOW, OMARCHY } from './runner-accounts-fixture';

const SHOTS_DIR = process.env.S295_SHOTS_DIR ?? '';

function makeServer(mode: 'before' | 'after') {
  const machine = structuredClone(OMARCHY) as typeof OMARCHY & {
    capabilities: {
      accounts: NonNullable<typeof OMARCHY.capabilities>['accounts'];
      runtimes: Array<{
        runtime: string;
        installState: string;
        version?: string;
        authState: string;
        accountLabel?: string;
        models?: Array<{ id: string; name: string }>;
      }>;
    };
  };
  machine.name = 'tw-dev';
  machine.hostname = 'tw-dev.tail';
  machine.capabilities = {
    ...machine.capabilities,
    accounts: {
      ...machine.capabilities?.accounts,
      opencode: {
        activeAccountId: 'acct_51fba595fed1',
        accounts: [
          mode === 'before'
            ? {
                id: 'acct_51fba595fed1',
                label: 'Default',
                identity: 'Default',
                state: 'signed-in',
                paused: false,
              }
            : {
                id: 'acct_51fba595fed1',
                label: 'alice@example.com',
                identity: 'alice@example.com',
                plan: 'OpenCode Console',
                state: 'signed-in',
                paused: false,
              },
        ],
      },
    },
    runtimes: [
      {
        runtime: 'opencode',
        installState: 'available',
        version: 'opencode v2.4.1',
        authState: mode === 'before' ? 'unsupported' : 'logged_in',
        ...(mode === 'after' ? { accountLabel: 'alice@example.com' } : {}),
        models: [{ id: 'opencode/big-pickle', name: 'Big Pickle' }],
      },
    ],
  };
  return accountsServer({ machines: [machine] });
}

test.use({ timezoneId: 'Asia/Shanghai' });

for (const theme of ['light', 'dark'] as const) {
  for (const viewport of [
    { name: 'desktop', width: 1440, height: 900 },
    { name: 'minimum', width: 800, height: 900 },
  ] as const) {
    test(`OpenCode shows real email identity and runtime authState (${theme}, ${viewport.name})`, async ({
      page,
    }) => {
      await page.setViewportSize({ width: viewport.width, height: viewport.height });
      await page.addInitScript((t) => {
        localStorage.setItem('cairn-theme', t);
        localStorage.setItem('cairn.locale', 'zh');
      }, theme);

      if (SHOTS_DIR) {
        mkdirSync(SHOTS_DIR, { recursive: true });
        await mountAccounts(page, makeServer('before'));
        await page.goto('/app/settings/routing?item=account%3Aopencode');
        await expect(page.getByTestId('account-row').first()).toContainText('Default');
        await page.screenshot({
          path: `${SHOTS_DIR}/before-routing-${viewport.name}-${theme}.png`,
          fullPage: false,
        });

        await page.goto('/app/settings/machines');
        await page.getByTestId('machine-item-open').first().click();
        await expect(page.getByText('无需登录').first()).toBeVisible();
        await page.screenshot({
          path: `${SHOTS_DIR}/before-machines-${viewport.name}-${theme}.png`,
          fullPage: false,
        });
      }

      await mountAccounts(page, makeServer('after'));
      await page.goto('/app/settings/routing?item=account%3Aopencode');
      const row = page.getByTestId('account-row').first();
      await expect(row).toContainText('alice@example.com');
      await expect(row.getByTestId('account-plan')).toHaveText('Console');
      await expect(row).not.toContainText('Default');
      if (SHOTS_DIR) {
        await page.screenshot({
          path: `${SHOTS_DIR}/after-routing-${viewport.name}-${theme}.png`,
          fullPage: false,
        });
      }

      await page.goto('/app/settings/machines');
      await page.getByTestId('machine-item-open').first().click();
      await expect(page.getByText('已登录（alice@example.com）').first()).toBeVisible();
      if (SHOTS_DIR) {
        await page.screenshot({
          path: `${SHOTS_DIR}/after-machines-${viewport.name}-${theme}.png`,
          fullPage: false,
        });
      }
      expect(NOW).toBeGreaterThan(0);
    });
  }
}
