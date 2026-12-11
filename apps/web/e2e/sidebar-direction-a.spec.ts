import { expect, type Page, test } from '@playwright/test';

// The sidebar's direction A (owner pick 2026-12-11): the Coordinator and every project are one 32px row on one pitch,
// one row is current and it is the one the sheet shows, folding to the rail keeps every icon at its height, rail rows
// name themselves and their status on hover and on focus, and the folded sidebar's toolbar moves to the start of the
// sheet's title row on the corner line.

const sidebar = (page: Page) => page.locator('aside.board-sidebar');
const nav = (page: Page) => sidebar(page).locator('nav');
const current = (page: Page) => nav(page).locator('[aria-current="page"]');
const tooltip = (page: Page) => page.locator('[data-slot="tooltip-content"]');
const fold = (page: Page) =>
  page.addInitScript(() => localStorage.setItem('cairn.sidebar-collapsed', '1'));

const row = (page: Page, name: string) => nav(page).getByRole('button', { name, exact: true });

async function iconCentres(page: Page): Promise<number[]> {
  return nav(page)
    .locator('[data-slot="sidebar-icon"]')
    .evaluateAll((icons) =>
      icons
        .map((icon) => icon.getBoundingClientRect())
        .filter((box) => box.height > 0)
        .map((box) => box.top + box.height / 2),
    );
}

async function settledWidth(page: Page, width: number): Promise<void> {
  await expect
    .poll(() => sidebar(page).evaluate((el) => el.getBoundingClientRect().width))
    .toBe(width);
}

for (const folded of [false, true]) {
  test(`one row is current and it is the one the sheet shows (${folded ? 'rail' : 'unfolded'})`, async ({
    page,
  }) => {
    if (folded) await fold(page);
    const title = page.getByTestId('channel-identity');

    await page.goto('/app?scenario=sidebar-ref');
    await expect(current(page)).toHaveCount(1);
    await expect(current(page)).toHaveAccessibleName('Coordinator');
    await expect(title).toHaveText('Coordinator');

    await row(page, 'cairn').click();
    await expect(title).toHaveText('cairn');
    await expect(current(page)).toHaveCount(1);
    await expect(current(page)).toHaveAccessibleName('cairn');

    // The Schedules page of 高级 sits beside the Coordinator's conversation: the Coordinator stays current.
    await page.goto('/app?scenario=sidebar-ref&pane=tasks&tab=scheduled');
    await expect(title).toHaveText('Coordinator');
    await expect(current(page)).toHaveCount(1);
    await expect(current(page)).toHaveAccessibleName('Coordinator');

    // An unknown project: the sheet says it was not found, and no row claims it.
    await page.goto('/app?scenario=sidebar-ref&project=no-such-project');
    await expect(page.getByTestId('project-not-found')).toBeVisible();
    await expect(current(page)).toHaveCount(0);
  });
}

test('the Coordinator and the projects share one 32px row and pitch under the 项目列表 label, with the count, spinner and waiting dot at the row end', async ({
  page,
}) => {
  await page.goto('/app?scenario=sidebar-ref');
  const coordinator = nav(page).locator('[data-slot="sidebar-nav-row"]');
  const rows = nav(page).locator('[data-testid="sidebar-projects-list"] [data-slot="sidebar-project-row"]');
  await expect(rows.nth(1)).toBeVisible();
  const m = await nav(page).evaluate((el) => {
    const box = (node: Element | null) => {
      if (node === null) throw new Error('sidebar part missing');
      return node.getBoundingClientRect();
    };
    const asideTop = box(el.closest('aside')).top;
    const coordinator = box(el.querySelector('[data-slot="sidebar-nav-row"]'));
    const label = box(el.querySelector('[data-testid="sidebar-projects-label"]'));
    const first = box(el.querySelector('[data-testid="sidebar-projects-list"] [data-slot="sidebar-project-row"]'));
    return {
      coordinatorTop: coordinator.top - asideTop,
      coordinatorHeight: coordinator.height,
      labelBetween: label.top >= coordinator.bottom && label.bottom <= first.top,
      firstTop: first.top - asideTop,
      rowHeight: first.height,
    };
  });
  expect(m).toEqual({ coordinatorTop: 54, coordinatorHeight: 32, labelBetween: true, firstTop: 128, rowHeight: 32 });
  await expect(nav(page).getByTestId('sidebar-projects-label')).toHaveText('项目列表');

  await expect(coordinator.getByTestId('coordinator-count')).toHaveText('1');
  await expect(coordinator).toHaveAccessibleName('Coordinator');
  await expect(coordinator).toHaveAccessibleDescription('1 件等你');
  const cairn = nav(page).locator('[data-slot="sidebar-project-row"]', { hasText: 'cairn' });
  await expect(cairn.locator('[data-slot="running-spinner"]')).toBeVisible();
  const acmeApi = nav(page).locator('[data-slot="sidebar-project-row"]', { hasText: 'acme-api' });
  await expect(acmeApi.locator('[data-slot="needs-you-dot"]')).toBeVisible();
});

