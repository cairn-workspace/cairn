import { expect, type Page, test } from '@playwright/test';
import { mockLive } from './chief-home-mock';
import {
  DOUBAO_MODELS,
  MACBOOK_ID,
  MINI_ID,
  mountProdProviders,
  OPENCODE_GO,
  PROD_SOURCES,
  TW_DEV_ID,
} from './providers-prod-mock';
import { enterDirectory } from './provider-picker';
import { accountsRoutes, accountsServer, emitTeam, mountAccounts, stepLogin } from './runner-accounts-fixture';

const PAGE = '/app/settings/routing';
const lead = (page: Page) => page.getByTestId('provider-list-lead');
const entry = (page: Page, id: string) => page.locator(`[data-instance-id="${id}"]`);
const detail = (page: Page) => page.getByTestId('provider-detail');
const ONE_PIXEL_PNG =
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNkYPhfDwAChwGA60e6kgAAAABJRU5ErkJggg==';

async function frameOf(page: Page, id: string) {
  const row = entry(page, id).getByRole('button').first();
  const name = (await row.getAttribute('aria-label')) ?? '';
  await row.click();
  await expect(page).toHaveURL(new RegExp(`item=${encodeURIComponent(id)}`));
  const frame = detail(page);
  await expect(frame.getByRole('heading', { level: 2 })).toHaveText(name);
  return frame.evaluate((root) =>
    ['provider-connection', 'provider-models', 'provider-models-summary'].map(
      (testId) => root.querySelectorAll(`[data-testid="${testId}"]`).length,
    ),
  );
}

test('the list names only what was added, OpenCode Go under 订阅, and each opens one detail with its model list', async ({
  page,
}) => {
  await mountProdProviders(page, 'signed-in');
  await page.goto(PAGE);
  await expect(entry(page, 'account:claude')).toBeVisible();
  await expect(entry(page, 'account:xai')).toHaveCount(0);
  await expect(entry(page, 'account:copilot')).toHaveCount(0);
  await expect(entry(page, 'account:acp:doubao')).toHaveCount(0);
  await expect(lead(page).locator('[data-instance-id="account:doubao"]')).toHaveCount(1);
  await expect(lead(page).locator('[data-instance-id="provider:p-opencode-go"]')).toHaveCount(1);
  await expect(page.getByTestId('provider-instance')).toHaveText(['Antigravity', 'Claude', 'Codex', 'Devin', 'OpenCode', 'CodeBuddy', 'OpenCode Go', '豆包']);

  for (const id of ['account:claude', 'account:doubao'])
    expect(await frameOf(page, id), id).toEqual([1, 1, 1]);
  expect(await frameOf(page, 'provider:p-opencode-go')).toEqual([1, 1, 1]);
  await expect(detail(page).getByTestId('provider-kind')).toHaveText('API key 保存在服务器上');

  await frameOf(page, 'account:doubao');
  const doubao = page.locator(`[data-testid="account-row"][data-host-id="${MACBOOK_ID}"]`);
  await expect(doubao.getByTestId('account-name')).toHaveText('豆包 账号');
  await expect(doubao.getByTestId('account-current')).toHaveCount(0);
  await expect(detail(page)).not.toContainText('未知账号');
  await expect(detail(page).locator('[data-model-id]')).toHaveCount(DOUBAO_MODELS.length);
});

