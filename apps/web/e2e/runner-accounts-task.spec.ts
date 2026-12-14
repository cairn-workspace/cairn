import { expect, type Page, test } from '@playwright/test';
import { TASK, THREAD } from './chief-home-mock';
import { type AccountsServer, accountsServer, callsTo, mountAccounts, OMARCHY } from './runner-accounts-fixture';

// A task names where it runs (执行机 · 服务商 · 账号) under its head. Out of quota, its notice says when it can go on
// and offers the way out: 切换账号 opens that runner's accounts for the vendor; with no other account it offers
// 添加账号. With automatic switching on, s125 holds a confirmed limit until the turn ends and the task says it is
// switching; a finished switch leaves a note and ends the limit: the task goes on.

const SESSION = TASK.latestBuildId;
const at = Date.now() - 60_000;
const record = (globalSeq: number, kind: string, payload: Record<string, unknown>, runEpoch = 1) => ({
  sessionId: SESSION,
  runEpoch,
  oarSeq: globalSeq,
  globalSeq,
  at: at + globalSeq * 1000,
  kind,
  payload: { agentPath: [], ...payload },
});

const BASE = [
  record(1, 'user', { text: '修复看板拖拽后计数不刷新' }),
  record(2, 'assistant', { text: '在看计数逻辑。', messageId: 'reply-1' }),
];
// A usage limit as the runner writes it: OAR's failed `turn_ended`, mapped to an error record (oar-runtime stream-mapper).
const LIMITED = record(3, 'error', {
  event: 'turn_ended',
  outcome: 'failed',
  failure: 'quota',
  reason: "You've hit your usage limit",
});
const sw = (globalSeq: number, over: Record<string, unknown>) =>
  record(globalSeq, 'lifecycle', {
    event: 'account_switch',
    vendor: 'claude',
    fromAccountId: 'personal',
    automatic: true,
    ...over,
  });

const session = (account: { vendor: string; accountId: string } | null, runtime = 'claude', status = 'active') => ({
  id: SESSION,
  teamId: 't1',
  kind: 'worker',
  runtime,
  runtimeSessionId: 'rt-1',
  machineId: OMARCHY.id,
  ...(account === null ? {} : { account }),
  status,
  runEpoch: 1,
  nextGlobalSeq: 10,
  epochCursors: {},
  checkpointEveryRecords: 50,
  disposeAfterIdleMs: null,
  createdAt: at,
  updatedAt: at,
  closedAt: null,
});

async function openTask(
  page: Page,
  server: AccountsServer,
  records: unknown[],
  account: { vendor: string; accountId: string } | null = { vendor: 'claude', accountId: 'personal' },
  runtime = 'claude',
  status = 'active',
) {
  await mountAccounts(
    page,
    server,
    (path, _route, json) => {
      if (path === `/api/oar/sessions/${SESSION}/records`)
        return json({ sessionId: SESSION, records, checkpoint: null, latestGlobalSeq: records.length, nextBeforeSeq: null });
      if (path === `/api/oar/sessions/${SESSION}`) return json({ session: session(account, runtime, status) });
      return undefined;
    },
    { threads: [THREAD] },
  );
  await page.goto(`/app?pane=tasks&task=${TASK.id}`);
  await expect(page.getByText('在看计数逻辑。')).toBeVisible();
}

const notice = (page: Page) => page.getByTestId('account-limit-notice');

