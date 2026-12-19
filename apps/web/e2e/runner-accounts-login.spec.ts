import { expect, type Page, test } from '@playwright/test';
import {
  type AccountsServer,
  accountsServer,
  callsTo,
  emitTeam,
  MINI,
  mountAccounts,
  OMARCHY,
  stepLogin,
} from './runner-accounts-fixture';

// Adding an account (s123): the runner starts the vendor's own sign-in and relays its URL and code through the team
// stream; a code the page asks for goes back to the runner's stdin. A new account is not made current on its own: the
// last step offers 设为当前. Closing the dialog mid-way cancels the login on the runner.

const PAGE = '/app/settings/routing?item=account%3Aclaude';
const dialog = (page: Page, name = '添加 Claude 账号') => page.getByRole('dialog', { name });
const step = (page: Page) => page.getByTestId('account-login');

async function startAdd(page: Page, server: AccountsServer, label = '') {
  await mountAccounts(page, server);
  await page.goto(PAGE);
  await page.getByTestId('account-add').click();
  await expect(step(page)).toHaveAttribute('data-step', 'form');
  if (label !== '') await dialog(page).getByTestId('account-login-label').fill(label);
  await dialog(page).getByTestId('account-login-start').click();
  await expect(step(page)).toHaveAttribute('data-step', 'starting');
  await expect.poll(() => Object.keys(server.logins)).toEqual(['L1']);
}

function signedIn(server: AccountsServer, id: string, label: string) {
  const slot = server.machines.find((m) => m.id === OMARCHY.id)?.capabilities?.accounts?.claude;
  slot?.accounts.push({ id, label, identity: 'new@example.com', plan: 'Max', state: 'signed-in', paused: false });
}

test('URL and device code, then a new account that becomes current only when asked', async ({ page }) => {
  const server = accountsServer();
  await startAdd(page, server, '新工作号');
  expect(callsTo(server, 'POST', '/m-omarchy/accounts/claude/login').map((call) => call.body)).toEqual([
    { label: '新工作号' },
  ]);

  await stepLogin(page, server, 'L1', {
    state: 'open-url',
    url: 'https://claude.ai/oauth/device?x=1',
    userCode: 'WXYZ-1234',
  });
  await expect(step(page)).toHaveAttribute('data-step', 'open-url');
  await expect(dialog(page).getByTestId('account-login-url')).toContainText('https://claude.ai/oauth/device?x=1');
  await expect(dialog(page)).toContainText('WXYZ-1234');
  await page.context().route('https://claude.ai/**', (route) => route.fulfill({ body: 'ok' }));
  const popup = page.waitForEvent('popup');
  await dialog(page).getByTestId('account-login-open').click();
  await expect.poll(async () => (await popup).url()).toBe('https://claude.ai/oauth/device?x=1');
  await page.bringToFront();
  await expect(dialog(page)).toContainText('账号保存在 omarchy 上');

  signedIn(server, 'acc-new', '新工作号');
  await stepLogin(page, server, 'L1', { state: 'completed', accountId: 'acc-new' });
  await emitTeam(page, { type: 'machine_presence', machineId: OMARCHY.id, online: true });
  await expect(step(page)).toHaveAttribute('data-step', 'completed');
  const completed = dialog(page).getByTestId('account-login-completed');
  await expect(completed).toContainText('已添加 新工作号');
  await expect(completed).toContainText('omarchy');
  const added = completed.getByTestId('account-line');
  await expect(added.getByTestId('account-name')).toHaveText('新工作号');
  await expect(added.getByTestId('account-plan')).toHaveText('Max');
  await expect(added).toContainText('new@example.com');
  expect(callsTo(server, 'PUT', '/claude/active')).toHaveLength(0);

  await dialog(page).getByTestId('account-login-activate').click();
  await expect(dialog(page)).toHaveCount(0);
  expect(callsTo(server, 'PUT', '/claude/active').map((call) => call.body)).toEqual([{ accountId: 'acc-new' }]);
  await expect(
    page.locator('[data-testid="account-row"][data-account-id="acc-new"]'),
  ).toHaveAttribute('data-active', 'true');
});

