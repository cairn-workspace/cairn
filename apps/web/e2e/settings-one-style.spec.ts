import { expect, type Locator, type Page, test } from '@playwright/test';

const settingsDialog = (page: Page) => page.getByRole('dialog', { name: '设置' });

async function fontOf(locator: Locator) {
  return locator.evaluate((node) => {
    const style = getComputedStyle(node);
    return `${style.fontSize} ${style.fontWeight} ${style.color}`;
  });
}

async function destructiveInk(page: Page): Promise<string> {
  return page.evaluate(() => {
    const probe = document.createElement('span');
    probe.style.color = 'var(--destructive)';
    document.body.append(probe);
    const color = getComputedStyle(probe).color;
    probe.remove();
    return color;
  });
}

test('routing: the Coordinator card carries no title above its one row, and the first frequent model is marked 默认 in place of a sentence', async ({
  page,
}) => {
  await page.goto('/app/settings/routing?scenario=routing-settings&tab=routing');
  const settings = settingsDialog(page);
  await expect(settings.getByRole('heading', { name: '常用模型' })).toBeVisible();
  await expect(settings.getByTestId('routing-section').getByRole('heading')).toHaveCount(0);
  await expect(settings.getByText('派任务默认用第 1 个')).toHaveCount(0);
  const rows = settings.getByTestId('frequent-model-row');
  await expect(rows.first().getByTestId('frequent-model-default')).toHaveText('默认');
  await expect(settings.getByTestId('frequent-model-default')).toHaveCount(1);
});

test('role routing matrix: one Coordinator row in its card, without unexplained runtime marks', async ({
  page,
}) => {
  await page.goto('/app/settings/routing?scenario=routing-settings&tab=routing');
  const rows = settingsDialog(page)
    .getByTestId('role-routing-matrix')
    .locator('[data-testid^="role-matrix-row-"]');
  await expect(rows).toHaveCount(1);
  await expect(rows.first()).toHaveAttribute('data-testid', 'role-matrix-row-coordinator');
  await expect(settingsDialog(page).locator('[data-slot="routing-runtime"]')).toHaveCount(0);
});

test('role routing matrix: a rule kept from the old pi runtime stays active, not marked unavailable', async ({
  page,
}) => {
  await page.goto('/app/settings/routing?scenario=routing-settings&tab=routing');
  const coordinator = settingsDialog(page).getByTestId('role-matrix-row-coordinator');
  await expect(coordinator).toBeVisible();
  await expect(coordinator).not.toHaveAttribute('data-unavailable', '');
  await expect(coordinator).not.toContainText('不可用');
});

test('a rule that cannot run: red glyph in issues list, amber row in role matrix, and consistent repair', async ({
  page,
}) => {
  await page.goto('/app/settings/routing?scenario=routing-rule-issues&tab=routing');
  const settings = settingsDialog(page);
  const red = await destructiveInk(page);
  const listed = settings.getByTestId('routing-rule-issues').locator('[data-reason]');
  await expect(listed).toHaveCount(1);
  const row = settings.getByTestId('routing-rule-issue-coordinator');
  const matrixRow = settings.getByTestId('role-matrix-row-coordinator');
  await expect(matrixRow).toHaveAttribute('data-unavailable', '');
  await expect(matrixRow.getByTestId('role-matrix-alert-coordinator')).toBeVisible();
  expect(await row.locator('svg').first().evaluate((svg) => getComputedStyle(svg).color)).toBe(red);
  await expect(row.getByTestId('routing-rule-fix-coordinator')).toHaveText('修复');
  await settings.getByTestId('routing-rule-fix-coordinator').click();
  await expect(page).toHaveURL(/[?&]item=provider%3A/);
  await expect(settings.getByTestId('routing-rule-issues')).toHaveCount(0);
});

test('machines: the opened machine is marked with the rounded landing band inside its card, not a square focus box or a card in the card', async ({
  page,
}) => {
  await page.goto('/app/settings/machines?scenario=machines-master-detail&machine=md-omarchy');
  const row = settingsDialog(page).locator('[data-machine-id="md-omarchy"]');
  await expect(row).toBeVisible();
  await expect(row).toHaveAttribute('aria-current', 'true');
  const look = await row.evaluate((node) => {
    const band = getComputedStyle(node, '::before');
    const probe = document.createElement('span');
    probe.style.backgroundColor = 'var(--spot-soft)';
    document.body.append(probe);
    const fill = getComputedStyle(probe).backgroundColor;
    probe.remove();
    return {
      radius: Number.parseFloat(band.borderTopLeftRadius),
      background: band.backgroundColor,
      fill,
      shadow: getComputedStyle(node).boxShadow,
    };
  });
  expect(look.radius).toBeGreaterThanOrEqual(8);
  expect(look.background).toBe(look.fill);
  expect(look.shadow).toBe('none');
});

