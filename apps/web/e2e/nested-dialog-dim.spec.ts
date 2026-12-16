import { expect, test } from '@playwright/test';

test('a dialog opened from Settings dims the Settings window under it', async ({ page }) => {
  await page.goto('/app/settings/routing?scenario=01');
  await page.getByTestId('routing-add-provider').click();
  const child = page.getByRole('dialog', { name: '添加服务商' });
  await expect(child).toBeVisible();

  const overlays = page.locator('[data-slot="dialog-overlay"]');
  await expect(overlays).toHaveCount(2);
  const top = await overlays.last().evaluate((el) => getComputedStyle(el).backgroundColor);
  expect(top).not.toBe('rgba(0, 0, 0, 0)');
  expect(top).not.toBe('transparent');

  const settings = page.getByRole('dialog', { name: '设置' });
  const settingsBox = (await settings.boundingBox())!;
  const hit = await page.evaluate(
    ({ x, y }) => document.elementFromPoint(x, y)?.getAttribute('data-slot') ?? null,
    { x: settingsBox.x + 24, y: settingsBox.y + 24 },
  );
  expect(hit).toBe('dialog-overlay');

  await page.mouse.click(settingsBox.x + 24, settingsBox.y + 24);
  await expect(child).toBeHidden();
  await expect(settings).toBeVisible();
});