test('a sign-in that shows a code takes it from the page and sends it to the runner', async ({ page }) => {
  const server = accountsServer();
  await startAdd(page, server);
  expect(callsTo(server, 'POST', '/claude/login').at(-1)?.body).toEqual({});
  await stepLogin(page, server, 'L1', { state: 'enter-code', url: 'https://claude.ai/oauth/authorize?x=2' });
  await expect(step(page)).toHaveAttribute('data-step', 'enter-code');
  await dialog(page).getByTestId('account-login-code').fill('code#state');
  await dialog(page).getByTestId('account-login-submit').click();
  await expect(step(page)).toHaveAttribute('data-step', 'finishing');
  expect(callsTo(server, 'POST', '/accounts/logins/L1/code').map((call) => call.body)).toEqual([
    { code: 'code#state' },
  ]);
  signedIn(server, 'acc-2', 'acc-2');
  await stepLogin(page, server, 'L1', { state: 'completed', accountId: 'acc-2' });
  await expect(step(page)).toHaveAttribute('data-step', 'completed');
  await dialog(page).getByTestId('account-login-done').click();
  await expect(dialog(page)).toHaveCount(0);
  expect(callsTo(server, 'PUT', '/claude/active')).toHaveLength(0);
});

test('a failed sign-in says nothing was added, shows the runner error on request, and retries', async ({ page }) => {
  const server = accountsServer();
  await startAdd(page, server);
  await stepLogin(page, server, 'L1', { state: 'failed', error: 'claude exited with code 1: token exchange failed' });
  await expect(step(page)).toHaveAttribute('data-step', 'failed');
  const failed = dialog(page).getByTestId('account-login-failed');
  await expect(failed).toContainText('未能登录');
  await expect(failed).toContainText('omarchy 上的 Claude 登录未完成，请重试。账号没有添加。');
  await expect(page.getByTestId('account-login-raw-error')).toHaveCount(0);
  await failed.getByRole('button', { name: '详情' }).click();
  await expect(page.getByTestId('account-login-raw-error')).toContainText('token exchange failed');

  await dialog(page).getByTestId('account-login-retry').click();
  await expect(step(page)).toHaveAttribute('data-step', 'starting');
  expect(callsTo(server, 'POST', '/claude/login')).toHaveLength(2);
});

test('a runner that refuses to start the login shows the failure step', async ({ page }) => {
  const server = accountsServer({ fail: { login: 409 } });
  await mountAccounts(page, server);
  await page.goto(PAGE);
  await page.getByTestId('account-add').click();
  await dialog(page).getByTestId('account-login-start').click();
  await expect(step(page)).toHaveAttribute('data-step', 'failed');
});

test('closing the dialog mid-way cancels the login on the runner', async ({ page }) => {
  const server = accountsServer();
  await startAdd(page, server);
  await stepLogin(page, server, 'L1', { state: 'open-url', url: 'https://claude.ai/oauth/device?x=3' });
  await expect(dialog(page).getByTestId('account-login-cancel')).toHaveText('取消登录');
  await dialog(page).getByTestId('account-login-cancel').click();
  await expect(dialog(page)).toHaveCount(0);
  expect(callsTo(server, 'POST', '/accounts/logins/L1/cancel')).toHaveLength(1);
});

test('signing an expired account in again reuses it, and an offline runner cannot be picked', async ({ page }) => {
  const server = accountsServer();
  await mountAccounts(page, server);
  await page.goto(PAGE);
  await page
    .locator('[data-testid="account-row"][data-host-id="m-omarchy"][data-account-id="old"]')
    .getByTestId('account-relogin')
    .click();
  const relogin = dialog(page, '重新登录 Claude 账号');
  await expect(relogin).toBeVisible();
  await expect(relogin.getByTestId('account-login-label')).toBeDisabled();
  await expect(relogin.getByTestId('account-login-label')).toHaveValue('旧号');
  await relogin.getByTestId('account-login-start').click();
  expect(callsTo(server, 'POST', '/claude/login').map((call) => call.body)).toEqual([{ accountId: 'old' }]);
  await relogin.getByTestId('account-login-cancel').click();

  await page.getByTestId('account-add').click();
  await dialog(page).getByTestId('account-login-host').click();
  await expect(page.getByRole('option', { name: /mac-mini/ })).toHaveAttribute('aria-disabled', 'true');
  await expect(page.getByRole('option', { name: /mac-mini/ })).toContainText('离线');
  await page.keyboard.press('Escape');
  expect(MINI.online).toBe(false);
});

function codebuddyOn(server: AccountsServer, machineId: string, signedInAs: string | null) {
  const machine = server.machines.find((m) => m.id === machineId);
  if (machine === undefined) throw new Error(`no machine ${machineId}`);
  const accounts = { ...(machine.capabilities?.accounts ?? {}) };
  accounts.codebuddy =
    signedInAs === null
      ? { activeAccountId: null, accounts: [] }
      : {
          activeAccountId: 'cb',
          accounts: [
            {
              id: 'cb',
              label: 'CodeBuddy',
              identity: signedInAs,
              state: 'signed-in',
              hostLogin: true,
              paused: false,
            },
          ],
        };
  machine.capabilities = { ...machine.capabilities, accounts };
}

