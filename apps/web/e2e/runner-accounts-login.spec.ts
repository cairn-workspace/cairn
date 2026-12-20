import { expect, type Page, test } from '@playwright/test';
import {
  type AccountsServer,
  accountsServer,
  callsTo,
  emitTeam,
  MINI,
  mountAccounts,
  type LoginState,
  OMARCHY,
  stepLogin,
} from './runner-accounts-fixture';
import { OAR_RUNNER_ACCOUNT_VENDORS, OAR_SERVER_ONLY_ACCOUNT_VENDORS } from '@cairn/shared';
import { enterDirectory } from './provider-picker';

// Adding an account (s123): the runner starts the vendor's own sign-in and relays its URL and code through the team
// stream; a code the page asks for goes back to the runner's stdin. A new account is not made current on its own: the
// last step offers 设为当前. Closing the dialog mid-way cancels the login on the runner.

const PAGE = '/app/settings/routing?item=account%3Aclaude';
const dialog = (page: Page, name = '添加 Claude 账号') => page.getByRole('dialog', { name });
const step = (page: Page) => page.getByTestId('account-login');

async function startAdd(page: Page, server: AccountsServer) {
  await mountAccounts(page, server);
  await page.goto(PAGE);
  await page.getByTestId('account-add').click();
  await expect(step(page)).toHaveAttribute('data-step', 'form');
  await dialog(page).getByTestId('account-login-start').click();
  await expect(step(page)).toHaveAttribute('data-step', 'starting');
  await expect.poll(() => Object.keys(server.logins)).toEqual(['L1']);
}

function signedIn(server: AccountsServer, id: string, label: string) {
  const slot = server.machines.find((m) => m.id === OMARCHY.id)?.capabilities?.accounts?.claude;
  slot?.accounts.push({ id, label, identity: 'new@example.com', plan: 'Max', state: 'signed-in', paused: false });
}

