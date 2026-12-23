import { expect, type Page, test } from '@playwright/test';

const MACHINES = '/app/resources/machines?scenario=06';
const TAILSCALE_URL = 'https://studio-mac.tail4c2a.ts.net';

async function openDialog(page: Page, path = MACHINES) {
  await page.goto(path);
  await page.getByRole('button', { name: '添加执行机' }).click();
  const dialog = page.getByRole('dialog', { name: '添加执行机' });
  await expect(dialog).toBeVisible();
  return dialog;
}

test('the desktop tab guides installing Cairn desktop and connecting back with one-click copy', async ({
  page,
  context,
}) => {
  await context.grantPermissions(['clipboard-read', 'clipboard-write']);
  const dialog = await openDialog(page);
  await expect(dialog).toHaveAccessibleName('添加执行机');
  await expect(dialog.getByTestId('tailscale-ready')).toHaveText(
    `已连通，另一台电脑用这个地址连回来：${TAILSCALE_URL}`,
  );
  const desktopTab = dialog.getByRole('tab', { name: '安装桌面端' });
  const cliTab = dialog.getByRole('tab', { name: '仅装命令行' });
  await expect(desktopTab).toHaveAttribute('aria-selected', 'true');
  await expect(cliTab).toHaveAttribute('aria-selected', 'false');

  const downloadLink = dialog.getByRole('link', { name: '下载 Cairn 桌面端 →' });
  await expect(downloadLink).toHaveAttribute(
    'href',
    'https://github.com/xiechimon/cairn/releases/latest',
  );
  await expect(dialog.locator('code')).toHaveCount(1);
  await expect(dialog.locator('code').first()).toHaveText(TAILSCALE_URL);
  await dialog.getByRole('button', { name: '复制' }).first().click();
  await expect
    .poll(() => page.evaluate(() => navigator.clipboard.readText()))
    .toBe(TAILSCALE_URL);
  await expect(dialog.getByTestId('desktop-connect-hint')).toContainText(
    '那台电脑会自动作为执行机接入。',
  );
});

test('the start command carries the checked Tailscale address, not the page origin', async ({
  page,
}) => {
  const dialog = await openDialog(page);
  await dialog.getByRole('tab', { name: '仅装命令行' }).click();
  await expect(dialog.getByTestId('enrollment-code-hint')).toHaveText(
    '终端会显示一个批准码。把它填在下面，确认把那台电脑接入当前 Cairn 主机。',
  );
  const commands = dialog.locator('code');
  await expect(commands).toHaveCount(2);
  await expect(commands.nth(0)).toHaveText(`curl -fsSL ${TAILSCALE_URL}/install-runner.sh | sh`);
  await expect(commands.nth(1)).toHaveText(`cairn-runner start --server ${TAILSCALE_URL}`);
  expect(new URL(page.url()).origin).not.toBe(TAILSCALE_URL);
  await expect(dialog.getByText('有条件时优先使用云主机', { exact: false })).toHaveCount(0);
  await expect(
    dialog.getByRole('button', { name: '在云服务器上运行？改用 API key 注册' }),
  ).toHaveCount(0);
  await expect(dialog.getByRole('link', { name: '获取 API key →' })).toHaveCount(0);
  const browserLink = dialog.getByRole('link', { name: '浏览器授权注册 →' });
  await expect(browserLink).toHaveText('浏览器授权注册 →');
  await expect(browserLink).toHaveAttribute('href', '/app/machines/authorize?scenario=06');
});

test('the approval code from the terminal approves the computer inside the dialog', async ({
  page,
}) => {
  let confirmed: unknown = null;
  await page.route('{http,https}://*/api/machine/enroll/confirm', async (route) => {
    confirmed = route.request().postDataJSON();
    await route.fulfill({ status: 200, json: { machine: {} } });
  });
  const dialog = await openDialog(page);
  await dialog.getByRole('tab', { name: '仅装命令行' }).click();
  const approve = dialog.getByRole('button', { name: '批准', exact: true });
  const code = dialog.getByRole('textbox', { name: '批准码' });
  await code.fill('k7f3');
  await expect(approve).toBeDisabled();
  await code.fill('k7f3-q9xm');
  await approve.click();
  await expect.poll(() => confirmed).toEqual({ code: 'K7F3-Q9XM' });
  await expect(code).toHaveValue('');
});

