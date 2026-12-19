import { expect, type Page, test } from '@playwright/test';
import { enterDirectory } from './provider-picker';
import { accountsServer, callsTo, MINI, mountAccounts, OMARCHY } from './runner-accounts-fixture';

// Settings › 模型 › 服务商 › 订阅 (ian 12-12, Orca's model): one entry per vendor; its page lists each account once
// across runners (ian 12-18), with state, what is left of each usage window, and where it is current. A click makes an account
// current, renames save at once and come back on failure, a removal waits for the runner to confirm it, and the team's
// switch settings sit under it.

const PAGE = '/app/settings/routing?item=account%3Aclaude';

const hostRows = (page: Page, id: string) =>
  page.locator(`[data-testid="account-row"][data-host-id="${id}"]`);
const row = (page: Page, hostId: string, accountId: string) =>
  page.locator(`[data-testid="account-row"][data-host-id="${hostId}"][data-account-id="${accountId}"]`);

test('each runner lists its accounts with state, usage left in bands, and the current one', async ({ page }) => {
  const server = accountsServer();
  await mountAccounts(page, server);
  await page.goto(PAGE);

  await expect(page.getByText('订阅', { exact: true })).toBeVisible();
  const lead = page.getByTestId('provider-list-lead');
  await expect(lead.locator('[data-instance-id="account:codex"]')).toHaveText('Codex');
  const entry = lead.locator('[data-instance-id="account:claude"]');
  await expect(entry).toHaveText('Claude');

  await expect(hostRows(page, OMARCHY.id)).toHaveCount(6);
  await expect(row(page, OMARCHY.id, 'personal')).toHaveAttribute('data-active', 'true');
  await expect(page.locator('[data-testid="account-row"][data-active="true"]')).toHaveCount(2);

  const work = row(page, OMARCHY.id, 'work');
  const bars = work.getByTestId('account-usage-bar');
  await expect(bars).toHaveCount(2);
  await expect(bars.nth(0)).toHaveAttribute('data-tone', 'ok');
  await expect(bars.nth(1)).toHaveAttribute('data-tone', 'warn');
  await expect(work).toContainText('剩 55%');
  await expect(work).toContainText('剩 18%');
  await expect(work).toContainText('work@example.com');

  const personal = row(page, OMARCHY.id, 'personal');
  await expect(personal.getByTestId('account-usage-bar').nth(0)).toHaveAttribute('data-tone', 'urgent');
  await expect(personal.getByTestId('account-usage-bar').nth(1)).toHaveAttribute('data-tone', 'urgent');
  await expect(personal).toContainText('剩 0%');

  await expect(row(page, OMARCHY.id, 'old')).toHaveAttribute('data-state', 'expired');
  await expect(row(page, OMARCHY.id, 'old').getByTestId('account-relogin')).toBeVisible();
  await expect(row(page, OMARCHY.id, 'spare').getByTestId('account-relogin')).toBeVisible();
  // Paused only matters to automatic switching, which this team has not turned on.
  await expect(row(page, OMARCHY.id, 'held').getByTestId('account-tag')).toHaveCount(0);
  await expect(row(page, OMARCHY.id, 'fresh')).toContainText('未检查');
  await expect(page.getByText('系统默认')).toHaveCount(0);

  await expect(hostRows(page, MINI.id).first()).toContainText('离线');
  await expect(hostRows(page, 'm-build')).toHaveCount(0);
});

test('a click makes an account current at once; a failed switch puts the old one back', async ({ page }) => {
  const server = accountsServer();
  await mountAccounts(page, server);
  await page.goto(PAGE);

  const expired = row(page, OMARCHY.id, 'old').getByTestId('account-pick');
  await expect(expired).toHaveAttribute('aria-disabled', 'true');
  await expired.dispatchEvent('click');
  await expect(row(page, OMARCHY.id, 'personal')).toHaveAttribute('data-active', 'true');
  expect(callsTo(server, 'PUT', '/claude/active')).toHaveLength(0);

  await row(page, OMARCHY.id, 'work').getByTestId('account-pick').click();
  await expect(row(page, OMARCHY.id, 'work')).toHaveAttribute('data-active', 'true');
  await expect(page.getByText('omarchy 的 Claude 已切换到 工作')).toBeVisible();
  expect(callsTo(server, 'PUT', '/m-omarchy/accounts/claude/active').map((call) => call.body)).toEqual([
    { accountId: 'work' },
  ]);

  server.fail.active = 409;
  await row(page, OMARCHY.id, 'held').getByTestId('account-pick').click();
  await expect(page.getByText('未能切换到 留着，仍用 工作')).toBeVisible();
  await expect(row(page, OMARCHY.id, 'work')).toHaveAttribute('data-active', 'true');
});

