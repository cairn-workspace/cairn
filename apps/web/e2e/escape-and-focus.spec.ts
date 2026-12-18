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

test('Escape closes Settings even when background sidebar or settings sections render Disclosure', async ({
  page,
}) => {
  await openHome(page);
  await page.getByTestId('sidebar-settings').click();
  const dlg = page.getByRole('dialog', { name: '设置' });
  await expect(dlg).toBeVisible();
  await page.keyboard.press('Escape');
  await expect(dlg).toHaveCount(0);
  await expect(page.getByTestId('sidebar-settings')).toBeFocused();

  for (const section of ['mcp', 'im']) {
    await page.goto(`/app/settings/${section}?scenario=sidebar-ref`);
    await expect(dlg).toBeVisible();
    await page.getByTestId('settings-head').click();
    await page.keyboard.press('Escape');
    await expect(dlg).toHaveCount(0);
  }
});

test('Escape in Settings closes open sub-dialogs or popovers before exiting Settings, and empty search exits directly', async ({
  page,
}) => {
  await page.goto('/app/settings/account?scenario=providers-fleet');
  const dlg = page.getByRole('dialog', { name: '设置' });
  await expect(dlg).toBeVisible();

  await dlg.getByRole('combobox', { name: '语言' }).click();
  await expect(page.getByRole('listbox')).toBeVisible();
  await page.keyboard.press('Escape');
  await expect(page.getByRole('listbox')).toHaveCount(0);
  await expect(dlg).toBeVisible();

  const search = dlg.getByRole('combobox', { name: '搜索设置' });
  await search.focus();
  await page.keyboard.press('Escape');
  await expect(dlg).toHaveCount(0);

  await page.goto('/app/settings/routing?scenario=providers-fleet');
  await expect(dlg).toBeVisible();
  await dlg.getByRole('button', { name: '添加服务商' }).click();
  const nested = page.getByRole('dialog', { name: '添加服务商' });
  await expect(nested).toBeVisible();
  await page.keyboard.press('Escape');
  await expect(nested).toHaveCount(0);
  await expect(dlg).toBeVisible();
  await page.keyboard.press('Escape');
  await expect(dlg).toHaveCount(0);
});
