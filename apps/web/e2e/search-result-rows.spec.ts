import { expect, type Locator, type Page, test } from '@playwright/test';
import { pressAndExpect } from './helpers.js';

const BOARD = '/app?scenario=01';
/** Matches the fixture probe pair r3-legacy-1 / r3-legacy-2 (title
 *  includes()), fixture order — nothing else on scenario 01. */
const PROBE = 'r3 lifecycle probe';

const panel = (page: Page) => page.getByRole('dialog', { name: '搜索' });
const todoRows = (page: Page) => panel(page).locator('[data-row-kind="todo"]');
const TRANSPARENT = 'rgba(0, 0, 0, 0)';

/** Background of the row element itself — an unlit row is transparent. */
const rowBg = (locator: Locator) =>
  locator.evaluate((el) => getComputedStyle(el).backgroundColor);

/** The token's resolved colour, read through a probe span. */
const tokenColor = (page: Page, token: string) =>
  page.evaluate((name) => {
    const probe = document.createElement('span');
    probe.style.color = `var(${name})`;
    document.documentElement.append(probe);
    const value = getComputedStyle(probe).color;
    probe.remove();
    return value;
  }, token);

/** A pointer-hovered row takes the 8 % menu tint. */
const isLit = async (locator: Locator) =>
  (await rowBg(locator)) === (await tokenColor(locator.page(), '--menu-hover'));

/** The keyboard row is the Enter target: solid accent with white ink (Rex palette, plan D1). */
const isAccent = async (locator: Locator) =>
  (await rowBg(locator)) === (await tokenColor(locator.page(), '--primary')) &&
  (await locator.evaluate((el) => getComputedStyle(el).color)) ===
    (await tokenColor(locator.page(), '--primary-foreground'));

async function openPanel(page: Page) {
  await expect(page.getByRole('complementary')).toBeVisible();
  await pressAndExpect(page, 'Meta+k', panel(page));
}

/** Panel open + the probe query typed into the auto-focused input. */
async function searchProbe(page: Page) {
  await openPanel(page);
  await page.keyboard.type(PROBE);
  await expect(todoRows(page).first()).toContainText(PROBE);
}

test('clicking a result row → panel closes + jumps to the todo detail', async ({ page }) => {
  await page.goto(BOARD);
  await searchProbe(page);

  await todoRows(page).first().click();
  await expect(page).toHaveURL('/app?scenario=01&thread=r3-legacy-1');
  await expect(panel(page)).toBeHidden();
});

test('clicking a go-to row → panel closes + jumps to the matching route', async ({ page }) => {
  await page.goto(BOARD);
  await openPanel(page);

  await panel(page).getByRole('button', { name: '定时' }).click();
  await expect(page).toHaveURL('/app?scenario=01&pane=memory');
  await expect(panel(page)).toBeHidden();
  // schedules live under the drawer's 高级 tab (plan S7): the tab is selected and its 定时 page is open
  const drawer = page.getByRole('complementary').filter({ has: page.getByRole('tab', { name: '高级' }) });
  await expect(drawer.getByRole('tab', { name: '高级' })).toHaveAttribute('aria-selected', 'true');
  await expect(drawer.getByText('定时', { exact: true })).toBeVisible();
});

test('idle: no always-on; hovering a row lights exactly that one row, and pressing it takes the press step', async ({
  page,
}) => {
  await page.goto(BOARD);
  await searchProbe(page);

  // typed-in results at rest: no fixed lit row (#159 replaces the r7 05
  // default-selected keyboard-cursor row)
  await expect(panel(page).locator('[data-selected]')).toHaveCount(0);

  const first = todoRows(page).first();
  const second = todoRows(page).nth(1);
  await first.hover();
  await expect.poll(() => isLit(first)).toBe(true);

  await second.hover();
  await expect.poll(() => isLit(second)).toBe(true);
  await expect.poll(() => rowBg(first)).toBe(TRANSPARENT);

  // held down, the hovered row deepens one ink step (D7 press, claude.ai feel); the hover tint must not mask it
  await page.mouse.down();
  await expect.poll(() => rowBg(second)).toBe(await tokenColor(page, '--menu-press'));
});

test('↑↓ keyboard cursor takes over the highlight; Enter jumps to the cursor row', async ({ page }) => {
  await page.goto(BOARD);
  await searchProbe(page);
  await expect(panel(page).getByText('打开', { exact: true })).toHaveCount(0);

  await page.keyboard.press('ArrowDown');
  const first = todoRows(page).first();
  await expect(first).toHaveAttribute('data-selected', '');
  await expect(panel(page).getByText('打开', { exact: true })).toBeVisible();
  await expect.poll(() => isAccent(first)).toBe(true);

  await page.keyboard.press('ArrowDown');
  const second = todoRows(page).nth(1);
  await expect(second).toHaveAttribute('data-selected', '');
  await expect(first).not.toHaveAttribute('data-selected');
  await expect.poll(() => isAccent(second)).toBe(true);
  await expect.poll(() => rowBg(first)).toBe(TRANSPARENT);

  await page.keyboard.press('Enter');
  // second result = the probe2 sibling, fixture order
  await expect(page).toHaveURL('/app?scenario=01&thread=r3-legacy-2');
  await expect(panel(page)).toBeHidden();
});

test('mouse movement yields: keyboard cursor hands back to hover', async ({ page }) => {
  await page.goto(BOARD);
  await searchProbe(page);

  await page.keyboard.press('ArrowDown');
  await page.keyboard.press('ArrowDown');
  const first = todoRows(page).first();
  const second = todoRows(page).nth(1);
  await expect(second).toHaveAttribute('data-selected', '');

  // a real pointer move over another row drops the keyboard cursor — hover
  // owns the highlight again, and it is the only lit row
  await first.hover();
  await expect(panel(page).locator('[data-selected]')).toHaveCount(0);
  await expect.poll(() => isLit(first)).toBe(true);
  await expect.poll(() => rowBg(second)).toBe(TRANSPARENT);
});
