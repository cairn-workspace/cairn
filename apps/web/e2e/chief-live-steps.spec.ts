import { expect, test } from '@playwright/test';

test.beforeEach(async ({ page }) => {
  await page.addInitScript(() => localStorage.setItem('cairn.locale', 'en'));
});

test('the working row is just the typing dots, named for screen readers, and offers no steps control', async ({
  page,
}) => {
  await page.goto('/app?scenario=chief-draft');
  const stream = page.getByTestId('chief-stream');
  const dots = stream.getByTestId('typing-dots');
  await expect(dots).toBeVisible();
  await expect(dots.locator('[data-slot="live-activity"]')).toHaveCount(0);
  await expect(dots).toHaveText('');
  await expect(dots).toHaveAttribute('aria-label', /.+/);
  await expect(dots).toHaveAttribute('role', 'status');
  await expect(stream.getByRole('button', { name: 'View steps' })).toHaveCount(0);
  await expect(stream.getByTestId('chief-live-notice')).toHaveCount(0);
  await expect(stream.getByTestId('chief-turn-tools')).toHaveCount(0);
  // The status mark lives in the phone header since the 3-column port (bdbb65f0f).
  await page.setViewportSize({ width: 390, height: 844 });
  await expect(page.getByTestId('chief-status-mark')).toHaveAttribute('data-state', 'run');
});

test('a running task word carries the spinner ring, with the state in the accessible name only', async ({
  page,
}) => {
  await page.goto('/app?scenario=chief-draft');
  const stream = page.getByTestId('chief-stream');
  const word = stream.locator('a[data-slot="task-mention"]').filter({ has: page.locator('svg[data-glyph="working"]') });
  await expect(word).toHaveCount(1);
  await expect(word).not.toContainText('Running');
  await expect(word).toHaveAccessibleName(/Running/);
});
