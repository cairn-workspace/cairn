import { expect, type Page, test } from '@playwright/test';

const HOME = '/app?scenario=home-c&pane=tasks';
const RUNNING_TITLE = 'Orb canary round 7';
const GAP = 6;

const panel = (page: Page) => page.getByRole('complementary', { name: '任务', exact: true });
const runningRow = (page: Page) =>
  panel(page)
    .locator('[data-section="working"] [data-slot="task-row"]')
    .filter({ has: page.locator('[data-slot="task-row-title"]', { hasText: RUNNING_TITLE }) });
const runningChip = (page: Page) =>
  page.getByTestId('chief-stream').getByTestId('task-mention').filter({ hasText: RUNNING_TITLE });

test.use({ reducedMotion: 'reduce' });

test('the task hover card keeps one gap off the task list and off the chat chip', async ({ page }) => {
  await page.goto(HOME);
  await expect(runningRow(page)).toBeVisible();

  await runningRow(page).hover();
  const rowCard = page.getByTestId('task-row-hover-card');
  await expect(rowCard).toBeVisible();
  const [listBox, rowCardBox] = await Promise.all([panel(page).boundingBox(), rowCard.boundingBox()]);
  expect(listBox && rowCardBox).toBeTruthy();
  if (listBox && rowCardBox) {
    expect(Math.abs(listBox.x - (rowCardBox.x + rowCardBox.width) - GAP)).toBeLessThanOrEqual(1);
  }

  await page.mouse.move(700, 120);
  await expect(rowCard).toHaveCount(0);
  await runningChip(page).hover();
  const chipCard = page.getByTestId('task-mention-tip');
  await expect(chipCard).toBeVisible();
  const [chipBox, chipCardBox] = await Promise.all([runningChip(page).boundingBox(), chipCard.boundingBox()]);
  expect(chipBox && chipCardBox).toBeTruthy();
  if (chipBox && chipCardBox) {
    expect(Math.abs(chipBox.y - (chipCardBox.y + chipCardBox.height) - GAP)).toBeLessThanOrEqual(1);
  }
});

for (const theme of ['dark', 'light'] as const) {
  test(`a running task reads in the running colour on the chip, its hover card, the task list and the sidebar (${theme})`, async ({
    page,
  }) => {
    await page.addInitScript((t) => localStorage.setItem('cairn-theme', t), theme);
    await page.goto(HOME);
    await expect(runningRow(page)).toBeVisible();
    const running = await page.evaluate(() => {
      const probe = document.createElement('span');
      probe.style.color = 'var(--running)';
      document.body.append(probe);
      const color = getComputedStyle(probe).color;
      probe.remove();
      return color;
    });
    const colorOf = (locator: ReturnType<Page['locator']>) => locator.evaluate((el) => getComputedStyle(el).color);

    expect(await colorOf(runningChip(page).locator('[data-glyph]'))).toBe(running);
    expect(await colorOf(runningChip(page).locator('[data-slot="task-mention-status"]'))).toBe(running);
    expect(await colorOf(runningRow(page).locator('[data-slot="task-status-icon"] [data-glyph]'))).toBe(running);
    expect(await colorOf(page.locator('[data-slot="running-spinner"] [data-glyph]').first())).toBe(running);

    await runningChip(page).hover();
    const card = page.getByTestId('task-mention-tip');
    await expect(card).toBeVisible();
    expect(await colorOf(card.locator('[data-slot="task-ref-status"]'))).toBe(running);
    expect(await colorOf(card.locator('[data-slot="task-ref-status"] [data-glyph]'))).toBe(running);
  });
}
