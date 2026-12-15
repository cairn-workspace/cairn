import { expect, test } from '@playwright/test';

// Since the 3-column port (bdbb65f0f) the desktop model chip sits on the drawer's 高级 → 模型 row; the meter stays in the
// composer, just before send.
test('the context meter sits before send in the composer and opens its reading', async ({ page }) => {
  await page.goto('/app?scenario=chief-draft');
  const home = page.getByTestId('home-c');
  const composer = home.locator('.chief-composer');
  const meter = composer.getByTestId('composer-context-meter');
  await expect(meter).toBeVisible();
  await expect(meter).toHaveAttribute('data-percent', '24');
  await expect(composer.getByTestId('composer-model-chip')).toHaveCount(0);
  const meterBox = await meter.boundingBox();
  const sendBox = await composer.getByTestId('chief-composer-send').boundingBox();
  expect(meterBox).not.toBeNull();
  expect(sendBox).not.toBeNull();
  expect((meterBox?.x ?? 0) + (meterBox?.width ?? 0)).toBeLessThanOrEqual((sendBox?.x ?? 0) + 1);

  await meter.click();
  const panel = page.getByTestId('context-panel');
  await expect(panel).toBeVisible();
  await expect(panel.getByTestId('context-panel-reading')).toHaveText('48K / 200K');
  await expect(panel.getByTestId('context-panel-compact')).toContainText('70K');
});

test('the narrow plus menu lists context above the model row', async ({ page }) => {
  await page.setViewportSize({ width: 390, height: 844 });
  await page.goto('/app?scenario=chief-draft');
  await page.getByTestId('composer-plus').click();
  const meter = page.getByTestId('composer-context-meter');
  await expect(meter).toBeVisible();
  await expect(meter.getByTestId('context-panel-reading')).toHaveText('48K / 200K');
  const meterBox = await meter.boundingBox();
  const modelBox = await page.getByTestId('composer-model-row').boundingBox();
  expect(meterBox).not.toBeNull();
  expect(modelBox).not.toBeNull();
  expect((meterBox?.y ?? 0) + (meterBox?.height ?? 0)).toBeLessThanOrEqual((modelBox?.y ?? 0) + 1);
  expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true);
});