test('replace credential: the field is labelled and hinted, and Cancel looks like every other Cancel', async ({
  page,
}) => {
  await page.goto('/app/settings/routing?scenario=providers-fleet&item=provider%3Aprov-anthropic');
  await settingsDialog(page).getByTestId('provider-more-actions').click();
  await page.getByRole('menuitem', { name: /更换凭据/ }).click();
  const dialog = page.getByRole('dialog', { name: '更换凭据' });
  const input = dialog.getByTestId('key-replace-input');
  await expect(input).toBeVisible();
  await expect(dialog.getByText('新的 API key', { exact: true })).toBeVisible();
  expect(await input.getAttribute('placeholder')).toBeTruthy();
  await expect(dialog.getByRole('button', { name: '取消' })).toHaveAttribute(
    'data-variant',
    'secondary',
  );
});

test('remote access: the empty state says why the phone cannot connect and what to do next', async ({
  page,
}) => {
  await page.goto('/app/settings/remote?scenario=01');
  const empty = page.getByTestId('remote-routes-empty');
  await expect(empty).toBeVisible();
  await expect(empty).toContainText('局域网');
  await expect(empty).toContainText('Tailscale');
});

test('chat apps: each platform row offers its connect button, and no name carries an info mark', async ({
  page,
}) => {
  await page.goto('/app/settings/im?scenario=providers-fleet');
  const settings = settingsDialog(page);
  for (const platform of ['slack', 'wechat']) {
    const row = settings.getByTestId(`im-platform-${platform}`);
    await expect(row).toBeVisible();
    await expect(row.getByTestId(`im-connect-${platform}`)).toBeVisible();
    await expect(row.getByRole('button')).toHaveCount(1);
  }
});

test('provider detail: the read-only protocol reads as a value, not as a greyed-out field', async ({
  page,
}) => {
  await page.goto('/app/settings/routing?scenario=providers-fleet&item=provider%3Aprov-relay');
  await settingsDialog(page).getByRole('button', { name: /连接设置/ }).click();
  const protocol = settingsDialog(page).getByTestId('provider-protocol');
  await expect(protocol).toBeVisible();
  const look = await protocol.evaluate((node) => {
    const style = getComputedStyle(node);
    return { border: style.borderTopWidth, background: style.backgroundColor };
  });
  expect(look.border).toBe('0px');
  expect(look.background).toBe('rgba(0, 0, 0, 0)');
});

test('skills sort menu: the check keeps clear of the shortcut letter', async ({ page }) => {
  await page.goto('/app/settings/skills?scenario=08');
  await settingsDialog(page).getByRole('button', { name: /排序/ }).first().click();
  const checked = page.getByRole('menuitemradio', { checked: true });
  await expect(checked).toBeVisible();
  const gap = await checked.evaluate((node) => {
    const key = node.querySelector('[data-testid="menu-key-hint"]')?.getBoundingClientRect();
    const mark = node
      .querySelector('[data-slot="dropdown-menu-radio-item-indicator"] svg')
      ?.getBoundingClientRect();
    return key === undefined || mark === undefined ? -1 : mark.left - key.right;
  });
  expect(gap).toBeGreaterThanOrEqual(8);
});

test('project settings: one window style with Settings, no per-field Save', async ({ page }) => {
  await page.goto('/app/settings/routing?scenario=routing-settings&tab=routing');
  const windowRadius = await settingsDialog(page).evaluate(
    (node) => getComputedStyle(node).borderTopLeftRadius,
  );
  const sectionStyle = await fontOf(settingsDialog(page).getByRole('heading', { name: '常用模型' }));
  await page.goto('/app/project/ZAQczKCu0MOAzC1ZqcFlX/settings?scenario=r2-24c');
  const project = page.getByRole('dialog', { name: '项目设置' });
  await expect(project).toBeVisible();
  expect(await project.evaluate((node) => getComputedStyle(node).borderTopLeftRadius)).toBe(
    windowRadius,
  );
  await expect(project.getByRole('button', { name: /^保存/ })).toHaveCount(0);
  const heading = project.getByRole('heading', { name: '仓库', exact: true });
  await expect(heading).toBeVisible();
  expect(await fontOf(heading)).toBe(sectionStyle);
});
