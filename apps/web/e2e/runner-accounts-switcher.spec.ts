import { expect, type Page, test } from '@playwright/test';
import { THREAD } from './chief-home-mock';
import { accountsServer, BUILDBOX, callsTo, MINI, mountAccounts, OMARCHY } from './runner-accounts-fixture';

// Direction A (ian 12-12): the sidebar's 切换执行机 menu opens each runner's accounts, grouped by vendor, on hover; one
// click switches. An ochre dot marks the switcher while a runner's current account is out of quota or signed out.
// After a switch, idle tasks move to the new account and only busy ones ask, by the team's setting.

const switcher = (page: Page) => page.getByTestId('sidebar-place-switcher');
const item = (page: Page, vendor: string, id: string) =>
  page.locator(`[data-testid="account-switch-item"][data-vendor="${vendor}"][data-account-id="${id}"]`);

async function openAccounts(page: Page, hostId: string) {
  await switcher(page).click();
  await page.getByTestId(`place-option-${hostId}`).hover();
  await expect(page.getByTestId(`place-accounts-${hostId}`)).toBeVisible();
}

test('the dot marks a runner whose current account is out of quota; one click switches it away', async ({ page }) => {
  const server = accountsServer();
  await mountAccounts(page, server);
  await page.goto('/app');

  await expect(page.getByTestId('place-needs-you')).toBeVisible();
  await expect(switcher(page)).toHaveAttribute('aria-label', '切换执行机：有账号需要处理');
  await switcher(page).click();
  await expect(page.getByTestId(`place-option-${OMARCHY.id}`).getByTestId('place-summary')).toContainText(
    'Claude 额度用完',
  );
  await page.getByTestId(`place-option-${OMARCHY.id}`).hover();
  const accounts = page.getByTestId(`place-accounts-${OMARCHY.id}`);
  await expect(accounts.getByTestId('account-switch-group')).toHaveCount(2);
  await expect(item(page, 'claude', 'personal')).toHaveAttribute('aria-checked', 'true');
  await expect(item(page, 'claude', 'personal')).toContainText('额度用完');
  await expect(item(page, 'claude', 'work')).toContainText('剩 18%');
  await expect(item(page, 'claude', 'old')).toHaveAttribute('aria-disabled', 'true');
  await expect(item(page, 'codex', 'codex-main')).toContainText('codex@example.com');

  await item(page, 'claude', 'work').click();
  await expect(page.getByTestId('sidebar-place-menu')).toHaveCount(0);
  await expect(page.getByText('omarchy 的 Claude 已切换到 工作')).toBeVisible();
  await expect(page.getByTestId('place-needs-you')).toHaveCount(0);
  expect(callsTo(server, 'PUT', '/m-omarchy/accounts/claude/active').map((call) => call.body)).toEqual([
    { accountId: 'work' },
  ]);
});

test('a menu row keeps its state word at the right end, where its usage would be, and the plan beside the name', async ({
  page,
}) => {
  await mountAccounts(
    page,
    accountsServer({ team: { accountSwitchRunningSessions: 'ask', automaticAccountSwitching: true } }),
  );
  await page.goto('/app');
  await openAccounts(page, OMARCHY.id);
  const atRightEnd = async (id: string, word: RegExp) => {
    const row = item(page, 'claude', id);
    const state = row.getByTestId('account-state');
    await expect(state).toHaveText(word);
    const [rowBox, stateBox] = [await row.boundingBox(), await state.boundingBox()];
    expect((rowBox?.x ?? 0) + (rowBox?.width ?? 0) - ((stateBox?.x ?? 0) + (stateBox?.width ?? 0))).toBeLessThan(24);
    return row;
  };
  const limited = await atRightEnd('personal', /^额度用完 · \d{2}:\d{2}$/);
  await expect(limited.getByTestId('account-usage')).toHaveCount(0);
  const held = await atRightEnd('held', /^已暂停$/);
  await expect(held.getByTestId('account-usage')).toHaveCount(1);
  await atRightEnd('fresh', /^未检查$/);
  const plan = item(page, 'claude', 'work').getByTestId('account-plan');
  await expect(plan).toHaveAttribute('data-slot', 'badge');
  await expect(plan).toHaveText('Max');
});

test('an offline runner shows when it was last seen and offers no switch; a runner without accounts opens settings', async ({
  page,
}) => {
  await mountAccounts(page, accountsServer());
  await page.goto('/app');
  await openAccounts(page, MINI.id);
  const accounts = page.getByTestId(`place-accounts-${MINI.id}`);
  await expect(accounts.getByTestId('account-switch-offline')).toContainText('mac-mini 离线');
  await expect(item(page, 'claude', 'team')).toHaveAttribute('aria-disabled', 'true');
  await page.keyboard.press('Escape');
  await page.keyboard.press('Escape');

  await switcher(page).click();
  await page.getByTestId(`place-option-${BUILDBOX.id}`).click();
  await expect(page).toHaveURL(/\/app\/settings\/machines/);
});