test('the task names its runner, vendor and account; out of quota it offers to switch', async ({ page }) => {
  const server = accountsServer();
  await openTask(page, server, [...BASE, LIMITED]);
  await expect(page.getByTestId('task-account-line')).toHaveText('omarchy · Claude · 个人');
  await expect(notice(page)).toHaveAttribute('data-variant', 'waiting');
  await expect(notice(page)).toContainText(/个人 额度用完，\d{2}:\d{2} 恢复后继续/);
  await expect(page.getByText('已限流，请稍后重试。')).toHaveCount(0);
  // Out of quota is a wait: the head chip says so instead of 失败.
  await expect(page.getByTestId('task-stream-status')).toHaveText('额度用完');

  await notice(page).getByTestId('account-limit-switch').click();
  const menu = page.getByTestId('account-limit-switch-menu');
  await expect(menu.getByTestId('account-switch-group')).toHaveCount(1);
  await menu.locator('[data-testid="account-switch-item"][data-account-id="work"]').click();
  expect(callsTo(server, 'PUT', '/m-omarchy/accounts/claude/active').map((call) => call.body)).toEqual([
    { accountId: 'work' },
  ]);
});

const automatic = () => accountsServer({ team: { accountSwitchRunningSessions: 'ask', automaticAccountSwitching: true } });

test('with automatic switching on, a limit says the task is switching until the turn ends', async ({ page }) => {
  await openTask(page, automatic(), [...BASE, LIMITED]);
  await expect(notice(page)).toHaveAttribute('data-variant', 'switching');
  await expect(notice(page)).toContainText('个人 额度用完，正在自动切换账号');
});

test('a task parked on its limit before automatic switching was on waits for quota', async ({ page }) => {
  await openTask(page, automatic(), [...BASE, LIMITED], undefined, 'claude', 'rate_limited');
  await expect(notice(page)).toHaveAttribute('data-variant', 'waiting');
});

test('a switch the owner cut short leaves the task waiting for quota', async ({ page }) => {
  await openTask(page, automatic(), [...BASE, LIMITED, sw(4, { state: 'aborted', reason: 'owner-changed-selection' })]);
  await expect(notice(page)).toHaveAttribute('data-variant', 'waiting');
});

test('a finished switch leaves a note, names the new account and ends the limit', async ({ page }) => {
  await openTask(page, accountsServer(), [...BASE, LIMITED, sw(4, { state: 'switched', toAccountId: 'work' })]);
  await expect(page.getByText('个人 额度用完，已自动切换到 工作，接着原来的对话继续')).toBeVisible();
  await expect(page.getByTestId('task-account-line')).toHaveText('omarchy · Claude · 工作');
  // The task restarts on 工作: no notice says it is out of quota, and the head neither reads 额度用完 nor 失败.
  await expect(notice(page)).toHaveCount(0);
  await expect(page.getByTestId('task-stream-status')).not.toHaveText(/额度用完|失败/);
});

test('a task that goes on after its quota comes back drops the limit notice', async ({ page }) => {
  await openTask(page, accountsServer(), [
    ...BASE,
    LIMITED,
    record(4, 'assistant', { text: '额度恢复了，继续改计数。', messageId: 'reply-2' }, 2),
  ]);
  await expect(page.getByText('额度恢复了，继续改计数。')).toBeVisible();
  await expect(notice(page)).toHaveCount(0);
  await expect(page.getByTestId('task-stream-status')).not.toHaveText(/额度用完|失败/);
});

test('an OpenCode task names its runner, vendor and account', async ({ page }) => {
  const server = accountsServer();
  const omarchy = server.machines.find((machine) => machine.id === OMARCHY.id);
  if (omarchy?.capabilities?.accounts !== undefined)
    omarchy.capabilities.accounts.opencode = {
      activeAccountId: 'zen',
      accounts: [{ id: 'zen', label: 'Zen 订阅', state: 'signed-in', paused: false }],
    };
  await openTask(page, server, [...BASE], { vendor: 'opencode', accountId: 'zen' }, 'opencode');
  await expect(page.getByTestId('task-account-line')).toHaveText('omarchy · OpenCode · Zen 订阅');
});

test('with no other account the notice offers to add one on that runner', async ({ page }) => {
  const server = accountsServer();
  await openTask(page, server, [...BASE, LIMITED, sw(4, { state: 'blocked', reason: 'no-account' })]);
  await expect(notice(page)).toHaveAttribute('data-variant', 'no-account');
  await expect(notice(page)).toContainText('omarchy 上暂无其他可用的 Claude 账号');
  await notice(page).getByTestId('account-limit-add').click();
  await expect(page.getByRole('dialog', { name: '添加 Claude 账号' })).toBeVisible();
  await expect(page.getByTestId('account-login-host')).toContainText('omarchy');
});

