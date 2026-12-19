import { expect, type Page, test } from '@playwright/test';
import {
  accountsServer,
  callsTo,
  emitTeam,
  mountAccounts,
  OMARCHY,
  type Slot,
  stepLogin,
} from './runner-accounts-fixture';

// s127: the server is an account host too. The Coordinator signs in to Codex (ChatGPT), xAI and GitHub Copilot through
// pi's own login on the server, relayed through the same `…/accounts/:vendor/login` routes with `server` as the host, and
// its accounts sit in the same list as each runner's. Its 系统默认 starts signed out: that is how a Coordinator without
// a subscription rests, so it asks nothing of the owner. The sidebar's 切换执行机 menu lists runners only.

const hostRows = (page: Page, id: string) =>
  page.locator(`[data-testid="account-row"][data-host-id="${id}"]`);
const row = (page: Page, hostId: string, accountId: string) =>
  page.locator(`[data-testid="account-row"][data-host-id="${hostId}"][data-account-id="${accountId}"]`);
const entry = (page: Page, vendor: string) =>
  page.getByTestId('provider-list-lead').locator(`[data-instance-id="account:${vendor}"]`);
const dialog = (page: Page, name: string) => page.getByRole('dialog', { name });
const step = (page: Page) => page.getByTestId('account-login');

const emptySlot = (): Slot => ({
  activeAccountId: null,
  accounts: [],
});

/** One runner whose accounts need nothing, so only the Coordinator could raise the switcher's dot. */
function coordinatorServer() {
  const runner = structuredClone(OMARCHY);
  if (runner.capabilities?.accounts !== undefined) delete runner.capabilities.accounts.claude;
  return accountsServer({
    machines: [runner],
    serverAccounts: { codex: emptySlot(), xai: emptySlot(), copilot: emptySlot() },
  });
}

test('the Coordinator is an account host only where needed, and empty vendors avoid phantom Coordinator machine headers', async ({ page }) => {
  const server = coordinatorServer();
  await mountAccounts(page, server);
  await page.goto('/app/settings/routing?item=account%3Acodex');

  await expect(page.getByTestId('account-row')).toHaveCount(1);
  await expect(page.getByTestId('account-row').first()).toHaveAttribute('data-host-id', OMARCHY.id);
  await expect(hostRows(page, 'server')).toHaveCount(0);
  await expect(page.getByText('系统默认')).toHaveCount(0);

  await expect(entry(page, 'codex')).toContainText('已在 1 台执行机上登录');
  await expect(entry(page, 'xai')).toContainText('xAI');
  await expect(entry(page, 'xai')).toContainText('未登录');
  await expect(entry(page, 'xai')).not.toContainText('Coordinator');
  await expect(entry(page, 'copilot')).toContainText('未登录');
  await expect(entry(page, 'copilot')).not.toContainText('Coordinator');
  await expect(page.getByTestId('provider-list-lead')).not.toContainText('需要登录');

  await page.goto('/app/settings/routing?item=account%3Axai');
  await expect(page.getByTestId('account-host-title')).toHaveCount(0);
  await expect(page.getByTestId('account-host-empty')).toContainText('还没有登录的账号');
  await expect(page.getByTestId('account-add')).toBeVisible();

  await page.goto('/app');
  await expect(page.getByTestId('sidebar-place-switcher')).toBeVisible();
  await expect(page.getByTestId('place-needs-you')).toHaveCount(0);
  await page.getByTestId('sidebar-place-switcher').click();
  await expect(page.getByTestId(`place-option-${OMARCHY.id}`)).toBeVisible();
  await expect(page.getByTestId('place-option-server')).toHaveCount(0);
});