test('a subscription lists the models its runners found, tests them on a runner and keeps only the ones chosen', async ({
  page,
}) => {
  const server = await mountProdProviders(page, 'signed-in');
  await page.goto(PAGE);
  await frameOf(page, 'account:codebuddy');
  const models = detail(page).getByTestId('provider-models');
  const rows = models.locator('[data-model-id]');
  await expect(rows).toHaveCount(12);
  await expect(detail(page).getByTestId('provider-models-summary')).toHaveText('12 个');

  await detail(page).getByTestId('provider-test-all').click();
  await expect(page.getByTestId('model-test-result')).toContainText('12 个模型都回复了，能用。');
  await expect(rows.first()).toHaveAttribute('data-check', 'ok');
  await page.keyboard.press('Escape');

  const saved = page.waitForRequest(
    (request) => request.method() === 'PUT' && request.url().endsWith('/subscription-models/codebuddy'),
  );
  await detail(page).getByRole('button', { name: '移除 Space-Bunny' }).click();
  expect((await saved).postDataJSON().models).not.toContain('space-bunny');
  await expect(rows).toHaveCount(11);
  expect(server.chosenModels.get('codebuddy')?.models).toHaveLength(11);

  await detail(page).getByTestId('provider-pick-upstream').click();
  const picker = page.getByRole('dialog', { name: '从上游选择模型' });
  await expect(picker).toContainText('CodeBuddy · tw-dev · macbook');
  await expect(picker.getByText('space-bunny', { exact: false }).first()).toBeVisible();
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

test('Antigravity offers one 同步账号 that names each account and the runners it would join, and the runner menu offers the same', async ({
  page,
}) => {
  await mountProdProviders(page, 'signed-in');
  await page.goto(`${PAGE}?item=account%3Aantigravity`);
  const sync = detail(page).getByTestId('account-sync-open');
  await expect(sync).toHaveCount(1);
  await expect(sync).toHaveText('同步账号');
  await sync.click();
  const offers = page.getByTestId('account-sync-menu').getByTestId('account-sync-offer');
  await expect(offers).toHaveCount(3);
  await expect(offers.filter({ hasText: 'owner.mini@gmail.com' })).toContainText('加到 tw-dev、macbook.local');
  await offers.filter({ hasText: 'owner.mini@gmail.com' }).click();
  await expect(page.getByRole('dialog', { name: '同步到所有执行机' })).toBeVisible();
  await page.keyboard.press('Escape');

  await page.goto('/app');
  await page.getByTestId('sidebar-place-switcher').click();
  await page.getByTestId(`place-option-${MACBOOK_ID}`).hover();
  const entryPoint = page.getByTestId(`place-accounts-${MACBOOK_ID}`).getByTestId('account-switch-sync');
  await expect(entryPoint).toHaveCount(1);
  await entryPoint.hover();
  const here = page.getByTestId('account-switch-sync-menu').getByTestId('account-sync-offer');
  await expect(here.filter({ hasText: 'owner.mini@gmail.com' })).toContainText('macbook.local');
  for (const caption of await here.allTextContents()) expect(caption).toContain('macbook.local');
  await expect(here.filter({ hasText: 'owner.mba@gmail.com' })).toHaveCount(0);
});

test('OpenCode Go says where its key lives and lines its key row up with an account row', async ({ page }) => {
  await mountProdProviders(page);
  await page.goto(`${PAGE}?item=account%3Acodex`);
  const account = detail(page).getByTestId('account-row').first();
  const [accountName, accountMenu] = await Promise.all([
    account.getByTestId('account-name').boundingBox(),
    account.getByTestId('account-more').boundingBox(),
  ]);
  await page.goto(`${PAGE}?item=provider%3Ap-opencode-go`);
  await expect(detail(page).getByTestId('provider-kind')).toHaveText('API key 保存在服务器上');
  const key = page.getByTestId('provider-key-row');
  await expect(key.getByTestId('account-drag-grip')).toHaveCount(1);
  await expect(key.getByTestId('provider-more-actions')).toHaveCount(1);
  await expect(detail(page).getByTestId('provider-more-actions'), 'the ··· sits on the row, not the head').toHaveCount(1);
  const [keyName, keyMenu] = await Promise.all([
    key.getByRole('button', { name: 'API key' }).boundingBox(),
    key.getByTestId('provider-more-actions').boundingBox(),
  ]);
  if (accountName === null || accountMenu === null || keyName === null || keyMenu === null)
    throw new Error('rows must be measurable');
  expect(Math.abs(keyName.x - accountName.x), 'name edge').toBeLessThanOrEqual(1);
  expect(Math.abs(keyMenu.x + keyMenu.width - (accountMenu.x + accountMenu.width)), 'menu edge').toBeLessThanOrEqual(1);
});

test('OpenCode Go shows its quota beside the key and no connection details, since its protocol and address are fixed', async ({ page }) => {
  await mountProdProviders(page);
  await page.goto(`${PAGE}?item=provider%3Ap-opencode-go`);
  const key = page.getByTestId('provider-key-row');
  await expect(key.getByTestId('provider-key-quota').getByTestId('account-usage-window')).toHaveCount(3);
  await expect(key.getByTestId('provider-key-quota')).toContainText('剩 59%');
  await expect(page.getByTestId('provider-protocol')).toHaveCount(0);
  await expect(detail(page).getByRole('button', { name: /连接设置/ })).toHaveCount(0);
  await expect(detail(page).getByLabel('地址', { exact: true })).toHaveCount(0);
  await expect(detail(page)).not.toContainText('opencode.ai/inference');
});

test('Doubao is added from 添加服务商 with a phone scan and then listed like any subscription', async ({ page }) => {
  const server = await mountProdProviders(page);
  await page.goto(`${PAGE}?item=account%3Aclaude`);
  await expect(entry(page, 'account:doubao')).toHaveCount(0);

  await page.getByTestId('routing-add-provider').click();
  await enterDirectory(page, 'subscription');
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
  });
  const inSettings = await read(settingsRow);
  expect(inSettings).toEqual({ name: 'owner@outlook.com', plan: 'Ultra' });

  await page.goto('/app');
  await page.getByTestId('sidebar-place-switcher').click();
  await page.getByTestId(`place-option-${TW_DEV_ID}`).hover();
  const menuRow = page.locator('[data-testid="account-switch-item"][data-vendor="claude"]');
  await expect(menuRow).toHaveCount(1);
  expect(await read(menuRow)).toEqual(inSettings);
  await expect(menuRow.getByTestId('account-current')).toHaveAttribute('aria-label', '当前使用');
});