test('rename saves at once; removing the current account moves to the next managed account', async ({ page }) => {
  const server = accountsServer();
  await mountAccounts(page, server);
  await page.goto(PAGE);

  await row(page, OMARCHY.id, 'work').getByTestId('account-more').click();
  await page.getByTestId('account-rename').click();
  const input = row(page, OMARCHY.id, 'work').getByTestId('account-rename-input');
  await input.fill('公司');
  await input.press('Enter');
  await expect(row(page, OMARCHY.id, 'work').getByTestId('account-name')).toHaveText('公司');
  expect(callsTo(server, 'PATCH', '/claude/work').map((call) => call.body)).toEqual([{ label: '公司' }]);

  await row(page, OMARCHY.id, 'personal').getByTestId('account-more').click();
  await page.getByTestId('account-remove').click();
  const confirm = page.getByRole('alertdialog', { name: '移除账号' });
  await expect(confirm).toContainText('它是当前账号，移除后 omarchy 自动改用 公司。');
  await confirm.getByRole('button', { name: '移除' }).click();
  await expect(row(page, OMARCHY.id, 'personal')).toHaveCount(0);
  await expect(row(page, OMARCHY.id, 'work')).toHaveAttribute('data-active', 'true');
  const order = server.calls
    .filter((call) => call.path.includes('/m-omarchy/accounts/claude/'))
    .map((call) => `${call.method} ${call.path.split('/claude/')[1]}`);
  expect(order.at(-1)).toBe('DELETE personal');
});

test('removing waits for the runner: the row stays until it confirms, and a refusal keeps it with the reason', async ({
  page,
}) => {
  const server = accountsServer();
  let release = () => {};
  server.hold.delete = new Promise<void>((resolve) => {
    release = resolve;
  });
  server.refuse.delete = {
    error: 'Claude is still signed in on this runner, so the account stays: timed_out',
    reason: 'account-change-still-signed-in',
  };
  await mountAccounts(page, server);
  await page.goto(PAGE);

  await row(page, OMARCHY.id, 'work').getByTestId('account-more').click();
  await page.getByTestId('account-remove').click();
  const confirm = page.getByRole('alertdialog', { name: '移除账号' });
  await confirm.getByRole('button', { name: '移除' }).click();
  await expect(confirm.getByRole('button', { name: '正在移除…' })).toBeDisabled();
  await expect(row(page, OMARCHY.id, 'work')).toHaveCount(1);

  release();
  await expect(confirm.getByRole('alert')).toHaveText('omarchy 上未能移除：执行机上未能退出登录，账号保留。');
  await expect(row(page, OMARCHY.id, 'work')).toHaveCount(1);
  await expect(page.getByText('已移除 工作')).toHaveCount(0);

  delete server.refuse.delete;
  await confirm.getByRole('button', { name: '移除' }).click();
  await expect(confirm).toBeHidden();
  await expect(row(page, OMARCHY.id, 'work')).toHaveCount(0);
  await expect(page.getByText('已移除 工作')).toBeVisible();
});

test('the switch setting saves on the team; automatic switching asks before it turns on', async ({ page }) => {
  const server = accountsServer({
    team: { accountSwitchRunningSessions: 'ask', automaticAccountSwitching: false },
  });
  await mountAccounts(page, server);
  await page.goto(PAGE);

  const settings = page.getByTestId('account-switch-settings');
  const runningSelect = settings.getByTestId('account-switch-running-select');
  const runningLook = await runningSelect.evaluate((el) => {
    const css = getComputedStyle(el);
    const probe = document.createElement('span');
    probe.style.backgroundColor = 'var(--tonal)';
    document.body.append(probe);
    const tonal = getComputedStyle(probe).backgroundColor;
    probe.remove();
    return {
      height: Math.round(el.getBoundingClientRect().height),
      background: css.backgroundColor,
      tonal,
      borderWidth: css.borderTopWidth,
    };
  });
  expect(runningLook).toEqual({
    height: 28,
    background: runningLook.tonal,
    tonal: runningLook.tonal,
    borderWidth: '0px',
  });
  await runningSelect.click();
  await page.getByRole('option', { name: '总是重启' }).click();
  await expect(runningSelect).toContainText('总是重启');
  expect(callsTo(server, 'PATCH', '/api/teams/t1').map((call) => call.body)).toEqual([
    { accountSwitchRunningSessions: 'restart' },
  ]);

  await row(page, OMARCHY.id, 'work').getByTestId('account-more').click();
  await expect(page.getByTestId('account-more-menu')).toBeVisible();
  await expect(page.getByTestId('account-pause')).toHaveCount(0);
  await page.keyboard.press('Escape');

  const toggle = settings.getByTestId('account-switch-automatic-toggle');
  await expect(toggle).not.toBeChecked();
  await toggle.click();
  const ask = page.getByRole('alertdialog', { name: '开启自动切换' });
  await expect(ask).toContainText('开启自动切换？');
  await ask.getByRole('button', { name: '取消' }).click();
  await expect(toggle).not.toBeChecked();
  expect(callsTo(server, 'PATCH', '/api/teams/t1')).toHaveLength(1);

  await toggle.click();
  await page.getByTestId('account-switch-automatic-confirm').click();
  await expect(toggle).toBeChecked();
  await expect(row(page, OMARCHY.id, 'held').getByTestId('account-tag')).toHaveText('已暂停');
  expect(callsTo(server, 'PATCH', '/api/teams/t1').at(-1)?.body).toEqual({ automaticAccountSwitching: true });

  await row(page, OMARCHY.id, 'work').getByTestId('account-more').click();
  await expect(page.getByTestId('account-pause')).toHaveText('暂停自动切换');
  await page.getByTestId('account-pause').click();
  await expect(row(page, OMARCHY.id, 'work').getByTestId('account-tag')).toHaveText('已暂停');
  expect(callsTo(server, 'PATCH', '/claude/work').at(-1)?.body).toEqual({ paused: true });

  server.fail.team = 500;
  await toggle.click();
  await expect(page.getByText('设置未能保存，已恢复原来的设置。')).toBeVisible();
  await expect(toggle).toBeChecked();
});