const CODEBUDDY_PAGE = '/app/settings/routing?item=account%3Acodebuddy';

test('a runner already signed in to CodeBuddy is not offered for a second CodeBuddy account', async ({ page }) => {
  const server = accountsServer();
  codebuddyOn(server, OMARCHY.id, 'cbowner');
  codebuddyOn(server, 'm-build', null);
  await mountAccounts(page, server);
  await page.goto(CODEBUDDY_PAGE);
  await page.getByTestId('account-add').click();

  const add = dialog(page, '添加 CodeBuddy 账号');
  await expect(add.getByTestId('account-login-host')).toContainText('buildbox');
  await expect(add.getByTestId('account-login-start')).toBeEnabled();
  await add.getByTestId('account-login-host').click();
  await expect(page.getByRole('option', { name: /omarchy/ })).toHaveAttribute('aria-disabled', 'true');
  await expect(page.getByRole('option', { name: /omarchy/ })).toContainText('已登录');
  await page.keyboard.press('Escape');
});

test('with CodeBuddy signed in on its only runner, the dialog says why it adds no second account', async ({ page }) => {
  const server = accountsServer();
  codebuddyOn(server, OMARCHY.id, 'cbowner');
  await mountAccounts(page, server);
  await page.goto(CODEBUDDY_PAGE);
  await page.getByTestId('account-add').click();

  const add = dialog(page, '添加 CodeBuddy 账号');
  await expect(add).toContainText('omarchy 已登录 CodeBuddy，一台执行机只能登录一个 CodeBuddy 账号。');
  await expect(add.getByTestId('account-login-start')).toBeDisabled();
  expect(callsTo(server, 'POST', '/codebuddy/login')).toHaveLength(0);
});

test('removing CodeBuddy says it signs CodeBuddy out on that runner, terminal included', async ({ page }) => {
  const server = accountsServer();
  codebuddyOn(server, OMARCHY.id, 'cbowner');
  await mountAccounts(page, server);
  await page.goto(CODEBUDDY_PAGE);

  await page.getByTestId('account-more').click();
  await page.getByTestId('account-remove').click();
  const confirm = page.getByRole('alertdialog', { name: '移除账号' });
  await expect(confirm).toContainText(
    'omarchy 上的 CodeBuddy 会退出登录。在 omarchy 终端里使用的 CodeBuddy 也会一起退出。',
  );
  await confirm.getByRole('button', { name: '移除' }).click();
  await expect.poll(() => callsTo(server, 'DELETE', '/codebuddy/cb')).toHaveLength(1);
});

test('removing a Devin sign-in that Cairn cannot sign out says it stays signed in there', async ({ page }) => {
  const server = accountsServer();
  const machine = server.machines.find((m) => m.id === OMARCHY.id);
  if (machine === undefined) throw new Error('no omarchy');
  machine.capabilities = {
    ...machine.capabilities,
    accounts: {
      ...(machine.capabilities?.accounts ?? {}),
      devin: {
        activeAccountId: 'dv',
        accounts: [
          { id: 'dv', label: 'Devin', identity: 'dev@example.com', state: 'signed-in', hostLogin: true, paused: false },
        ],
      },
    },
  };
  await mountAccounts(page, server);
  await page.goto('/app/settings/routing?item=account%3Adevin');

  await page.getByTestId('account-more').click();
  await page.getByTestId('account-remove').click();
  await expect(page.getByRole('alertdialog', { name: '移除账号' })).toContainText(
    'Cairn 不再在 omarchy 上使用它，omarchy 上 Devin 自己的登录保持不变。',
  );
});

test('at 800 px every login step fits the screen', async ({ page }) => {
  await page.setViewportSize({ width: 800, height: 844 });
  const server = accountsServer();
  await startAdd(page, server);
  await stepLogin(page, server, 'L1', {
    state: 'open-url',
    url: 'https://claude.ai/oauth/device?client_id=very-long-client-identifier-1234567890&scope=all',
    userCode: 'WXYZ-1234',
  });
  const box = await dialog(page).boundingBox();
  expect((box?.x ?? -1) >= 0 && (box?.x ?? 0) + (box?.width ?? 0) <= 800).toBe(true);
  await expect(dialog(page).getByTestId('account-login-copy-url')).toBeVisible();
});
