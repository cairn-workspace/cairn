import { expect, type Locator, type Page, test } from '@playwright/test';
import { keyboardFocus, readRing, settleTransitions } from './helpers.js';

function navRow(page: Page, text: string) {
  return page
    .getByRole('complementary')
    .locator('[data-slot="sidebar-nav-row"]', { hasText: text });
}

function boxRing(locator: Locator) {
  return locator.evaluate((el) => getComputedStyle(el).boxShadow);
}

test('mouse click then Escape on a sidebar row paints no focus ring', async ({ page }) => {
  await page.goto('/app?scenario=01');
  const board = navRow(page, 'Coordinator');
  await board.click();
  await page.keyboard.press('Escape');
  await settleTransitions(page);
  expect(await readRing(board)).toEqual({ focused: true, outline: 'none', clippedBy: [] });
  // The current row wears the selection capsule's own edge (--select-edge); nothing else may paint a ring.
  const edge = await page.evaluate(() => {
    const probe = document.createElement('span');
    probe.style.boxShadow = 'var(--select-edge)';
    document.body.append(probe);
    const value = getComputedStyle(probe).boxShadow;
    probe.remove();
    return value;
  });
  const shadow = await boxRing(board);
  expect(shadow.endsWith(edge)).toBe(true);
  expect(shadow.slice(0, -edge.length)).not.toMatch(/rgba?\((?!0, 0, 0, 0\))/);
});

test('keyboard focus rings on sidebar rows stay whole', async ({ page }) => {
  await page.goto('/app?scenario=01');
  const rows = {
    Coordinator: navRow(page, 'Coordinator'),
    project: page.getByRole('complementary').locator('[data-slot="sidebar-project-row"]').first(),
  };
  for (const [name, row] of Object.entries(rows)) {
    await keyboardFocus(page, row);
    expect({
      name,
      ...(await readRing(row)),
      ringShown: (await boxRing(row)).includes('inset'),
    }).toEqual({
      name,
      focused: true,
      outline: 'solid 1px',
      clippedBy: [],
      ringShown: true,
    });
  }
});

test('Escape after Tab keeps the keyboard focus ring', async ({ page }) => {
  await page.goto('/app?scenario=01');
  const board = navRow(page, 'Coordinator');
  await board.click();
  await keyboardFocus(page, board);
  await page.keyboard.press('Escape');
  await settleTransitions(page);
  expect(await readRing(board)).toEqual({ focused: true, outline: 'solid 1px', clippedBy: [] });
  expect(await boxRing(board)).toContain('inset');
});

// OAR vNext retired the task transcript scroller; the remaining panels keep
// their focus-ring coverage above.
