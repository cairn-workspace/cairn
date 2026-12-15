import { expect, test } from '@playwright/test';

test('a dialog opened from Settings dims the Settings window under it', async ({ page }) => {
  await page.goto('/app/settings/routing?scenario=01');
  await page.getByTestId('routing-add-provider').click();
  await expect(page.getByRole('dialog', { name: '添加服务商' })).toBeVisible();
  const overlays = page.locator('[data-slot="dialog-overlay"]');
  await expect(overlays).toHaveCount(2);
  const top = await overlays.last().evaluate((el) => getComputedStyle(el).backgroundColor);
  expect(top).not.toBe('rgba(0, 0, 0, 0)');
  expect(top).not.toBe('transparent');
});
