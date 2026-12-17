import { expect, type Locator, type Page, test } from '@playwright/test';
import { pressAndExpect } from './helpers.js';
import { decodePng, type DecodedPng } from './png.js';

const BOARD = '/app?scenario=01';

const panel = (page: Page) => page.getByRole('dialog', { name: '搜索' });
const input = (page: Page) => panel(page).getByRole('combobox');

const litPill = (page: Page) =>
  page.getByRole('complementary', { includeHidden: true }).locator('[aria-current="page"]');

/** Background of the selected row (Paper Grouped sidebar: the row itself
 *  carries the sheet fill; the ::before pill layer retired). */
function pillBg(locator: Locator) {
  return locator.evaluate((el) => getComputedStyle(el).backgroundColor);
}

function isLit(locator: Locator) {
  return locator.evaluate((el) => {
    const probe = document.createElement('span');
    probe.style.color = 'var(--menu-hover)';
    document.documentElement.append(probe);
    const lit = getComputedStyle(probe).color;
    probe.remove();
    return getComputedStyle(el).backgroundColor === lit;
  });
}

const TRANSPARENT = 'rgba(0, 0, 0, 0)';

/** Tallest vertical run of lit pixels in the rect [x0,x1) × [y0,y1), counted
 *  in device pixels. The caret (--text-primary, near white) clears the luma
 *  threshold on its own column; the placeholder glyph it sits on (--text-secondary)
 *  stays under it, so a clipped caret reads as a short run and a whole one as
 *  the input's full height. */
function tallestRun(img: DecodedPng, x0: number, y0: number, x1: number, y1: number): number {
  let best = 0;
  for (let x = x0; x < x1; x += 1) {
    let run = 0;
    for (let y = y0; y < y1; y += 1) {
      const [r, g, b] = img.px(x, y);
      run = 0.2126 * r + 0.7152 * g + 0.0722 * b > 140 ? run + 1 : 0;
      if (run > best) best = run;
    }
  }
  return best;
}

async function openPanel(page: Page) {
  // expanded rows OR rail rows — both live inside the complementary landmark
  await expect(page.getByRole('complementary')).toBeVisible();
  await pressAndExpect(page, 'Meta+k', panel(page));
}

test('⌘K focuses the input — direct typing produces results', async ({ page }) => {
  await page.goto(BOARD);
  await openPanel(page);

  const field = input(page);
  await expect(field).toBeFocused(); // caret in the box, no click needed

  // keys go straight to the panel: the fixture probe todo filters in
  await page.keyboard.type('r3 lifecycle probe');
  const rows = panel(page).locator('[data-row-kind="todo"]');
  await expect(rows.first()).toContainText('r3 lifecycle probe');

  await expect(panel(page).getByText('前往', { exact: true })).toHaveCount(0);
});

test('clicking outside the panel closes it, and the page behind is not dimmed', async ({ page }) => {
  await page.goto(BOARD);
  await openPanel(page);

  // ⌘K floats over the page without a scrim (Rex palette): its backdrop spans the viewport only to catch this click,
  // so a corner far from the panel lands on it (viewport coordinates are its own — the #949 carrier note above)
  const backdrop = page.locator('[data-slot="dialog-overlay"]');
  await expect(backdrop).toHaveCSS('background-color', TRANSPARENT);
  await page.mouse.click(20, 20);
  await expect(panel(page)).toBeHidden();
});

test('always-on mutual exclusion: page-layer pill dims while the panel is open, restores on close', async ({
  page,
}) => {
  await page.goto(BOARD);
  const pill = litPill(page);
  await expect(pill).toHaveCount(1);
  expect(await pillBg(pill)).not.toBe(TRANSPARENT); // lit at rest

  await openPanel(page);
  // poll, don't snapshot: the pill's background-color rides the 150ms
  // sidebar transition, so an immediate read lands mid-fade
  await expect.poll(() => pillBg(pill)).toBe(TRANSPARENT); // extinguished

  await expect(panel(page).locator('[data-selected]')).toHaveCount(0);
  const row = panel(page).getByRole('option').first();
  await row.hover();
  await expect.poll(() => isLit(row)).toBe(true);

  await page.keyboard.press('Escape');
  await expect(panel(page)).toBeHidden();
  await expect.poll(() => pillBg(pill)).not.toBe(TRANSPARENT); // restored
});

// XMON-79: the caret was shaved to a sliver in the state ⌘K opens in. The
// field was a frameless inline input (the old .input--palette skin, retired
// with the #574 move to components/ui/input) that inherited .input's 8px
// corner radius, which belongs to the boxed skin. Blink's UA sheet forces `overflow: clip`
// on <input>, clipping to the padding box *following the corners*; at 16px
// tall an 8px radius is a stadium, and the caret is painted at the text
// origin — the padding-box left edge, x=0 — exactly where the arc has eaten
// the height. Empty input is the state the panel opens in, so the reported
// symptom is this one.
//
// Asserted as pixels, not as a computed border-radius: the invariant is that
// the caret is *visible*, not that some property holds a particular value.
test('the caret is not clipped where it meets the input edge', async ({ page }) => {
  await page.goto(BOARD);
  await openPanel(page);
  const field = input(page);
  await expect(field).toBeFocused();

  // The panel opens in one frame (no scale), so the input's box is final as soon as it has focus.
  const box = (await field.boundingBox())!;

  // The clip starts one lane left of the input so the caret column is never
  // flush against the bitmap edge; the row's magnifier sits 3px further left
  // again, outside the window, so nothing but the caret can light it up.
  const clip = {
    x: Math.round(box.x) - 1,
    y: Math.round(box.y) - 2,
    width: 4,
    height: Math.round(box.height) + 4,
  };

  // A caret blinks, and a screenshot keeps whichever phase it lands in. An
  // edit that changes the selection restarts the phase visible, so every
  // frame is taken right after typing+backspacing back to position 0 —
  // deterministic, rather than a sleep racing the blink timer.
  const caretHeight = async () => {
    await page.keyboard.type('a');
    await page.keyboard.press('Backspace');
    const shot = decodePng(await page.screenshot({ clip, caret: 'initial' }));
    return tallestRun(shot, 0, 0, shot.width, shot.height);
  };
  const frames = [await caretHeight(), await caretHeight(), await caretHeight()];

  // A whole caret is at least the field's font size tall (16px at the 14px ui size); the clipped caret measured 6px.
  const fontPx = Number.parseFloat(await field.evaluate((el) => getComputedStyle(el).fontSize));
  expect(Math.max(...frames)).toBeGreaterThanOrEqual(fontPx);
});
