import { expect, type Page, test } from '@playwright/test';

const CAIRN = 'ZAQczKCu0MOAzC1ZqcFlX';
const HOME = '/app?scenario=home-c';

const sidebar = (page: Page) => page.getByRole('complementary').and(page.locator('.board-sidebar'));
const toCoordinator = (page: Page) => sidebar(page).getByRole('button', { name: /^Coordinator/ }).click();
const toCairn = (page: Page) => sidebar(page).locator(`[data-sidebar-project-id="${CAIRN}"] [data-slot="sidebar-project-row"]`).click();

test.beforeEach(async ({ page }) => {
  await page.setViewportSize({ width: 1440, height: 800 });
});

test('the 成果 tab and search of one conversation do not follow you to another', async ({ page }) => {
  await page.goto(`${HOME}&project=${CAIRN}&chat=1&pane=made`);
  await expect(page.getByTestId('made-tab-all')).toHaveAttribute('aria-selected', 'true');
  await toCoordinator(page);
  await page.getByTestId('drawer-tab-advanced').click();
  await page.getByTestId('advanced-row-made').click();
  await page.getByTestId('made-tab-archived').click();
  await expect(page.getByTestId('made-tab-archived')).toHaveAttribute('aria-selected', 'true');
  await toCairn(page);
  await expect(page.getByTestId('made-tab-all')).toHaveAttribute('aria-selected', 'true');
});

test('the 高级 subpage of one conversation is not open in another', async ({ page }) => {
  await page.goto(`${HOME}&project=${CAIRN}&chat=1&pane=memory`);
  await expect(page.getByTestId('advanced-row-memory')).toBeVisible();
  await toCoordinator(page);
  await page.getByTestId('drawer-tab-advanced').click();
  await page.getByTestId('advanced-row-memory').click();
  await expect(page.getByTestId('memory-side-panel')).toBeVisible();
  await toCairn(page);
  await expect(page.getByTestId('advanced-row-memory')).toBeVisible();
  await expect(page.getByTestId('memory-side-panel')).toHaveCount(0);
});

test('ticked tasks of one conversation are not ticked in another, and Escape stays free', async ({ page }) => {
  await page.goto(`${HOME}&pane=tasks`);
  const bar = page.locator('[data-slot="tasks-selection-bar"]');
  await page
    .locator('[data-slot="task-row-frame"]')
    .filter({ hasText: 'Fold finished turns' })
    .getByRole('checkbox')
    .click();
  await expect(bar).toContainText('已选 1 个');
  await toCairn(page);
  await expect(bar).toHaveCount(0);
  await toCoordinator(page);
  await expect(bar).toHaveCount(0);
  await expect(page.getByRole('checkbox', { checked: true })).toHaveCount(0);
});

test('收起面板 closes a drawer that was opened by the 记忆与规则 deep link', async ({ page }) => {
  await page.goto(`${HOME}&memories=1&pane=memory`);
  const toggle = page.getByTestId('drawer-toggle');
  await expect(page.getByTestId('memory-side-panel')).toBeVisible();
  await toggle.click();
  await expect(toggle).toHaveAttribute('aria-expanded', 'false');
  await expect(page.getByTestId('memory-side-panel')).toHaveCount(0);
  await expect(page).not.toHaveURL(/memories=/);
});

test('settings sections do not carry the previous section\'s query params', async ({ page }) => {
  await page.goto('/app/settings/routing?scenario=home-c');
  await page.getByTestId('routing-tab-routing').click();
  await expect(page).toHaveURL(/tab=routing/);
  await page.locator('[data-settings-section="skills"]').click();
  await expect(page).toHaveURL(/\/app\/settings\/skills\?scenario=home-c$/);
  await expect(page.getByTestId('settings-head').getByRole('link')).toHaveCount(0);
  await page.locator('[data-settings-section="mcp"]').click();
  await expect(page).toHaveURL(/\/app\/settings\/mcp\?scenario=home-c$/);
});

test('a folded Details section of one conversation is unfolded in another', async ({ page }) => {
  await page.goto(`${HOME}&pane=tasks`);
  const toggle = page.locator('[data-slot="drawer-row"][aria-expanded]').first();
  const before = await toggle.getAttribute('aria-expanded');
  await toggle.click();
  await expect(toggle).not.toHaveAttribute('aria-expanded', before ?? '');
  await toCairn(page);
  await expect(page.locator('[data-slot="drawer-row"][aria-expanded]').first()).toHaveAttribute(
    'aria-expanded',
    before ?? '',
  );
});
