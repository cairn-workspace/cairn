import { expect, type Page, test } from '@playwright/test';

const AUTHORIZE = '/app/machines/authorize';
const POLL = '**/api/machine/enroll/poll';
const TAILSCALE = '**/api/remote/tailscale';
const TAILSCALE_URL = 'https://studio-mac.tail4c2a.ts.net';

async function pollSays(page: Page, body: Record<string, unknown>): Promise<void> {
  await page.route(POLL, (route) => route.fulfill({ status: 200, json: body }));
}

function card(page: Page) {
  return page.getByRole('region', { name: '授权执行机' });
}

test('arriving with no params → the start command for the checked Tailscale address, with copy and a way back', async ({ page, context }) => {
  await context.grantPermissions(['clipboard-read', 'clipboard-write']);
  await page.route(TAILSCALE, (route) =>
    route.fulfill({ status: 200, json: { state: 'ready', url: TAILSCALE_URL, consentUrl: null } }),
  );
  await page.goto(AUTHORIZE);
  await expect(page.locator('.authorize-backdrop')).toBeVisible();
  await expect(page.getByRole('heading', { name: '授权执行机' })).toBeVisible();
  const command = `cairn start --server ${TAILSCALE_URL}`;
  await expect(card(page).locator('code')).toHaveText([
    'curl -fsSL https://raw.githubusercontent.com/xiechimon/cairn/main/scripts/install-runner.sh | sh',
    command,
  ]);
  await card(page).getByRole('button', { name: '复制', exact: true }).nth(1).click();
  await expect.poll(() => page.evaluate(() => navigator.clipboard.readText())).toBe(command);
  await page.getByRole('link', { name: '← 返回执行机' }).click();
  await page.waitForURL((u) => u.pathname === '/app/settings/machines');
});

test('without Tailscale ready, the page shows origin commands and 8-character approval code input', async ({
  page,
}) => {
  await page.route(TAILSCALE, (route) =>
    route.fulfill({ status: 200, json: { state: 'not-connected', url: null, consentUrl: null } }),
  );
  await page.goto(AUTHORIZE);
  const origin = new URL(page.url()).origin;
  await expect(card(page).locator('code')).toHaveText([
    'curl -fsSL https://raw.githubusercontent.com/xiechimon/cairn/main/scripts/install-runner.sh | sh',
    `cairn start --server ${origin}`,
  ]);
  const code = card(page).getByRole('textbox', { name: '批准码' });
  const approve = card(page).getByRole('button', { name: '批准', exact: true });
  await expect(code).toHaveAttribute('placeholder', 'XXXX-XXXX');
  await code.fill('k7f3');
  await expect(approve).toBeDisabled();
  await code.fill('k7f3-q9xm');
  await expect(approve).toBeEnabled();
  await expect(card(page)).toContainText('正使用当前页面地址注册');
});

test('before the first poll answers, confirm is disabled and says it is connecting', async ({ page }) => {
  await page.route(POLL, () => {});
  await page.goto(`${AUTHORIZE}?enroll=e2e-enroll`);
  await expect(page.getByRole('button', { name: '正在连接执行机…' })).toBeDisabled();
});

test('a failed confirm says what to do in a sentence and keeps the server text out of it', async ({ page }) => {
  await pollSays(page, { status: 'pending' });
  await page.route('**/api/machine/enroll/confirm', (route) =>
    route.fulfill({ status: 403, json: { error: 'enrollment team mismatch' } }),
  );
  await page.goto(`${AUTHORIZE}?enroll=e2e-enroll`);
  await page.getByRole('button', { name: '确认授权' }).click();
  const alert = card(page).getByRole('alert');
  await expect(alert).toHaveText(
    '授权未成功，请重试。仍然失败时，在执行机上重新运行 cairn start。',
  );
  await expect(alert).toHaveAttribute('title', 'enrollment team mismatch');
  await expect(page.getByRole('button', { name: '确认授权' })).toBeEnabled();
});

test('a confirm that lost a race to another tab shows the authorized face, and an expired one the expired face', async ({
  page,
}) => {
  await pollSays(page, { status: 'pending' });
  let status = 409;
  await page.route('**/api/machine/enroll/confirm', (route) =>
    route.fulfill({ status, json: { error: 'x' } }),
  );
  await page.goto(`${AUTHORIZE}?enroll=e2e-enroll`);
  await page.getByRole('button', { name: '确认授权' }).click();
  await expect(card(page)).toContainText('授权完成，执行机已注册。');
  await expect(card(page).getByRole('alert')).toHaveCount(0);
  status = 404;
  await page.goto(`${AUTHORIZE}?enroll=e2e-other`);
  await page.getByRole('button', { name: '确认授权' }).click();
  await expect(card(page)).toContainText('授权链接已过期');
});

