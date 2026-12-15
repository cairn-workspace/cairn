import { expect, test } from '@playwright/test';

const QUOTA = '/app?scenario=quota-wait';

test('the quota notice above the composer names the relay lane and the event type', async ({ page }) => {
  await page.goto(QUOTA);
  const banner = page.locator('[data-quota-banner]');

  await expect(banner).toBeVisible();
  await expect(page.locator('[data-home-banner] [data-quota-banner]')).toHaveCount(0);
  await expect(page.locator('[data-quota-banner] + [data-testid="chief-composer-block"]')).toHaveCount(1);
  await expect(banner).toContainText('Relay 186');
  await expect(banner).toContainText('额度用完');
  await expect(banner).toHaveAttribute('data-variant', 'card');
  await expect(banner).toContainText(/Relay 186 额度用完 · \d+ 个任务 · (\d{1,2}月\d{1,2}日 )?\d{2}:\d{2} 恢复/);
  await expect(banner).toContainText('额度恢复前，这些任务停在原处');
});

test('no-suspend baseline: the 01 scenario home has zero quota banners (legacy zero regression)', async ({ page }) => {
  await page.goto('/app?scenario=01');
  await expect(page.getByTestId('home-c')).toBeVisible();
  await expect(page.locator('[data-quota-banner]')).toHaveCount(0);
});

test('s276: QuotaNotice dismiss button hides the banner across reloads and reappears on a new quota event', async ({
  page,
}) => {
  await page.goto(QUOTA);
  const banner = page.locator('[data-quota-banner]');
  await expect(banner).toBeVisible();

  const dismissBtn = page.getByTestId('quota-notice-dismiss');
  await expect(dismissBtn).toBeVisible();
  await dismissBtn.click();
  await expect(banner).toHaveCount(0);

  await page.reload();
  await expect(page.getByTestId('home-c')).toBeVisible();
  await expect(banner).toHaveCount(0);

  await page.evaluate(() => {
    window.localStorage.setItem('cairn.dismissedQuotaNotice', 'stale-fingerprint');
  });
  await page.reload();
  await expect(banner).toBeVisible();
});
