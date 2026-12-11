import { expect, type Page, test } from '@playwright/test';

const FLEET = 'scenario=providers-fleet';

const settings = (page: Page) => page.getByRole('dialog', { name: '设置' });

test('settings open over the page they were opened from, which stays mounted', async ({ page }) => {
  // The old 任务 › 定时 deep link opens 高级 › 定时 in the drawer (S7: one Advanced list).
  await page.goto(`/app?${FLEET}&pane=tasks&tab=scheduled`);
  await expect(page.getByRole('complementary', { name: '定时' })).toBeVisible();
  const newSchedule = page.locator('[data-route="board"] [data-testid="schedule-new"]');
  await expect(newSchedule).toHaveCount(1);
  await page.getByTestId('sidebar-settings').click();
  await expect(settings(page)).toBeVisible();
  await expect(newSchedule).toHaveCount(1);
  await expect(page.locator('[inert] [data-route="board"] [data-testid="schedule-new"]')).toHaveCount(1);
  const box = await settings(page).boundingBox();
  const view = page.viewportSize();
  expect(box && view && box.width < view.width - 40 && box.height < view.height - 20).toBe(true);
});

test('direct settings URLs open the modal on top of the home', async ({ page }) => {
  await page.goto(`/app/settings/routing?${FLEET}`);
  await expect(settings(page)).toBeVisible();
  await expect(page.locator('[inert] [data-testid="chief-composer-input"]')).toHaveCount(1);
  await settings(page).getByRole('button', { name: '关闭设置' }).click();
  await expect(page).toHaveURL(new RegExp(`/app\\?${FLEET}$`));
  await expect(settings(page)).toHaveCount(0);
});

test('a legacy settings URL opens the modal over the home and closes to it', async ({ page }) => {
  for (const legacy of ['/app/resources/machines', '/app/account']) {
    await page.goto(`${legacy}?${FLEET}`);
    await expect(settings(page)).toBeVisible();
    await expect(page.locator('[inert] [data-testid="chief-composer-input"]')).toHaveCount(1);
    await settings(page).getByRole('button', { name: '关闭设置' }).click();
    await expect(page).toHaveURL(new RegExp(`/app\\?${FLEET}$`));
    await expect(settings(page)).toHaveCount(0);
    await expect(page.getByTestId('chief-composer-input')).toBeVisible();
  }
});

test('browser back closes the modal even after switching sections', async ({ page }) => {
  // tab=scheduled is a one-shot redirect to 高级 → 定时 (S7), so the page under the modal is the plain drawer URL.
  await page.goto(`/app?${FLEET}&pane=memory`);
  await page.getByTestId('sidebar-settings').click();
  await settings(page).locator('[data-settings-section="routing"]').click();
  await settings(page).locator('[data-settings-section="machines"]').click();
  await page.goBack();
  await expect(settings(page)).toHaveCount(0);
  await expect(page).toHaveURL(new RegExp(`/app\\?${FLEET}&pane=memory$`));
});

test('the backdrop closes the modal and focus returns to the gear', async ({ page }) => {
  await page.goto(`/app?${FLEET}`);
  await page.getByTestId('sidebar-settings').focus();
  await page.keyboard.press('Enter');
  await expect(settings(page)).toBeVisible();
  await page.mouse.click(8, 8);
  await expect(settings(page)).toHaveCount(0);
  await expect(page.getByTestId('sidebar-settings')).toBeFocused();
});

test('Escape returns focus to the opener', async ({ page }) => {
  await page.goto(`/app?${FLEET}`);
  await page.getByTestId('sidebar-settings').focus();
  await page.keyboard.press('Enter');
  await expect(settings(page)).toBeVisible();
  await page.keyboard.press('Escape');
  await expect(settings(page)).toHaveCount(0);
  await expect(page.getByTestId('sidebar-settings')).toBeFocused();
});

test('Tab stays inside the modal in both directions', async ({ page }) => {
  await page.goto(`/app/settings/appearance?${FLEET}`);
  await expect(settings(page)).toBeVisible();
  const inside = () =>
    page.evaluate(() => document.activeElement?.closest('[role="dialog"]') !== null);
  for (let i = 0; i < 25; i++) {
    await page.keyboard.press('Tab');
    expect(await inside()).toBe(true);
  }
  for (let i = 0; i < 25; i++) {
    await page.keyboard.press('Shift+Tab');
    expect(await inside()).toBe(true);
  }
});

test('the dialog is labelled by its title', async ({ page }) => {
  await page.goto(`/app/settings/appearance?${FLEET}`);
  await expect(settings(page)).toHaveAttribute('aria-modal', 'true');
  await expect(settings(page)).toHaveAccessibleName('设置');
});

test('groups follow the design: top account, models & execution, connections, security', async ({
  page,
}) => {
  await page.goto(`/app/settings/appearance?${FLEET}`);
  const nav = settings(page).getByRole('navigation', { name: '设置分区' });
  await expect(nav).not.toContainText('通用');
  await expect(nav).toContainText('模型与执行');
  await expect(nav).toContainText('连接');
  await expect(nav).toContainText('安全');
  await expect(nav).not.toContainText('数据与备份');
  await expect(nav).not.toContainText('消息');
  await expect(nav.locator('[data-slot="separator"]')).toHaveCount(0);
  const order = await nav.locator('[data-settings-section]').evaluateAll((els) =>
    els.map((el) => el.getAttribute('data-settings-section')),
  );
  expect(order.indexOf('secrets')).toBeGreaterThan(order.indexOf('mcp'));
  expect(order).not.toContain('backup');
  expect(order).toContain('remote');
  expect(order).toContain('routing');
  expect(order).not.toContain('work-routing');
  expect(order).not.toContain('appearance');
});

test('phone: full screen with the title row and a section tab strip', async ({ page }) => {
  await page.setViewportSize({ width: 390, height: 844 });
  await page.goto(`/app/settings?${FLEET}`);
  await expect(settings(page)).toBeVisible();
  // The sheet scales in; measure the frame it settles on.
  await expect.poll(() => settings(page).boundingBox()).toMatchObject({ x: 0, y: 0, width: 390, height: 844 });
  await expect(page.getByTestId('settings-tabs')).toBeVisible();
  await expect(settings(page).getByTestId('settings-head')).toHaveText('账号');
});

test('the machines nav row carries the online count as its description, not as a visible badge', async ({
  page,
}) => {
  await page.goto('/app/settings/appearance?scenario=home-c');
  const row = settings(page).locator('nav [data-settings-section="machines"]');
  await expect(row).toHaveText('执行机');
  await expect(row).toHaveAttribute('aria-description', '1/2 台执行机在线');
});