test('an account added on the Coordinator signs in through the relay and becomes its current account', async ({ page }) => {
  const server = coordinatorServer();
  await mountAccounts(page, server);
  await page.goto('/app/settings/routing?item=account%3Axai');

  await page.getByTestId('account-add').click();
  const add = dialog(page, '添加 xAI 账号');
  await expect(step(page)).toHaveAttribute('data-step', 'form');
  // One place can hold an xAI account, so the form names it instead of offering a one-row choice.
  await expect(add.getByTestId('account-login-host')).toHaveCount(0);
  await expect(add).toContainText('Coordinator');
  await add.getByTestId('account-login-start').click();
  await expect(step(page)).toHaveAttribute('data-step', 'starting');
  await expect(add).toContainText('正在 Coordinator 上启动登录');
  expect(callsTo(server, 'POST', '/machines/server/accounts/xai/login').map((call) => call.body)).toEqual([{}]);

  await stepLogin(page, server, 'L1', {
    state: 'open-url',
    url: 'https://accounts.x.ai/device?code=ABCD-EFGH',
    userCode: 'ABCD-EFGH',
  });
  await expect(step(page)).toHaveAttribute('data-step', 'open-url');
  await expect(add.getByTestId('account-login-url')).toContainText('https://accounts.x.ai/device');
  await expect(add).toContainText('ABCD-EFGH');
  await expect(add).toContainText('账号保存在 Coordinator 上');

  // pi finishes the login on the server, which makes the first signed-in account current on its own.
  const slot = server.serverAccounts?.xai;
  slot?.accounts.push({ id: 'acct_1', label: 'grok@x.ai', identity: 'grok@x.ai', state: 'signed-in', paused: false });
  if (slot !== undefined) slot.activeAccountId = 'acct_1';
  await stepLogin(page, server, 'L1', { state: 'completed', accountId: 'acct_1' });
  await emitTeam(page, { type: 'machine_presence', machineId: 'server', online: true });
  await expect(step(page)).toHaveAttribute('data-step', 'completed');
  await expect(add.getByTestId('account-login-completed')).toContainText('已添加 grok@x.ai');
  await expect(add.getByTestId('account-login-activate')).toHaveCount(0);
  await add.getByTestId('account-login-done').click();

  await expect(row(page, 'server', 'acct_1')).toHaveAttribute('data-active', 'true');
  await expect(entry(page, 'xai')).toContainText('已在 Coordinator 上登录');

  // Removing the only Coordinator account warns that Coordinator will have no xAI account.
  await row(page, 'server', 'acct_1').getByTestId('account-more').click();
  await page.getByTestId('account-remove').click();
  const confirm = page.getByRole('alertdialog', { name: '移除账号' });
  await expect(confirm).toContainText('它是当前账号，移除后 Coordinator 将没有可用的 xAI 账号。');
  await confirm.getByRole('button', { name: '移除' }).click();
  await expect(page.getByTestId('account-host-empty')).toContainText('还没有登录的账号');
});

for (const theme of ['light', 'dark'] as const) {
  for (const width of [1440, 390] as const) {
    test(`s284 Antigravity 4-window parity and Codex email dedup at ${width}px (${theme})`, async ({
      page,
    }) => {
      await page.setViewportSize({ width, height: 900 });
      await page.addInitScript(
        ({ theme }) => {
          localStorage.setItem('cairn-theme', theme);
          localStorage.setItem('cairn.locale', 'zh');
        },
        { theme },
      );
      const runner = structuredClone(OMARCHY);
      runner.capabilities = {
        accounts: {
          codex: {
            activeAccountId: 'acct_codex_1',
            accounts: [
              {
                id: 'acct_codex_1',
                label: 'xmon345@gmail.com',
                identity: 'xmon345@gmail.com',
                plan: 'plus',
                state: 'signed-in',
                paused: false,
              },
            ],
          },
          antigravity: {
            activeAccountId: 'acct_agy_1',
            accounts: [
              {
                id: 'acct_agy_1',
                label: 'Antigravity',
                identity: 'xmon267@gmail.com',
                plan: 'Google AI Ultra',
                state: 'signed-in',
                paused: false,
                usage: {
                  updatedAt: Date.now(),
                  windows: [
                    {
                      id: 'gemini-weekly',
                      name: 'gemini-weekly',
                      durationMs: 604_800_000,
                      scope: { kind: 'models', name: 'Gemini Models' },
                      usedPercent: 12.2,
                    },
                    {
                      id: 'gemini-5h',
                      name: 'gemini-5h',
                      durationMs: 18_000_000,
                      scope: { kind: 'models', name: 'Gemini Models' },
                      usedPercent: 6.2,
                    },
                    {
                      id: '3p-weekly',
                      name: '3p-weekly',
                      durationMs: 604_800_000,
                      scope: { kind: 'models', name: 'Claude and GPT models' },
                      usedPercent: 75.2,
                    },
                    {
                      id: '3p-5h',
                      name: '3p-5h',
                      durationMs: 18_000_000,
                      scope: { kind: 'models', name: 'Claude and GPT models' },
                      usedPercent: 100,
                    },
                  ],
                },
              },
            ],
          },
        },
      };
      const server = accountsServer({
        machines: [runner],
        serverAccounts: { codex: emptySlot(), xai: emptySlot(), copilot: emptySlot() },
      });
      await mountAccounts(page, server);

      await page.goto('/app/settings/routing?item=account%3Aantigravity');
      const windows = page.getByTestId('account-usage-window');
      await expect(windows).toHaveCount(4);
      await expect(windows.nth(0)).toContainText('Gemini · 每周');
      await expect(windows.nth(2)).toContainText('Claude / GPT · 每周');
      await expect(windows.nth(3)).toContainText('Claude / GPT · 5 小时');
      await expect(page.getByTestId('account-row').first().getByTestId('account-plan')).toHaveText('Ultra');
      const agyOverflow = await page.evaluate(
        () => document.documentElement.scrollWidth > window.innerWidth,
      );
      expect(agyOverflow).toBe(false);

      await page.goto('/app/settings/routing?item=account%3Acodex');
      const codexRow = page.getByTestId('account-row').first();
      await expect(codexRow).toContainText('xmon345@gmail.com');
      await expect(codexRow.getByTestId('account-plan')).toHaveText('Plus');
      await expect(page.getByTestId('account-row')).toHaveCount(1);
      await expect(codexRow).toHaveAttribute('data-host-id', OMARCHY.id);
    });
  }
}