test('URL and device code, then a new account named by its email that becomes current only when asked', async ({
  page,
}) => {
  const server = accountsServer();
  await startAdd(page, server);
  expect(callsTo(server, 'POST', '/m-omarchy/accounts/claude/login').map((call) => call.body)).toEqual([{}]);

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

  await stepLogin(page, server, 'L1', { state: 'completed', accountId: 'acct_5f1e0c9a2b7d' });
  await expect(step(page)).toHaveAttribute('data-step', 'completed');
  const completed = dialog(page).getByTestId('account-login-completed');
  await expect(completed.getByRole('status')).toHaveText('正在读取账号、套餐和额度…');

  signedIn(server, 'acct_5f1e0c9a2b7d', 'acct_5f1e0c9a2b7d');
  await emitTeam(page, { type: 'machine_presence', machineId: OMARCHY.id, online: true });
  await expect(completed).toContainText('已添加 new@example.com');
  await expect(completed).toContainText('omarchy');
  await expect(completed.getByRole('status')).toHaveCount(0);
  const added = completed.getByTestId('account-line');
  await expect(added.getByTestId('account-name')).toHaveText('new@example.com');
  await expect(added.getByTestId('account-plan')).toHaveText('Max');
  expect(callsTo(server, 'PUT', '/claude/active')).toHaveLength(0);

  await completed.getByTestId('account-login-note').fill('新工作号');
  await dialog(page).getByTestId('account-login-activate').click();
  await expect(dialog(page)).toHaveCount(0);
  expect(callsTo(server, 'PATCH', '/claude/acct_5f1e0c9a2b7d').map((call) => call.body)).toEqual([
    { label: '新工作号' },
  ]);
  expect(callsTo(server, 'PUT', '/claude/active').map((call) => call.body)).toEqual([
    { accountId: 'acct_5f1e0c9a2b7d' },
  ]);
  await expect(
    page.locator('[data-testid="account-row"][data-account-id="acct_5f1e0c9a2b7d"]'),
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

test('a runner already signed in to CodeBuddy is still offered, marked as signed in', async ({ page }) => {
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
  await expect(page.getByRole('option', { name: /omarchy/ })).not.toHaveAttribute('aria-disabled', 'true');
  await expect(page.getByRole('option', { name: /omarchy/ })).toContainText('已登录');
  await page.keyboard.press('Escape');
});

test('with CodeBuddy signed in on its only runner, 开始登录 replaces it after a confirm that says the old one signs out', async ({
  page,
}) => {
  const server = accountsServer();
  codebuddyOn(server, OMARCHY.id, 'cbowner');
  await mountAccounts(page, server);
  await page.goto(CODEBUDDY_PAGE);
  await page.getByTestId('account-add').click();

  const add = dialog(page, '添加 CodeBuddy 账号');
  await expect(add).toContainText('omarchy 只能登录一个 CodeBuddy 账号，新账号会替换 cbowner。');
  await expect(add.getByTestId('account-login-start')).toBeEnabled();
  await add.getByTestId('account-login-start').click();
  const confirm = page.getByRole('alertdialog', { name: '替换账号' });
  await expect(confirm).toContainText('cbowner');
  await expect(confirm).toContainText(
    'omarchy 上的 CodeBuddy 会退出登录，在 omarchy 终端里使用的 CodeBuddy 也会一起退出，然后用新账号登录。',
  );
  expect(callsTo(server, 'POST', '/codebuddy/login')).toHaveLength(0);
  await confirm.getByRole('button', { name: '替换' }).click();
  await expect.poll(() => callsTo(server, 'POST', '/codebuddy/login').map((call) => call.body)).toEqual([
    { mode: 'replace' },
  ]);
});

test('a sign-in the runner already found is imported in one click, with no 开始登录', async ({ page }) => {
  const server = accountsServer();
  codebuddyOn(server, OMARCHY.id, null);
  const slot = server.machines.find((m) => m.id === OMARCHY.id)?.capabilities?.accounts?.codebuddy;
  if (slot !== undefined) slot.detected = { identity: 'cbowner' };
  await mountAccounts(page, server);
  await page.goto(PAGE);
  await page.getByTestId('routing-add-provider').click();
  await enterDirectory(page, 'subscription');
  await page.locator('[data-preset-id="codebuddy-subscription"]').click();

  const add = dialog(page, '添加 CodeBuddy 账号');
  await expect(add).toContainText('已在 omarchy 上检测到 cbowner 的登录，导入后直接可用。');
  await expect(add.getByTestId('account-login-start')).toHaveCount(0);
  await add.getByTestId('account-login-import').click();
  await expect.poll(() => callsTo(server, 'POST', '/codebuddy/login').map((call) => call.body)).toEqual([
    { mode: 'import' },
  ]);
});

test('a login made on the runner after it started shows up when the add dialog opens, and again on coming back', async ({
  page,
}) => {
  const server = accountsServer();
  codebuddyOn(server, OMARCHY.id, null);
  const slot = server.machines.find((m) => m.id === OMARCHY.id)?.capabilities?.accounts?.codebuddy;
  await mountAccounts(page, server);
  await page.goto(PAGE);
  await page.getByTestId('routing-add-provider').click();
  await enterDirectory(page, 'subscription');
  const asked = () => callsTo(server, 'POST', '/api/teams/t1/account-logins/refresh').length;
  await expect.poll(asked).toBe(1);

  server.onLookForLogins = () => {
    if (slot !== undefined) slot.detected = { identity: 'cbowner' };
  };
  await page.locator('[data-preset-id="codebuddy-subscription"]').click();
  const add = dialog(page, '添加 CodeBuddy 账号');
  await expect.poll(asked).toBe(2);
  await emitTeam(page, { type: 'machine_presence', machineId: OMARCHY.id, online: true, facets: ['accounts'] });
  await expect(add).toContainText('已在 omarchy 上检测到 cbowner 的登录，导入后直接可用。');
  await expect(add.getByTestId('account-login-import')).toBeVisible();

  await page.evaluate(() => window.dispatchEvent(new Event('focus')));
  await expect.poll(asked).toBe(3);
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

test('a vendor the runner cannot sign in offers no 开始登录 and says how to get it there', async ({ page }) => {
  const server = accountsServer();
  const machine = server.machines.find((m) => m.id === OMARCHY.id);
  if (machine === undefined) throw new Error('no omarchy');
  machine.capabilities = {
    ...machine.capabilities,
    accounts: {
      ...(machine.capabilities?.accounts ?? {}),
      devin: {
        activeAccountId: 'dv',
        canSignIn: false,
        accounts: [{ id: 'dv', label: 'Devin', identity: 'dev@example.com', state: 'signed-out', paused: false }],
      },
    },
  };
  await mountAccounts(page, server);
  await page.goto('/app/settings/routing?item=account%3Adevin');

  const row = page.getByTestId('account-line');
  await expect(row).toContainText('在这台执行机上重新登录 Devin 后自动恢复');
  await expect(row.getByTestId('account-relogin')).toHaveCount(0);
  await page.getByTestId('account-more').click();
  await expect(page.getByTestId('account-menu-relogin')).toHaveCount(0);
  await page.keyboard.press('Escape');

  const devin = machine.capabilities.accounts?.devin;
  if (devin !== undefined) devin.accounts = [];
  await page.goto(PAGE);
  await page.getByTestId('routing-add-provider').click();
  await enterDirectory(page, 'subscription');
  await page.locator('[data-preset-id="devin-subscription"]').click();
  const add = dialog(page, '添加 Devin 账号');
  await expect(add).toContainText('omarchy 上尚未登录 Devin。先在那台执行机上登录 Devin，回到这里就能直接导入。');
  await expect(add.getByTestId('account-login-start')).toHaveCount(0);
  await expect(add.getByTestId('account-login-import')).toHaveCount(0);
  expect(callsTo(server, 'POST', '/devin/login')).toEqual([]);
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

test('an account its provider disabled says so on its row with the appeal page, and an id-named one reads as its email', async ({
  page,
}) => {
  const server = accountsServer();
  const slot = server.machines.find((m) => m.id === OMARCHY.id)?.capabilities?.accounts?.claude;
  slot?.accounts.push(
    {
      id: 'acct_edaa197e463e',
      label: 'acct_edaa197e463e',
      identity: 'b@example.com',
      state: 'suspended',
      appealUrl: 'https://claude.ai/appeal',
      paused: false,
      usage: { windows: [{ name: 'five_hour', usedPercent: 0 }], updatedAt: Date.now() },
    },
    { id: 'acct_45864786428b', label: 'Claude', identity: 'a@example.com', state: 'signed-in', paused: false },
  );
  await mountAccounts(page, server);
  await page.goto(PAGE);
  const disabled = page.locator('[data-testid="account-row"][data-account-id="acct_edaa197e463e"]');
  await expect(disabled.getByTestId('account-name')).toHaveText('b@example.com');
  await expect(disabled.getByTestId('account-place-line')).toContainText('已被 Anthropic 停用');
  await expect(disabled.getByTestId('account-usage')).toHaveCount(0);
  await page.context().route('https://claude.ai/**', (route) => route.fulfill({ body: 'ok' }));
  const popup = page.waitForEvent('popup');
  await disabled.getByTestId('account-appeal').click();
  await expect.poll(async () => (await popup).url()).toBe('https://claude.ai/appeal');
  await expect(
    page.locator('[data-testid="account-row"][data-account-id="acct_45864786428b"]').getByTestId('account-name'),
  ).toHaveText('a@example.com');
});

for (const vendor of OAR_RUNNER_ACCOUNT_VENDORS) {
  test(`${vendor}: a login the runner already has is imported in one click, with no 开始登录, and works at once`, async ({
    page,
  }) => {
    const server = accountsServer();
    const runner = server.machines.find((m) => m.id === OMARCHY.id);
    if (runner === undefined) throw new Error('no omarchy');
    const identity = `${vendor}-owner@example.com`;
    for (const machine of server.machines) {
      if (machine.capabilities?.accounts !== undefined) delete machine.capabilities.accounts[vendor];
    }
    const accounts = runner.capabilities?.accounts ?? {};
    accounts[vendor] = { activeAccountId: null, accounts: [], detected: { identity } };
    runner.capabilities = { ...runner.capabilities, accounts };
    await mountAccounts(page, server);
    await page.goto(PAGE);
    await page.getByTestId('routing-add-provider').click();
    await enterDirectory(page, 'subscription');

    const found = page.locator(`[data-testid="detected-subscription"][data-vendor="${vendor}"]`);
    await expect(found).toContainText(identity);
    await expect(found.getByRole('checkbox')).toBeChecked();
    server.onLogin = (loginId) => {
      server.logins[loginId] = { ...(server.logins[loginId] as LoginState), state: 'completed', accountId: 'acct_host' };
      accounts[vendor] = {
        activeAccountId: 'acct_host',
        accounts: [{ id: 'acct_host', label: identity, identity, state: 'signed-in', hostLogin: true, paused: false }],
      };
    };
    await page.getByTestId('detected-subscriptions-import').click();
    await expect.poll(() => callsTo(server, 'POST', `/m-omarchy/accounts/${vendor}/login`).map((call) => call.body)).toEqual([
      { mode: 'import' },
    ]);
    await expect(page.getByText('已导入 1 个订阅')).toBeVisible();
    expect(Object.keys(server.logins)).toEqual(['L1']);

    await page.keyboard.press('Escape');
    await page.goto(`/app/settings/routing?item=account%3A${vendor}`);
    const imported = page.locator('[data-testid="account-row"][data-account-id="acct_host"]');
    await expect(imported).toHaveAttribute('data-state', 'signed-in');
    await expect(imported.getByTestId('account-relogin')).toHaveCount(0);
  });
}

test('only the vendors that sign in on the Cairn server have no runner login to import', () => {
  expect(OAR_SERVER_ONLY_ACCOUNT_VENDORS).toEqual(['xai', 'copilot']);
});

test('a vendor that keeps one login per runner says so on its row; one that gives extra accounts their own folder does not', async ({
  page,
}) => {
  const server = accountsServer();
  codebuddyOn(server, OMARCHY.id, 'cbowner');
  const runner = server.machines.find((m) => m.id === OMARCHY.id);
  const accounts = runner?.capabilities?.accounts;
  if (accounts === undefined) throw new Error('no omarchy accounts');
  accounts.doubao = {
    activeAccountId: 'db',
    accounts: [{ id: 'db', label: '豆包', identity: 'ID 12345', state: 'signed-in', hostLogin: true, paused: false }],
  };
  await mountAccounts(page, server);

  await page.goto(CODEBUDDY_PAGE);
  await expect(page.getByTestId('account-row').getByTestId('account-one-per-runner')).toHaveText(
    '每台执行机只能登录一个 CodeBuddy 账号',
  );
  await page.goto('/app/settings/routing?item=account%3Adoubao');
  await expect(page.getByTestId('account-row').getByTestId('account-one-per-runner')).toHaveText(
    '每台执行机只能登录一个 豆包 账号',
  );
  await page.goto(PAGE);
  await expect(page.getByTestId('account-row').first()).toBeVisible();
  await expect(page.getByTestId('account-one-per-runner')).toHaveCount(0);
});