test('ask: idle tasks move at once, busy ones wait for the owner, and the choice can stick', async ({ page }) => {
  const server = accountsServer({
    running: {
      'm-omarchy:claude': [
        { sessionId: 's-idle', title: '整理发布说明', busy: false, movable: true },
        { sessionId: 's-busy1', title: '修复看板拖拽', busy: true, movable: true },
        { sessionId: 's-busy2', title: '迁移数据库', busy: true, movable: true },
      ],
    },
  });
  await mountAccounts(page, server);
  await page.goto('/app');
  await openAccounts(page, OMARCHY.id);
  await item(page, 'claude', 'work').click();

  const prompt = page.getByRole('dialog', { name: '已切换到 工作' });
  await expect(prompt.getByTestId('account-switch-prompt')).toContainText('omarchy 上还有 2 个 Claude 任务在用 个人');
  await expect(prompt.getByTestId('account-switch-idle')).toContainText('1 个空闲任务已转到 工作。');
  await expect(prompt.getByTestId('account-switch-session')).toHaveCount(2);
  expect(callsTo(server, 'POST', '/claude/move-sessions').map((call) => call.body)).toEqual([
    { sessionIds: ['s-idle'] },
  ]);

  await expect(prompt.getByTestId('account-switch-restart')).toHaveText('重启 2 个任务');
  await prompt.getByTestId('account-switch-session').filter({ hasText: '迁移数据库' }).getByRole('checkbox').click();
  await expect(prompt.getByTestId('account-switch-restart')).toHaveText('重启任务');
  await prompt.getByTestId('account-switch-dont-ask').click();
  await prompt.getByTestId('account-switch-restart').click();
  await expect(prompt).toHaveCount(0);
  expect(callsTo(server, 'POST', '/claude/move-sessions').at(-1)?.body).toEqual({ sessionIds: ['s-busy1'] });
  expect(callsTo(server, 'PATCH', '/api/teams/t1').map((call) => call.body)).toEqual([
    { accountSwitchRunningSessions: 'restart' },
  ]);
});

test('ask: leaving busy tasks as they are moves nothing more', async ({ page }) => {
  const server = accountsServer({
    running: { 'm-omarchy:claude': [{ sessionId: 's-busy', title: '修复看板拖拽', busy: true, movable: true }] },
  });
  await mountAccounts(page, server);
  await page.goto('/app');
  await openAccounts(page, OMARCHY.id);
  await item(page, 'claude', 'work').click();
  const prompt = page.getByRole('dialog', { name: '已切换到 工作' });
  await expect(prompt.getByTestId('account-switch-session')).toHaveCount(1);
  await expect(prompt.getByTestId('account-switch-idle')).toHaveCount(0);
  await prompt.getByTestId('account-switch-keep').click();
  await expect(prompt).toHaveCount(0);
  expect(callsTo(server, 'POST', '/claude/move-sessions')).toHaveLength(0);
});

test('restart: the server moves the tasks, so the page asks nothing and moves nothing itself', async ({ page }) => {
  const server = accountsServer({
    team: { accountSwitchRunningSessions: 'restart' },
    running: {
      'm-omarchy:claude': [
        { sessionId: 's-1', title: '整理发布说明', busy: false, movable: true },
        { sessionId: 's-2', title: '修复看板拖拽', busy: true, movable: true },
      ],
    },
  });
  await mountAccounts(page, server);
  await page.goto('/app');
  await openAccounts(page, OMARCHY.id);
  await item(page, 'claude', 'work').click();
  await expect(page.getByText('正在把 2 个任务转到 工作')).toBeVisible();
  await expect(page.getByTestId('account-switch-prompt')).toHaveCount(0);
  expect(callsTo(server, 'POST', '/claude/move-sessions')).toHaveLength(0);
});

test('keep: running tasks stay on the old account until they restart', async ({ page }) => {
  const server = accountsServer({
    team: { accountSwitchRunningSessions: 'keep' },
    running: { 'm-omarchy:claude': [{ sessionId: 's-1', title: '修复看板拖拽', busy: true, movable: true }] },
  });
  await mountAccounts(page, server);
  await page.goto('/app');
  await openAccounts(page, OMARCHY.id);
  await item(page, 'claude', 'work').click();
  await expect(page.getByText('已切换到 工作。运行中的 1 个任务仍用 个人，重启后才会切换')).toBeVisible();
  expect(callsTo(server, 'POST', '/claude/move-sessions')).toHaveLength(0);
});

test('the Coordinator conversation notes a switch the server reports', async ({ page }) => {
  const note = {
    id: 'sw-1',
    role: 'system',
    createdAt: 20,
    content: JSON.stringify({
      kind: 'account_switched',
      machineId: OMARCHY.id,
      machineName: 'omarchy',
      vendor: 'claude',
      fromLabel: '个人',
      toLabel: '工作',
      automatic: true,
      moved: 1,
    }),
  };
  await mountAccounts(page, accountsServer(), undefined, { threads: [THREAD], messages: [note] });
  await page.goto('/app');
  await expect(page.getByText('omarchy 的 Claude 个人 额度用完，已自动切换到 工作')).toBeVisible();
});