test('a team record without the automatic setting shows no toggle', async ({ page }) => {
  await mountAccounts(page, accountsServer());
  await page.goto(PAGE);
  await expect(page.getByTestId('account-switch-settings')).toBeVisible();
  await expect(page.getByTestId('account-switch-automatic-toggle')).toHaveCount(0);
});

async function addSubscription(page: Page, tile: string) {
  await page.getByTestId('routing-add-provider').click();
  await enterDirectory(page, 'subscription');
  await page.locator(`[data-preset-id="${tile}-subscription"]`).click();
  return page.getByTestId('account-login');
}

test('with no runner, adding a subscription says there is none yet', async ({ page }) => {
  await mountAccounts(page, accountsServer({ machines: [] }));
  await page.goto('/app/settings/routing');
  await expect(page.getByTestId('provider-list-lead').locator('[data-instance-id]')).toHaveCount(0);
  const login = await addSubscription(page, 'claude');
  await expect(login).toContainText('暂无执行机');
  await expect(page.getByTestId('account-login-start')).toBeDisabled();
});

test('a vendor no runner has is not listed, and adding it says it is not installed yet', async ({ page }) => {
  await mountAccounts(page, accountsServer());
  await page.goto(PAGE);
  await expect(
    page.getByTestId('provider-list-lead').locator('[data-instance-id="account:devin"]'),
  ).toHaveCount(0);
  const login = await addSubscription(page, 'devin');
  await expect(login).toContainText('尚未在执行机上安装 Devin');
  await expect(page.getByTestId('account-login-start')).toBeDisabled();
});

test('at 800 px the accounts page fits the width with every row readable', async ({ page }) => {
  await page.setViewportSize({ width: 800, height: 844 });
  await mountAccounts(page, accountsServer());
  await page.goto(PAGE);
  await expect(row(page, OMARCHY.id, 'work')).toBeVisible();
  const overflow = await page.evaluate(() => document.documentElement.scrollWidth - window.innerWidth);
  expect(overflow).toBeLessThanOrEqual(0);
  const box = await row(page, OMARCHY.id, 'work').boundingBox();
  expect(box?.width ?? 0).toBeLessThanOrEqual(800);
  await expect(row(page, OMARCHY.id, 'work')).toContainText('剩 55%');
});

test('structured usage window durationMs and model scope localize in Chinese and English (s160)', async ({
  page,
}) => {
  const server = accountsServer();
  const omarchy = server.machines.find((m) => m.id === OMARCHY.id);
  const work = omarchy?.capabilities?.accounts?.claude?.accounts.find((a) => a.id === 'work');
  if (work?.usage) {
    work.usage.windows = [
      {
        name: 'codex:primary',
        id: 'codex:primary',
        durationMs: 18_000_000,
        scope: { kind: 'account' },
        usedPercent: 45,
      },
      {
        name: 'seven_day_sonnet',
        id: 'seven_day_sonnet',
        durationMs: 604_800_000,
        scope: { kind: 'model', name: 'Fable' },
        usedPercent: 82,
      },
    ];
  }
  await mountAccounts(page, server);
  await page.goto(PAGE);
  const workRow = row(page, OMARCHY.id, 'work');
  await expect(workRow).toContainText('5 小时');
  await expect(workRow).toContainText('Fable · 每周');
  await expect(workRow).not.toContainText('codex:primary');
  await expect(workRow).not.toContainText('seven_day_sonnet');
});