test('family law: X, Escape and backdrop dismiss; panel clicks do not', async ({ page }) => {
  let dialog = await openDialog(page);
  await dialog.getByRole('button', { name: '关闭' }).click();
  await expect(page.getByRole('dialog', { name: '添加执行机' })).toBeHidden();

  dialog = await openDialog(page);
  await page.keyboard.press('Escape');
  await expect(page.getByRole('dialog', { name: '添加执行机' })).toBeHidden();

  dialog = await openDialog(page);
  await dialog.getByTestId('dialog-head').click();
  await expect(page.getByRole('dialog', { name: '添加执行机' })).toBeVisible();
  await page.mouse.click(20, 20);
  await expect(page.getByRole('dialog', { name: '添加执行机' })).toBeHidden();
});

test('copy buttons write their command to the clipboard', async ({ page, context }) => {
  await context.grantPermissions(['clipboard-read', 'clipboard-write']);
  const dialog = await openDialog(page);
  await dialog.getByRole('tab', { name: '仅装命令行' }).click();
  const copy = dialog.getByRole('button', { name: '复制' });
  await copy.first().click();
  await expect
    .poll(() => page.evaluate(() => navigator.clipboard.readText()))
    .toBe(`curl -fsSL ${TAILSCALE_URL}/install-runner.sh | sh`);
  await copy.nth(1).click();
  await expect
    .poll(() => page.evaluate(() => navigator.clipboard.readText()))
    .toBe(`cairn-runner start --server ${TAILSCALE_URL}`);
});

test('manual setup commands remain available without Tailscale while Tailscale states stay explicit', async ({
  page,
}) => {
  const missing = await openDialog(page, `${MACHINES}&tailscale=not-installed`);
  const pageOrigin = new URL(page.url()).origin;
  await expect(missing.getByTestId('add-machine-mode-tabs').getByRole('tab')).toHaveText([
    '安装桌面端',
    '仅装命令行',
  ]);
  await expect(missing.locator('code').first()).toContainText(new URL(page.url()).origin);
  await expect(missing.getByText('这台电脑尚未安装 Tailscale。', { exact: false })).toBeVisible();
  await expect(missing.getByRole('link', { name: '下载 Tailscale →' })).toHaveAttribute(
    'href',
    'https://tailscale.com/download',
  );
  await expect(missing.getByRole('button', { name: '重新检查' })).toBeVisible();
  await expect(missing.getByRole('button', { name: '完成' })).toBeEnabled();

  await missing.getByRole('tab', { name: '仅装命令行' }).click();
  await expect(missing.locator('code').nth(1)).toHaveText(`cairn-runner start --server ${pageOrigin}`);
  const missingCode = missing.getByRole('textbox', { name: '批准码' });
  await expect(missingCode).toHaveAttribute('placeholder', 'XXXX-XXXX');
  await missingCode.fill('k7f3-q9xm');
  await expect(missing.getByRole('button', { name: '批准', exact: true })).toBeEnabled();

  const off = await openDialog(page, `${MACHINES}&tailscale=off`);
  await expect(off.getByText('点「开启」后', { exact: false })).toBeVisible();
  await expect(off.locator('code').first()).toHaveText(pageOrigin);
  await expect(off.getByRole('button', { name: '开启' })).toBeVisible();
  await expect(off.getByRole('button', { name: '完成' })).toBeEnabled();

  const operator = await openDialog(page, `${MACHINES}&tailscale=needs-operator`);
  await expect(operator.locator('code')).toHaveText([
    pageOrigin,
    'sudo tailscale set --operator=$USER',
  ]);
  await expect(operator.getByRole('button', { name: '重试' })).toBeVisible();
});
