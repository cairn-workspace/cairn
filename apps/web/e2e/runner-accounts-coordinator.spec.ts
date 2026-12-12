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

const host = (page: Page, id: string) =>
  page.locator(`[data-testid="account-host"][data-host-id="${id}"]`);
const row = (page: Page, hostId: string, accountId: string) =>
  host(page, hostId).locator(`[data-testid="account-row"][data-account-id="${accountId}"]`);
const entry = (page: Page, vendor: string) =>
  page.getByTestId('provider-list-lead').locator(`[data-instance-id="account:${vendor}"]`);
const dialog = (page: Page, name: string) => page.getByRole('dialog', { name });
const step = (page: Page) => page.getByTestId('account-login');

const resting = (): Slot => ({
  activeAccountId: 'system',
  accounts: [{ id: 'system', label: '系统默认', state: 'signed-out', paused: false }],
});

/** One runner whose accounts need nothing, so only the Coordinator could raise the switcher's dot. */
function coordinatorServer() {
  const runner = structuredClone(OMARCHY);
  if (runner.capabilities?.accounts !== undefined) delete runner.capabilities.accounts.claude;
  return accountsServer({
    machines: [runner],
    serverAccounts: { codex: resting(), xai: resting(), copilot: resting() },
  });
}

test('the Coordinator is an account host beside the runners, and its unsigned default asks nothing', async ({ page }) => {
  const server = coordinatorServer();
  await mountAccounts(page, server);
  await page.goto('/app/settings/routing?item=account%3Acodex');

  await expect(page.getByTestId('account-host')).toHaveCount(2);
  await expect(page.getByTestId('account-host').first()).toHaveAttribute('data-host-id', 'server');
  await expect(host(page, 'server').getByTestId('account-host-title')).toContainText('Coordinator');
  const system = row(page, 'server', 'system');
  await expect(system).toHaveAttribute('data-active', 'true');
  await expect(system).toContainText('Coordinator 自己的登录');
  await expect(system.getByTestId('account-relogin')).toBeVisible();
  await expect(system.getByTestId('account-tag')).toHaveAttribute('data-needs-you', 'false');
  await expect(system.getByTestId('account-tag')).toHaveText('尚未登录');

  // The list counts runners as runners and names the Coordinator; nothing there needs the owner.
  await expect(entry(page, 'codex')).toContainText('Coordinator · 1 台执行机 · 系统默认');
  await expect(entry(page, 'xai')).toContainText('xAI');
  await expect(entry(page, 'xai')).toContainText('Coordinator · 尚未登录');
  await expect(entry(page, 'copilot')).toContainText('Coordinator · 尚未登录');
  await expect(page.getByTestId('provider-list-lead')).not.toContainText('需要登录');

  // 切换执行机 lists the runners; the Coordinator's accounts are kept here, so it raises no dot there.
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
  await expect(entry(page, 'xai')).toContainText('Coordinator · 1 个账号');

  // The 系统默认 row signs in again in its own place.
  await row(page, 'server', 'system').getByTestId('account-relogin').click();
  const relogin = dialog(page, '重新登录 xAI 账号');
  await relogin.getByTestId('account-login-start').click();
  expect(callsTo(server, 'POST', '/machines/server/accounts/xai/login').at(-1)?.body).toEqual({ accountId: 'system' });
});