test('an account signed in on two runners is one row; rename and remove reach both runners', async ({ page }) => {
  const server = accountsServer();
  const build = server.machines.find((m) => m.id === 'm-build');
  if (build !== undefined)
    build.capabilities = {
      accounts: {
        codex: {
          activeAccountId: 'codex-build',
          accounts: [
            {
              id: 'codex-build',
              label: 'codex@example.com',
              identity: 'codex@example.com',
              state: 'signed-out',
              paused: false,
            },
          ],
        },
      },
    };
  await mountAccounts(page, server);
  await page.goto('/app/settings/routing?item=account%3Acodex');

  await expect(page.getByTestId('account-row')).toHaveCount(1);
  await expect(
    page.getByTestId('provider-list-lead').locator('[data-instance-id="account:codex"]'),
  ).toHaveText('Codex');
  const shared = row(page, OMARCHY.id, 'codex-main');
  const line = shared.getByTestId('account-place-line');
  await expect(line).toHaveAttribute('data-host-id', 'm-build');
  await expect(line.getByTestId('account-host')).toContainText('buildbox');
  await expect(line).toContainText('需要登录');
  await expect(line.getByTestId('account-relogin')).toBeVisible();
  await expect(shared.getByTestId('account-usage-window')).toHaveCount(1);

  await shared.getByTestId('account-more').click();
  await page.getByTestId('account-rename').click();
  const input = shared.getByTestId('account-rename-input');
  await input.fill('主号');
  await input.press('Enter');
  await expect(shared.getByTestId('account-name')).toHaveText('主号');
  await expect
    .poll(() =>
      ['/codex/codex-main', '/codex/codex-build'].map((suffix) =>
        callsTo(server, 'PATCH', suffix).map((call) => call.body),
      ),
    )
    .toEqual([[{ label: '主号' }], [{ label: '主号' }]]);

  await shared.getByTestId('account-more').click();
  await page.getByTestId('account-remove-from').hover();
  await page.getByTestId('account-remove').click();
  const confirm = page.getByRole('alertdialog', { name: '移除账号' });
  await expect(confirm).toContainText('omarchy、buildbox 上的 Codex 会退出登录。');
  await expect(confirm).toContainText('它是当前账号，移除后 omarchy、buildbox 将没有可用的 Codex 账号。');
  await confirm.getByRole('button', { name: '移除' }).click();
  await expect(confirm).toBeHidden();
  await expect(page.locator('[data-instance-id="account:codex"]')).toHaveCount(0);
  await expect
    .poll(() =>
      server.calls
        .filter((call) => call.method === 'DELETE')
        .map((call) => `${call.path.split('/machines/')[1]}${call.search}`)
        .sort(),
    )
    .toEqual([
      'm-build/accounts/codex/codex-build?everywhere=1',
      'm-omarchy/accounts/codex/codex-main?everywhere=1',
    ]);
});

test('removing an account from one runner tells that runner it is only its copy', async ({ page }) => {
  const server = accountsServer();
  const build = server.machines.find((m) => m.id === 'm-build');
  if (build !== undefined)
    build.capabilities = {
      accounts: {
        codex: {
          activeAccountId: 'codex-build',
          accounts: [
            {
              id: 'codex-build',
              label: 'codex@example.com',
              identity: 'codex@example.com',
              state: 'signed-in',
              paused: false,
            },
            { id: 'codex-spare', label: '备用', state: 'signed-in', paused: false },
          ],
        },
      },
    };
  await mountAccounts(page, server);
  await page.goto('/app/settings/routing?item=account%3Acodex');

  const shared = row(page, OMARCHY.id, 'codex-main');
  await shared.getByTestId('account-more').click();
  await page.getByTestId('account-remove-from').hover();
  await page.locator('[data-testid="account-remove-one"][data-host-id="m-build"]').click();
  const confirm = page.getByRole('alertdialog', { name: '移除账号' });
  await expect(confirm).toContainText('只移除 buildbox 上的登录，omarchy 上的不受影响。');
  await expect(confirm).not.toContainText('会退出登录');
  await confirm.getByRole('button', { name: '移除' }).click();
  await expect(confirm).toBeHidden();

  expect(
    server.calls
      .filter((call) => call.method === 'DELETE')
      .map((call) => `${call.path.split('/machines/')[1]}${call.search}`),
  ).toEqual(['m-build/accounts/codex/codex-build']);
  await expect(shared).toHaveCount(1);
});
