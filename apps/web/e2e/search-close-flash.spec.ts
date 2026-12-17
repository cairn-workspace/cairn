import { expect, type Page, test } from '@playwright/test';
import { pressAndExpect } from './helpers.js';

const BOARD = '/app?scenario=01';

const PANEL_SEL = '[role="dialog"][aria-label="搜索"]';
const panel = (page: Page) => page.getByRole('dialog', { name: '搜索' });

async function openPanel(page: Page) {
  await expect(page.getByRole('complementary')).toBeVisible();
  await pressAndExpect(page, 'Control+k', panel(page));
}

async function settleEnter(page: Page) {
  await expect(panel(page)).toHaveCSS('transform', 'none');
  await page.waitForTimeout(300);
}

/** The panel's opacity on every frame for `durationMs`; null once it is gone. */
function sampleFrames(page: Page, durationMs: number) {
  return page.evaluate(
    ({ sel, ms }) => {
      const out: { t: number; op: number | null }[] = [];
      const t0 = performance.now();
      return new Promise<typeof out>((resolve) => {
        function snap() {
          const el = document.querySelector(sel);
          out.push({
            t: Math.round(performance.now() - t0),
            op: el ? Number(getComputedStyle(el).opacity) : null,
          });
          if (performance.now() - t0 < ms) requestAnimationFrame(snap);
          else resolve(out);
        }
        requestAnimationFrame(snap);
      });
    },
    { sel: PANEL_SEL, ms: durationMs },
  );
}

test('Ctrl+K opens and closes in one frame: the panel is never part-transparent', async ({ page }) => {
  await page.goto(BOARD);
  await expect(page.getByRole('complementary')).toBeVisible();

  const openP = sampleFrames(page, 400);
  await page.keyboard.press('Control+k');
  const opening = await openP;
  await expect(panel(page)).toBeVisible();
  const shown = opening.filter((f) => f.op != null);
  expect(shown.length, 'the panel never appeared').toBeGreaterThan(0);
  for (const f of shown) expect(f.op, `opening frame at t=${f.t}ms`).toBe(1);

  const closeP = sampleFrames(page, 400);
  await page.keyboard.press('Control+k');
  const closing = await closeP;
  await expect(panel(page)).toBeHidden({ timeout: 3000 });
  for (const f of closing) {
    if (f.op == null) break;
    expect([0, 1], `closing frame at t=${f.t}ms`).toContain(f.op);
  }
});

test('triple click: close→open lands on open with the input focused', async ({ page }) => {
  await page.goto(BOARD);
  await openPanel(page);
  await settleEnter(page);

  await page.keyboard.press('Control+k');
  await page.keyboard.press('Control+k');
  await expect(panel(page)).toBeVisible({ timeout: 3000 });
  await expect(panel(page).getByRole('combobox')).toBeFocused({ timeout: 3000 });
});
