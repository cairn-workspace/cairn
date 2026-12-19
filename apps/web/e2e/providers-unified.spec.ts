import { expect, type Page, test } from '@playwright/test';
import { mockLive } from './chief-home-mock';
import { MACBOOK_ID, mountProdProviders, OPENCODE_GO, TW_DEV_ID } from './providers-prod-mock';
import { accountsRoutes, accountsServer, emitTeam, mountAccounts, stepLogin } from './runner-accounts-fixture';

const PAGE = '/app/settings/routing';
const lead = (page: Page) => page.getByTestId('provider-list-lead');
const entry = (page: Page, id: string) => page.locator(`[data-instance-id="${id}"]`);
const detail = (page: Page) => page.getByTestId('provider-detail');
const ONE_PIXEL_PNG =
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNkYPhfDwAChwGA60e6kgAAAABJRU5ErkJggg==';

async function frameOf(page: Page, id: string) {
  await entry(page, id).getByRole('button').first().click();
  await expect(page).toHaveURL(new RegExp(`item=${encodeURIComponent(id)}`));
  const frame = detail(page);
  await expect(frame).toBeVisible();
  return frame.evaluate((root) =>
    ['provider-connection', 'provider-models', 'provider-models-summary'].map(
      (testId) => root.querySelectorAll(`[data-testid="${testId}"]`).length,
    ),
  );
}

test('the list holds only what was added, and a subscription, Doubao and an API key open one detail', async ({
  page,
}) => {
  await mountProdProviders(page, 'signed-in');
  await page.goto(PAGE);
  await expect(entry(page, 'account:claude')).toBeVisible();
  await expect(entry(page, 'account:xai')).toHaveCount(0);
  await expect(entry(page, 'account:copilot')).toHaveCount(0);
  await expect(entry(page, 'account:acp:doubao')).toHaveCount(0);
  await expect(lead(page).locator('[data-instance-id="account:doubao"]')).toHaveCount(1);
  await expect(entry(page, 'provider:p-opencode-go').getByTestId('provider-secondary')).toHaveText(
    '订阅 · API key',
  );

  for (const id of ['account:claude', 'account:doubao', 'provider:p-opencode-go'])
    expect(await frameOf(page, id), id).toEqual([1, 1, 1]);

  await frameOf(page, 'account:doubao');
  const doubao = page.locator(`[data-testid="account-row"][data-host-id="${MACBOOK_ID}"]`);
  await expect(doubao.getByTestId('account-name')).toHaveText('未知账号');
  await expect(doubao.getByTestId('account-current')).toHaveAttribute('aria-label', '当前使用');
  await expect(detail(page)).not.toContainText('思考强度');
  await expect(detail(page).getByRole('combobox')).toHaveCount(0);
  const familyOf = (modelId: string) =>
    detail(page).locator(`[data-model-id="${modelId}"] [data-slot="model-mark"]`);
  await expect(familyOf('person-glm-5-4')).toHaveAttribute('data-model-family', 'zhipu');
  await expect(familyOf('seed-2-2-preview')).toHaveAttribute('data-model-family', 'doubao');
});

test('with nothing added, the page says so and its one action opens 添加服务商', async ({ page }) => {
  await mountAccounts(page, accountsServer({ machines: [] }));
  await page.goto(PAGE);
  const empty = page.getByTestId('providers-empty');
  await expect(empty).toContainText('暂无服务商');
  await expect(page.getByTestId('provider-list')).toHaveCount(0);
  await expect(page.getByText('API key', { exact: true })).toHaveCount(0);
  await empty.getByTestId('routing-add-provider').click();
  await expect(page.getByRole('dialog', { name: '添加服务商' })).toBeVisible();
});

test('with only an API key added, the page opens that key', async ({ page }) => {
  const server = accountsServer({ machines: [] });
  await mockLive(page, { threads: [], messages: [], machines: [] }, (path, route, json) => {
    if (path === '/api/teams/t1/providers')
      return json({ presets: [], providers: [OPENCODE_GO], canTestConnection: true });
    return accountsRoutes(server, path, route, json);
  });
  await page.goto(PAGE);
  await expect(page.locator('[data-testid="provider-instance"][data-instance-id="provider:p-opencode-go"]')).toHaveAttribute(
    'aria-current',
    'true',
  );
  await expect(detail(page)).toContainText('OpenCode Go');
});

