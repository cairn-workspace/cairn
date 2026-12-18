import { expect, type Page, test } from '@playwright/test';

const HOME = '/app?scenario=sidebar-ref';

const activeName = (page: Page) =>
  page.evaluate(() => {
    const el = document.activeElement;
    return el === null || el === document.body
      ? 'BODY'
      : (el.getAttribute('data-testid') ?? el.getAttribute('aria-label') ?? el.id);
  });

async function openHome(page: Page) {
  await page.goto(HOME);
  await expect(page.locator('[data-slot="sidebar-project-row"]').first()).toBeVisible();
  await expect(page.getByTestId('sidebar-toggle')).toBeEnabled();
}

async function tabTo(page: Page, match: RegExp) {
  for (let i = 0; i < 60; i++) {
    await page.keyboard.press('Tab');
    if (match.test(await activeName(page))) return;
  }
  throw new Error(`Tab never reached ${match}`);
}

test('one Escape closes the settings dialog while its close button shows its tooltip', async ({ page }) => {
  await page.goto('/app/settings/skills?scenario=sidebar-ref');
  const head = page.getByTestId('settings-head');
  await expect(head).toBeVisible();
  await tabTo(page, /^关闭/);
  await expect(page.locator('[data-slot="tooltip-content"]')).toBeVisible();
  await page.keyboard.press('Escape');
  await expect(head).toHaveCount(0);
});

test('Escape in the empty new-project name closes the dialog and returns focus to its opener', async ({ page }) => {
  await openHome(page);
  await tabTo(page, /^sidebar-new-top$/);
  await page.keyboard.press('Enter');
  const name = page.locator('#prj-new-name');
  await expect(name).toBeFocused();
  await page.keyboard.press('Escape');
  await expect(name).toHaveCount(0);
  await expect(page.getByTestId('sidebar-new-top')).toBeFocused();
});

test('Escape in a filled field leaves the field first and closes the dialog next', async ({ page }) => {
  await openHome(page);
  await tabTo(page, /^sidebar-new-top$/);
  await page.keyboard.press('Enter');
  const name = page.locator('#prj-new-name');
  await name.fill('half typed');
  await page.keyboard.press('Escape');
  await expect(name).toBeVisible();
  await expect(name).not.toBeFocused();
  await page.keyboard.press('Escape');
  await expect(name).toHaveCount(0);
});

test('Escape in the settings search closes its results and hands focus to the dialog', async ({ page }) => {
  await page.goto('/app/settings/skills?scenario=sidebar-ref');
  const search = page.getByRole('combobox', { name: '搜索设置' });
  await search.focus();
  await page.keyboard.type('语');
  await expect(search).toHaveAttribute('aria-expanded', 'true');
  await page.keyboard.press('Escape');
  await expect(search).toHaveAttribute('aria-expanded', 'false');
  await expect(page.getByRole('dialog', { name: '设置' })).toBeFocused();
  await expect(page.getByTestId('settings-head')).toBeVisible();
  await page.keyboard.press('Escape');
  await expect(page.getByTestId('settings-head')).toHaveCount(0);
});

test('Escape in a sidebar row menu returns focus to the row menu button', async ({ page }) => {
  await openHome(page);
  await tabTo(page, /^sidebar-project-menu$/);
  await page.keyboard.press('Enter');
  await expect(page.getByRole('menu')).toBeVisible();
  await page.keyboard.press('Escape');
  await expect(page.getByRole('menu')).toHaveCount(0);
  await expect(page.getByTestId('sidebar-project-menu').first()).toBeFocused();
});

test('Escape and Enter in an inline project rename hand focus back to the row (#5573)', async ({ page }) => {
  await openHome(page);
  const row = page.locator('[data-slot="sidebar-project-row"]').first();
  const name = (await row.getAttribute('title')) ?? (await row.innerText());
  await tabTo(page, /^sidebar-project-menu$/);
  await page.keyboard.press('Enter');
  await page.getByRole('menuitem', { name: '重命名' }).click();
  const field = page.locator('[data-slot="sidebar-rename"] input');
  await expect(field).toBeFocused();
  await page.keyboard.press('Escape');
  await expect(field).toHaveCount(0);
  await expect(page.locator('[data-slot="sidebar-project-row"]').first()).toBeFocused();

  await page.getByTestId('sidebar-project-menu').first().focus();
  await page.keyboard.press('Enter');
  await page.getByRole('menuitem', { name: '重命名' }).click();
  await expect(field).toBeFocused();
  await page.keyboard.type(`${name.trim()} 2`);
  await page.keyboard.press('Enter');
  await expect(field).toHaveCount(0);
  await expect(page.locator('[data-slot="sidebar-project-row"]').first()).toBeFocused();
});
