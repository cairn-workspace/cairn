import { expect, type Locator, type Page, test } from '@playwright/test';

const CHIEF = '/app?scenario=chief-question';

async function expectTip(page: Page, button: Locator, label: string) {
  await button.hover();
  await expect(page.locator('[data-slot="tooltip-content"]')).toHaveText(label);
  await page.mouse.move(0, 0);
  await expect(page.locator('[data-slot="tooltip-content"]')).toHaveCount(0);
}

// OAR vNext retired the task-detail composer; only the unified Coordinator
// composer remains, so this spec no longer covers a detail-face toolbar.

test('chief composer tools name themselves on hover', async ({ page }) => {
  await page.goto(CHIEF);
  await expectTip(page, page.locator('[data-testid="composer-plus"]:visible'), '更多');
});

test('a tooltip waits for a settled hover instead of appearing at once', async ({ page }) => {
  await page.clock.install();
  await page.goto(CHIEF);
  const tip = page.locator('[data-slot="tooltip-content"]');
  await page.locator('[data-testid="composer-plus"]:visible').hover();
  await page.clock.runFor(300);
  await expect(tip).toHaveCount(0);
  await page.clock.runFor(400);
  await expect(tip).toHaveText('更多');
});

test('a tooltip opens for a pointer resting on its trigger after something covered it for a moment', async ({
  page,
}) => {
  await page.goto(CHIEF);
  const plus = page.locator('[data-testid="composer-plus"]:visible');
  await plus.hover();
  // The element under the still pointer changes for a few frames (a layout shift, an overlay passing over): the
  // trigger gets mouseleave and then mouseenter, and no mousemove follows.
  await page.evaluate(
    () =>
      new Promise<void>((done) => {
        const frame = () => new Promise((next) => requestAnimationFrame(() => requestAnimationFrame(next)));
        const cover = document.createElement('div');
        cover.style.cssText = 'position:fixed;inset:0;z-index:2147483647';
        document.body.append(cover);
        void frame()
          .then(() => cover.remove())
          .then(frame)
          .then(() => done());
      }),
  );
  await expect(page.locator('[data-slot="tooltip-content"]')).toHaveText('更多');
});
