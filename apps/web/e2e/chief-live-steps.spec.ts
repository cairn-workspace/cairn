import { expect, test } from '@playwright/test';

test.beforeEach(async ({ page }) => {
  await page.addInitScript(() => localStorage.setItem('cairn.locale', 'en'));
});

test('the working row shows the animated Cairn logo loader with concise live status text and offers no steps control', async ({
  page,
}) => {
  await page.goto('/app?scenario=chief-draft');
  const stream = page.getByTestId('chief-stream');
  const dots = stream.getByTestId('typing-dots');
  await expect(dots).toBeVisible();
  await expect(dots.getByTestId('logo-loader')).toHaveCount(1);
  await expect(dots.locator('[data-slot="live-activity"]')).toHaveCount(1);
  await expect(dots.locator('[data-slot="live-activity"]')).not.toHaveText('');
  await expect(dots).toHaveAttribute('aria-label', /.+/);
  await expect(dots).toHaveAttribute('role', 'status');
  await expect(stream.getByRole('button', { name: 'View steps' })).toHaveCount(0);
  await expect(stream.getByTestId('chief-live-notice')).toHaveCount(0);
  await expect(stream.getByTestId('chief-turn-tools')).toHaveCount(0);
  // The channel glyph in the header carries the running state, the same at every width.
  const glyph = page.getByTestId('channel-glyph').locator('[data-chief-mark]');
  await expect(glyph).toHaveAttribute('data-chief-mark', 'run');
  await page.setViewportSize({ width: 390, height: 844 });
  await expect(glyph).toHaveAttribute('data-chief-mark', 'run');
});

test('a running task word carries the spinner ring and inline Running status without duplicating the started task', async ({
  page,
}) => {
  await page.goto('/app?scenario=chief-draft');
  const stream = page.getByTestId('chief-stream');
  const word = stream.locator('a[data-slot="task-mention"]').filter({ has: page.locator('svg[data-glyph="working"]') });
  await expect(word).toHaveCount(1);
  await expect(word.locator('[data-slot="task-mention-status"]')).toHaveText('Running');
  await expect(word).toHaveAccessibleName(/Running/);
});