for (const shell of ['web', 'mac'] as const) {
  test.describe(`${shell} shell`, () => {
    if (shell === 'mac') {
      test.use({
        userAgent:
          'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 Chrome/136.0.0.0 Safari/537.36 CairnDesktop/mac',
      });
    }

    test('folding to the rail keeps every icon at the height it had unfolded', async ({ page }) => {
      await page.goto('/app?scenario=sidebar-ref');
      await expect(nav(page).locator('[data-slot="sidebar-project-row"]').nth(3)).toBeVisible();
      const unfolded = await iconCentres(page);
      expect(unfolded.length).toBeGreaterThanOrEqual(5);

      await page.getByTestId('sidebar-toggle').click();
      await settledWidth(page, 84);
      expect(await iconCentres(page)).toEqual(unfolded);

      await page.getByTestId('sidebar-toggle').click();
      await settledWidth(page, 240);
      expect(await iconCentres(page)).toEqual(unfolded);
    });

    test('folded, the toolbar sits at the start of the sheet title row on the corner line', async ({
      page,
    }) => {
      await fold(page);
      await page.goto('/app?scenario=sidebar-ref');
      await settledWidth(page, 84);
      const head = page.getByTestId('home-c-pane-buttons');
      const ids = ['sidebar-toggle', 'sidebar-search-btn', 'sidebar-new-top'];
      for (const id of ids) {
        await expect(head.getByTestId(id)).toBeVisible();
        await expect(sidebar(page).getByTestId(id)).toHaveCount(0);
      }
      const boxes = await Promise.all(ids.map((id) => head.getByTestId(id).boundingBox()));
      const sheetLeft = await page
        .getByTestId('home-c')
        .evaluate((el) => el.getBoundingClientRect().left);
      const titleLeft = await page
        .getByTestId('channel-identity')
        .evaluate((el) => el.getBoundingClientRect().left);
      const centres = boxes.map((box) => {
        if (box === null) throw new Error('toolbar button has no box');
        return { x: box.x + box.width / 2 - sheetLeft, y: box.y + box.height / 2 };
      });
      expect(centres.map((c) => c.y)).toEqual([25, 25, 25]);
      expect(centres.map((c) => Math.round(c.x))).toEqual([26, 56, 86]);
      expect(sheetLeft + (centres[2]?.x ?? 0)).toBeLessThan(titleLeft);
      if (shell === 'mac') expect(sheetLeft + (centres[0]?.x ?? 0) - 14).toBeGreaterThan(80);

      await head.getByTestId('sidebar-toggle').click();
      await settledWidth(page, 240);
      for (const id of ids) await expect(page.getByTestId('team-row').getByTestId(id)).toBeVisible();
      await expect(head.getByTestId('sidebar-toggle')).toHaveCount(0);
    });
  });
}

test('rail rows show their name and status in a tooltip on hover and on keyboard focus, Coordinator first', async ({
  page,
}) => {
  await fold(page);
  await page.goto('/app?scenario=sidebar-ref');
  await settledWidth(page, 84);
  const coordinator = row(page, 'Coordinator');
  const cairn = row(page, 'cairn');

  await cairn.hover();
  await expect(tooltip(page)).toHaveText('cairn · 1 件进行中');
  await page.mouse.move(900, 600);
  await expect(tooltip(page)).toHaveCount(0);

  // Focus order: Coordinator, then the projects; the keyboard opens the same tooltips the pointer does.
  await coordinator.focus();
  await page.keyboard.press('Tab');
  await expect(cairn).toBeFocused();
  await expect(tooltip(page)).toHaveText('cairn · 1 件进行中');
  await page.keyboard.press('Shift+Tab');
  await expect(coordinator).toBeFocused();
  await expect(tooltip(page)).toHaveText('Coordinator · 1 件等你');

  // The rail keeps each row's state: the count on the spiral, a dot on a running project's glyph.
  await expect(coordinator.getByTestId('coordinator-count')).toHaveText('1');
  await expect(cairn.locator('[data-slot="running-dot"]')).toBeVisible();
  await expect(row(page, 'acme-api').locator('[data-slot="needs-you-dot"]')).toBeVisible();
});

test('⌘\\ folds and unfolds the sidebar', async ({ page }) => {
  await page.goto('/app?scenario=sidebar-ref');
  await expect(sidebar(page)).not.toHaveAttribute('data-collapsed', 'true');
  await page.keyboard.press('ControlOrMeta+Backslash');
  await expect(sidebar(page)).toHaveAttribute('data-collapsed', 'true');
  await page.keyboard.press('ControlOrMeta+Backslash');
  await expect(sidebar(page)).not.toHaveAttribute('data-collapsed', 'true');
});
