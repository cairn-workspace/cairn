import { expect, type Page, test } from '@playwright/test';

const REMOTE = 'Kd8fG2hJ4mN9pQ1rStUvWx3';
const LIST = '/app/settings/machines?scenario=06';
const DETAIL = `${LIST}&machine=${REMOTE}`;

const row = (page: Page) => page.getByTestId('machine-item').filter({ hasText: 'mea-wsl' });

test('clicking a machine row opens its detail page and back returns to the list', async ({ page }) => {
  await page.goto(LIST);
  await expect(page.getByTestId('machine-detail')).toHaveCount(0);
  await expect(row(page).getByTestId('machine-item-status')).toHaveCount(0);
  await row(page).getByTestId('machine-item-open').click();
  await expect(page).toHaveURL(new RegExp(`item=${REMOTE}`));
  await expect(page.getByTestId('machine-detail')).toBeVisible();
  await expect(page.getByTestId('machine-detail-status')).toHaveText('在线');
  await page.getByTestId('machine-detail-back').click();
  await expect(page.getByTestId('machine-detail')).toHaveCount(0);
  await expect(page).not.toHaveURL(new RegExp(`item=${REMOTE}`));
});

test('menu gate: deletable; evacuate entry is retired', async ({ page }) => {
  await page.goto(DETAIL);

  await row(page).getByTestId('machine-menu').click();
  await expect(page.getByTestId('machine-menu-delete')).toBeEnabled();
  await expect(page.getByTestId('machine-menu-evacuate')).toHaveCount(0);
});

test('menu delete opens a confirm layer first, cancel does not delete', async ({ page }) => {
  await page.goto(DETAIL);
  let deletes = 0;
  page.on('request', (req) => {
    if (req.method() === 'DELETE') deletes += 1;
  });
  await row(page).getByTestId('machine-menu').click();
  await page.getByTestId('machine-menu-delete').click();
  const confirm = page.getByRole('alertdialog', { name: '删除执行机' });
  await expect(confirm).toBeVisible();
  await expect(confirm).toContainText('mea-wsl');
  await confirm.getByRole('button', { name: '取消' }).click();
  await expect(confirm).toBeHidden();
  expect(deletes).toBe(0);
  await expect(page).toHaveURL(new RegExp(`machine=${REMOTE}`));
});

test('a machine with auto tasks paused is marked in the list and its hero and menu offer to resume', async ({
  page,
}) => {
  await page.goto('/app/settings/machines?scenario=runners-order');
  const quiet = page.getByTestId('machine-item').filter({ hasText: 'build-linux' });
  const normal = page.getByTestId('machine-item').filter({ hasText: 'mac-mini' });
  await expect(quiet.getByTestId('machine-item-no-auto-dispatch')).toHaveText('不接自动任务');
  await expect(normal.getByTestId('machine-item-no-auto-dispatch')).toHaveCount(0);
  await normal.getByTestId('machine-menu').click();
  await expect(page.getByTestId('machine-menu-auto-dispatch')).toHaveText(/暂停接自动任务/);
  await page.keyboard.press('Escape');
  await quiet.getByTestId('machine-item-open').click();
  await expect(page.getByTestId('machine-detail-auto-dispatch')).toHaveText('恢复接自动任务');
});