test('a conversation that cannot move says the task waits for quota', async ({ page }) => {
  await openTask(page, accountsServer(), [
    ...BASE,
    LIMITED,
    sw(4, { state: 'blocked', reason: 'history-cannot-move' }),
  ]);
  await expect(notice(page)).toHaveAttribute('data-variant', 'history');
  await expect(notice(page)).toContainText('这个任务的对话无法转到其他账号');
});

test('a session that does not name its account still shows the runner and vendor and offers a switch', async ({
  page,
}) => {
  await openTask(page, accountsServer(), [...BASE, LIMITED], null);
  await expect(page.getByTestId('task-account-line')).toHaveText('omarchy · Claude');
  await expect(notice(page)).toContainText('Claude 额度用完，额度恢复后继续');
  await expect(notice(page).getByTestId('account-limit-switch')).toBeVisible();
});

test('the notice says when the limit resets when the runtime reports it', async ({ page }) => {
  const resetsAt = new Date(Date.now() + 90 * 60_000);
  const limited = record(3, 'error', {
    event: 'turn_ended',
    outcome: 'failed',
    failure: 'quota',
    reason: "You've hit your usage limit",
    resetsAt: resetsAt.toISOString(),
  });
  await openTask(page, accountsServer(), [...BASE, limited], null);
  const hhmm = `${String(resetsAt.getHours()).padStart(2, '0')}:${String(resetsAt.getMinutes()).padStart(2, '0')}`;
  await expect(notice(page)).toContainText('Claude 额度用完，');
  await expect(notice(page)).toContainText(`${hhmm} 恢复后继续`);
  await expect(notice(page).getByTestId('account-limit-switch')).toBeVisible();
});


test('the task account picker switches only this task without mutating the host active account', async ({
  page,
}) => {
  const server = accountsServer();
  let currentAccount = { vendor: 'claude', accountId: 'personal' };
  const switchCalls: unknown[] = [];
  await mountAccounts(
    page,
    server,
    (path, route, json) => {
      if (path === `/api/oar/sessions/${SESSION}/records`)
        return json({
          sessionId: SESSION,
          records: BASE,
          checkpoint: null,
          latestGlobalSeq: BASE.length,
          nextBeforeSeq: null,
        });
      if (path === `/api/oar/sessions/${SESSION}`)
        return json({ session: session(currentAccount, 'claude', 'active') });
      if (path === `/api/oar/sessions/${SESSION}/account` && route.request().method() === 'PUT') {
        const body = route.request().postDataJSON() as { accountId: string };
        switchCalls.push(body);
        currentAccount = { vendor: 'claude', accountId: body.accountId };
        return json({ ok: true, restarted: true, session: session(currentAccount, 'claude', 'opening') });
      }
      return undefined;
    },
    { threads: [THREAD] },
  );
  await page.goto(`/app?pane=tasks&task=${TASK.id}`);
  await expect(page.getByTestId('task-account-line')).toHaveText('omarchy · Claude · 个人');

  await page.getByTestId('task-account-picker').click();
  const menu = page.getByTestId('task-account-picker-menu');
  await expect(menu).toBeVisible();
  expect(await menu.getByTestId('task-account-option').count()).toBeGreaterThanOrEqual(2);
  await menu.locator('[data-testid="task-account-option"][data-account-id="work"]').click();

  await expect.poll(() => switchCalls).toEqual([{ accountId: 'work' }]);
  await expect(page.getByTestId('task-account-line')).toHaveText('omarchy · Claude · 工作');
  expect(callsTo(server, 'PUT', '/m-omarchy/accounts/claude/active')).toEqual([]);
});