type Measured = { name: string; lines: number; clipped: boolean; ellipsis: boolean };
const measureNames = (root: ReturnType<Page['locator']>) =>
  root.getByTestId('account-name').evaluateAll((names) =>
    names.map((name) => {
      const range = document.createRange();
      range.selectNodeContents(name);
      return {
        name: name.textContent ?? '',
        lines: new Set([...range.getClientRects()].map((rect) => Math.round(rect.top))).size,
        clipped: name.scrollWidth > name.clientWidth,
        ellipsis: getComputedStyle(name).textOverflow === 'ellipsis',
      } satisfies Measured;
    }),
  );
const whole = (measured: Measured[]) =>
  measured.filter((m) => m.lines !== 1 || m.clipped || m.ellipsis).map((m) => m.name);
const RAW_ID = /\w+[:_]\w+/;
const MODEL_NAMES = new Map<string, string>(
  [...PROD_SOURCES.flatMap((source) => source.models), ...DOUBAO_MODELS].map((model) => [model.id, model.name]),
);
const clippedLabels = (root: ReturnType<Page['locator']>) =>
  root
    .getByTestId('account-usage-label')
    .evaluateAll((labels) => labels.filter((label) => label.scrollWidth > label.clientWidth).map((label) => label.textContent));

for (const width of [1440, 800] as const) {
  test(`every account name reads whole, every quota window reads as a period, and each grip sits on its name line (${width}px)`, async ({
    page,
  }) => {
    await page.setViewportSize({ width, height: 900 });
    await mountProdProviders(page, 'signed-in');
    await page.goto(PAGE);
    await expect(entry(page, 'account:claude')).toBeVisible();
    const ids = await lead(page)
      .locator('[data-instance-id^="account:"]')
      .evaluateAll((rows) => rows.map((row) => row.getAttribute('data-instance-id') ?? ''));
    expect(ids.length).toBeGreaterThan(4);
    for (const id of ids) {
      await frameOf(page, id);
      const rows = detail(page).getByTestId('account-row');
      expect(whole(await measureNames(rows)), `${id}: names shown whole on one line`).toEqual([]);
      expect(
        (await detail(page).getByTestId('account-usage-label').allTextContents()).filter((label) => RAW_ID.test(label)),
        `${id}: no raw window id`,
      ).toEqual([]);
      expect(await clippedLabels(detail(page)), `${id}: quota windows named whole`).toEqual([]);
      for (const row of await rows.all()) {
        const [grip, name] = await Promise.all([
          row.getByTestId('account-drag-grip').boundingBox(),
          row.getByTestId('account-name').evaluate((el) => {
            const range = document.createRange();
            range.selectNodeContents(el);
            const first = range.getClientRects()[0];
            return first === undefined ? null : { y: first.top, height: first.height };
          }),
        ]);
        if (grip === null || name === null) throw new Error(`${id}: grip and name must be measurable`);
        expect(Math.abs(grip.y + grip.height / 2 - (name.y + name.height / 2)), `${id}: grip on the name line`).toBeLessThanOrEqual(2);
        const runners = await row.getByTestId('account-host').evaluateAll((hosts) =>
          hosts.map((host) => {
            const box = host.getBoundingClientRect();
            return { left: Math.round(box.left), top: Math.round(box.top) };
          }),
        );
        expect(new Set(runners.map((runner) => runner.left)).size, `${id}: runners start at one edge`).toBeLessThanOrEqual(1);
        expect(
          runners.every((runner, index) => index === 0 || runner.top > (runners[index - 1]?.top ?? 0)),
          `${id}: one runner per line`,
        ).toBe(true);
      }
      await expect(rows.getByTestId('account-sync-open'), `${id}: no row carries its own sync`).toHaveCount(0);
      expect(await detail(page).getByTestId('account-sync-open').count(), `${id}: one 同步账号 at most`).toBeLessThanOrEqual(1);
      const shown = await detail(page)
        .getByTestId('provider-model')
        .evaluateAll((chips) => chips.map((chip) => [chip.getAttribute('data-model-id') ?? '', chip.textContent ?? ''] as const));
      for (const [model, text] of shown) {
        const name = MODEL_NAMES.get(model);
        if (name !== undefined && name !== model) expect(text, `${id}: ${model} shows its name`).toContain(name);
      }
    }

    await page.goto('/app');
    for (const host of [MINI_ID, TW_DEV_ID, MACBOOK_ID]) {
      await page.getByTestId('sidebar-place-switcher').click();
      await page.getByTestId(`place-option-${host}`).hover();
      const items = page.getByTestId('account-switch-item');
      await expect(items.first()).toBeVisible();
      expect(whole(await measureNames(items)), `${host} menu: names shown whole on one line`).toEqual([]);
      expect(
        (await page.getByRole('menu').last().getByTestId('account-usage-label').allTextContents()).filter((label) =>
          RAW_ID.test(label),
        ),
        `${host} menu: no raw window id`,
      ).toEqual([]);
      expect(await clippedLabels(page.getByRole('menu').last()), `${host} menu: quota windows named whole`).toEqual([]);
      await page.keyboard.press('Escape');
      await page.keyboard.press('Escape');
    }
  });
}