test('a poll that cannot reach the server says so under the disabled button', async ({ page }) => {
  await page.route(POLL, (route) => route.abort());
  await page.goto(`${AUTHORIZE}?enroll=e2e-enroll`);
  await expect(page.getByRole('button', { name: '正在连接执行机…' })).toBeDisabled();
  await expect(card(page).getByRole('status')).toHaveText('无法连接服务器，正在重试。请检查网络。');
});

test('?enroll=<id> + poll=pending → pending face (copy + confirm-authorization button)', async ({ page }) => {
  await pollSays(page, { status: 'pending' });
  await page.goto(`${AUTHORIZE}?enroll=e2e-enroll`);
  await expect(page.getByText('有一台执行机请求接入当前 Cairn 主机。')).toBeVisible();
  await expect(page.getByRole('button', { name: '确认授权' })).toBeEnabled();
});

test('?enroll=<id> + poll=expired → expired face (copy, no button)', async ({ page }) => {
  await pollSays(page, { status: 'expired' });
  await page.goto(`${AUTHORIZE}?enroll=e2e-enroll`);
  await expect(card(page)).toContainText('授权链接已过期。在执行机上重新运行 cairn start 获取新链接。');
  await expect(card(page).getByRole('button')).toHaveCount(0);
});

test('?enroll=<id> + poll=authorized → done face, with no machine id', async ({ page }) => {
  await pollSays(page, {
    status: 'authorized',
    machine: {
      machineId: 'e2e-machine-id',
      token: 'e2e-token',
      teamId: 'e2e-team',
      serverUrl: 'http://127.0.0.1:1',
    },
  });
  await page.goto(`${AUTHORIZE}?enroll=e2e-enroll`);
  await expect(page.getByText('授权完成，执行机已注册。')).toBeVisible();
  await expect(card(page)).not.toContainText('e2e-machine-id');
});
test('pending with a name → name row, self-report warning, done copy names the machine', async ({ page }) => {
  let authorized = false;
  await page.route(POLL, (route) =>
    route.fulfill({
      status: 200,
      json: authorized
        ? {
            status: 'authorized',
            machine: {
              machineId: 'e2e-machine-id',
              token: 'e2e-token',
              teamId: 'e2e-team',
              serverUrl: 'http://127.0.0.1:1',
            },
          }
        : { status: 'pending', name: 'omarchy' },
    }),
  );
  await page.route('**/api/machine/enroll/confirm', (route) => {
    authorized = true;
    return route.fulfill({
      status: 200,
      json: {
        machine: {
          machineId: 'e2e-machine-id',
          token: 'e2e-token',
          teamId: 'e2e-team',
          serverUrl: 'http://127.0.0.1:1',
        },
      },
    });
  });
  await page.goto(`${AUTHORIZE}?enroll=e2e-enroll`);
  await expect(card(page).getByText('执行机名称')).toBeVisible();
  await expect(card(page).getByText('omarchy')).toBeVisible();
  await expect(card(page)).toContainText('名字是那台电脑自己报的');
  await page.getByRole('button', { name: '确认授权' }).click();
  await expect(page.getByText('授权完成，omarchy 已注册为执行机。')).toBeVisible();
});

test('the commands stay on one line each and the page buttons are full-size', async ({ page }) => {
  await page.route(TAILSCALE, (route) =>
    route.fulfill({ status: 200, json: { state: 'ready', url: TAILSCALE_URL, consentUrl: null } }),
  );
  await page.goto(AUTHORIZE);
  const codes = card(page).locator('code');
  await expect(codes).toHaveCount(2);
  for (const code of await codes.all()) {
    const lines = await code.evaluate((node) => {
      const style = getComputedStyle(node);
      return node.getBoundingClientRect().height / Number.parseFloat(style.lineHeight);
    });
    expect(lines).toBeLessThan(1.5);
  }
  for (const button of await card(page).getByRole('button').all()) {
    const box = await button.boundingBox();
    expect(box?.height ?? 0).toBeGreaterThanOrEqual(32);
  }
});

test('a command wider than its field is a labelled stop that Tab reaches and the arrow keys scroll', async ({
  page,
}) => {
  await page.route(TAILSCALE, (route) =>
    route.fulfill({ status: 200, json: { state: 'ready', url: TAILSCALE_URL, consentUrl: null } }),
  );
  await page.goto(AUTHORIZE);
  const field = card(page).getByRole('region', { name: '可横向滚动的命令' }).first();
  await expect(field).toContainText('curl');
  await expect(field).toHaveAttribute('tabindex', '0');
  for (let press = 0; press < 12; press += 1) {
    if (await field.evaluate((node) => node === document.activeElement)) break;
    await page.keyboard.press('Tab');
  }
  await expect(field).toBeFocused();
  await page.keyboard.press('ArrowRight');
  await expect.poll(() => field.evaluate((node) => node.scrollLeft)).toBeGreaterThan(0);
});