test('an API key shows its quota beside the key, with protocol and address folded under 连接设置', async ({ page }) => {
  await mountProdProviders(page);
  await page.goto(`${PAGE}?item=provider%3Ap-opencode-go`);
  const key = page.getByTestId('provider-key-row');
  await expect(key.getByTestId('provider-key-quota').getByTestId('account-usage-window')).toHaveCount(3);
  await expect(key.getByTestId('provider-key-quota')).toContainText('剩 59%');
  await expect(page.getByTestId('provider-protocol')).toHaveCount(0);
  await key.getByRole('button', { name: /连接设置/ }).click();
  await expect(page.getByTestId('provider-protocol')).toHaveText('OpenAI Chat Completions');
  await expect(detail(page).getByLabel('地址', { exact: true })).toHaveValue(
    'https://opencode.ai/inference/go/openai/v1',
  );
});

test('Doubao is added from 添加服务商 with a phone scan and then listed like any subscription', async ({ page }) => {
  const server = await mountProdProviders(page);
  await page.goto(`${PAGE}?item=account%3Aclaude`);
  await expect(entry(page, 'account:doubao')).toHaveCount(0);

  await page.getByTestId('routing-add-provider').click();
  await page.locator('[data-preset-id="doubao-subscription"]').click();
  const add = page.getByRole('dialog', { name: '添加 豆包 账号' });
  await add.getByTestId('account-login-start').click();
  await expect.poll(() => Object.keys(server.logins)).toEqual(['L1']);
  expect(server.logins.L1?.machineId).toBe(MACBOOK_ID);

  await stepLogin(page, server, 'L1', { state: 'scan', qr: ONE_PIXEL_PNG });
  await expect(page.getByTestId('account-login')).toHaveAttribute('data-step', 'scan');
  await expect(add).toContainText('用豆包手机 App 扫这个二维码');
  await expect(add.getByTestId('account-login-qr')).toHaveAttribute('src', `data:image/png;base64,${ONE_PIXEL_PNG}`);

  const slot = server.machines.find((m) => m.id === MACBOOK_ID)?.capabilities?.accounts?.doubao;
  slot?.accounts.push({ id: 'db-new', label: '豆包', state: 'signed-in', paused: false });
  if (slot !== undefined) slot.activeAccountId = 'db-new';
  await stepLogin(page, server, 'L1', { state: 'completed', accountId: 'db-new' });
  await emitTeam(page, { type: 'machine_presence', machineId: MACBOOK_ID, online: true });
  await add.getByTestId('account-login-done').click();
  await expect(page).toHaveURL(/item=account%3Adoubao/);
  await expect(lead(page).locator('[data-instance-id="account:doubao"]')).toHaveCount(1);
  await expect(detail(page).getByTestId('account-row')).toHaveCount(1);
});

test('the runner menu shows each account with the row Settings uses', async ({ page }) => {
  await mountProdProviders(page);
  await page.goto(`${PAGE}?item=account%3Aclaude`);
  const settingsRow = page.locator(`[data-testid="account-row"][data-host-id="${TW_DEV_ID}"]`);
  const read = async (root: ReturnType<Page['locator']>) => ({
    name: await root.getByTestId('account-name').textContent(),
    plan: await root.getByTestId('account-plan').textContent(),
    current: await root.getByTestId('account-current').count(),
  });
  const inSettings = await read(settingsRow);
  expect(inSettings).toEqual({ name: 'owner@outlook.com', plan: 'Ultra', current: 1 });

  await page.goto('/app');
  await page.getByTestId('sidebar-place-switcher').click();
  await page.getByTestId(`place-option-${TW_DEV_ID}`).hover();
  const menuRow = page.locator('[data-testid="account-switch-item"][data-vendor="claude"]');
  await expect(menuRow).toHaveCount(1);
  expect(await read(menuRow)).toEqual(inSettings);
});
