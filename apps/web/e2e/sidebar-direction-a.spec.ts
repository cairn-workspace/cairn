import { expect, type Page, test } from '@playwright/test';

// The sidebar's direction A (owner pick 2026-12-11), rules L2, L9 and L10 of design/surfaces/sidebar.md: the Coordinator
// and every project are one 32px row on one pitch, one row is current and it is the one the sheet shows, folding to the
// rail keeps every icon at its height, rail rows name themselves and their status on hover and on focus, and the folded
// sidebar's toolbar moves to the start of the sheet's top row on the corner line.

const sidebar = (page: Page) => page.locator('aside.board-sidebar');
const nav = (page: Page) => sidebar(page).locator('nav');
const current = (page: Page) => nav(page).locator('[aria-current="page"]');
const tooltip = (page: Page) => page.locator('[data-slot="tooltip-content"]:not([data-closed])');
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

    // The Schedules page of 详情 sits beside the Coordinator's conversation: the Coordinator stays current.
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
  await expect(tooltip(page)).toHaveText('cairn · 1 个运行中');
  await page.mouse.move(900, 600);
  await expect(tooltip(page)).toHaveCount(0);

  // Focus order: Coordinator, then the projects; the keyboard opens the same tooltips the pointer does.
  await coordinator.focus();
  await page.keyboard.press('Tab');
  await expect(cairn).toBeFocused();
  await expect(tooltip(page)).toHaveText('cairn · 1 个运行中');
  await page.keyboard.press('Shift+Tab');
  await expect(coordinator).toBeFocused();
  await expect(tooltip(page)).toHaveText('Coordinator · 1 件等你');

  // The rail keeps each row's state: the count on the spiral, a dot on a running project's glyph.
  await expect(coordinator.getByTestId('coordinator-count')).toHaveText('1');
  await expect(cairn.locator('[data-slot="running-dot"]')).toBeVisible();
  await expect(row(page, 'acme-api').locator('[data-slot="needs-you-dot"]')).toBeVisible();
});

const stored = (page: Page) =>
  page.evaluate(() => localStorage.getItem('cairn.sidebar-collapsed'));

test('⌘\\ folds and unfolds the sidebar the way the toggle does, and a held chord toggles once', async ({
  page,
}) => {
  await page.goto('/app?scenario=sidebar-ref');
  await expect(sidebar(page)).not.toHaveAttribute('data-collapsed', 'true');
  await page.keyboard.press('ControlOrMeta+Backslash');
  await expect(sidebar(page)).toHaveAttribute('data-collapsed', 'true');
  expect(await stored(page)).toBe('1');
  await page.keyboard.press('ControlOrMeta+Backslash');
  await expect(sidebar(page)).not.toHaveAttribute('data-collapsed', 'true');
  expect(await stored(page)).toBe('0');

  // A held chord's auto-repeat keydowns leave the sidebar where the first press put it.
  for (const repeat of [false, true, true, true]) {
    await page.evaluate((repeat) => {
      window.dispatchEvent(
        new KeyboardEvent('keydown', {
          key: '\\',
          code: 'Backslash',
          ctrlKey: true,
          metaKey: true,
          repeat,
          bubbles: true,
          cancelable: true,
        }),
      );
      return new Promise((done) => requestAnimationFrame(() => requestAnimationFrame(done)));
    }, repeat);
  }
  await expect(sidebar(page)).toHaveAttribute('data-collapsed', 'true');
});

test('beside a drawer that folds the sidebar at 1200px, ⌘\\ and the toggle unfold and fold it alike', async ({
  page,
}) => {
  await page.setViewportSize({ width: 1200, height: 800 });
  for (const via of ['toggle', 'chord'] as const) {
    await page.goto('/app?scenario=home-c');
    await page.evaluate(() => localStorage.removeItem('cairn.sidebar-collapsed'));
    await page.reload();
    const drawerToggle = page.getByTestId('drawer-toggle');
    await expect(drawerToggle).toHaveAttribute('aria-expanded', 'false');
    await drawerToggle.click();
    await expect(sidebar(page)).toHaveAttribute('data-collapsed', 'true');
    const act = () =>
      via === 'chord'
        ? page.keyboard.press('ControlOrMeta+Backslash')
        : page.getByTestId('sidebar-toggle').click();
    await act();
    await expect(sidebar(page)).not.toHaveAttribute('data-collapsed', 'true');
    await act();
    await expect(sidebar(page)).toHaveAttribute('data-collapsed', 'true');
    expect(await stored(page), via).toBe('1');
    // Folded by hand, it stays folded once the drawer closes.
    await drawerToggle.click();
    await expect(drawerToggle).toHaveAttribute('aria-expanded', 'false');
    await expect(sidebar(page)).toHaveAttribute('data-collapsed', 'true');
  }
});

test('the sidebar toggle keeps keyboard focus as it moves between the sidebar and the sheet', async ({
  page,
}) => {
  await page.goto('/app?scenario=sidebar-ref');
  await page.getByTestId('team-row').getByTestId('sidebar-toggle').focus();
  await page.keyboard.press('Enter');
  await expect(sidebar(page)).toHaveAttribute('data-collapsed', 'true');
  await expect(page.getByTestId('home-c-pane-buttons').getByTestId('sidebar-toggle')).toBeFocused();
  await page.keyboard.press('Enter');
  await expect(sidebar(page)).not.toHaveAttribute('data-collapsed', 'true');
  await expect(page.getByTestId('team-row').getByTestId('sidebar-toggle')).toBeFocused();
});

test('a folded group stays on the rail as a folder with its count and waiting dot, and opens there', async ({
  page,
}) => {
  await page.addInitScript(() =>
    localStorage.setItem('cairn.sidebarGroupsCollapsed', JSON.stringify(['客户'])),
  );
  await page.goto('/app?scenario=sidebar-ref');
  const header = nav(page).getByTestId('project-group-header');
  await expect(header).toHaveAttribute('aria-expanded', 'false');
  // The folded group hides acme-api, which waits on the owner: its header carries the dot for it.
  await expect(header.locator('[data-slot="needs-you-dot"]')).toBeVisible();
  const unfolded = await iconCentres(page);

  await page.getByTestId('sidebar-toggle').click();
  await settledWidth(page, 84);
  expect(await iconCentres(page)).toEqual(unfolded);
  await expect(header).toBeVisible();
  await expect(header).toHaveAccessibleName('客户 2');
  await expect(header.locator('[data-slot="group-glyph"]')).toBeVisible();
  await expect(header.locator('[data-slot="needs-you-dot"]')).toBeVisible();
  await header.hover();
  await expect(tooltip(page)).toHaveText('客户 · 2 · 有任务在等你');

  // Opening it from the rail shows its projects and takes keyboard focus to the first of them.
  await header.focus();
  await page.keyboard.press('Enter');
  await expect(row(page, 'acme-web')).toBeFocused();
  await expect(row(page, 'acme-api').locator('[data-slot="needs-you-dot"]')).toBeVisible();
  await row(page, 'acme-api').click();
  await expect(page.getByTestId('channel-identity')).toHaveText('acme-api');
});

const ARTIFACT = '/app?scenario=01&artifact=att-2.html&artifactName=pricing.html';

async function toolbarCentreY(page: Page, host: string): Promise<number> {
  const box = await page.getByTestId(host).getByTestId('sidebar-toggle').boundingBox();
  if (box === null) throw new Error(`no sidebar toggle in ${host}`);
  return box.y + box.height / 2;
}

test('folded, the toolbar sits on the corner line in a maximized artifact head', async ({ page }) => {
  await fold(page);
  await page.goto(ARTIFACT);
  const pane = page.getByTestId('artifact-panel');
  await expect(pane).toBeVisible();
  await pane.getByTestId('artifact-full').click();
  await expect(pane.getByTestId('artifact-full')).toHaveAttribute('aria-pressed', 'true');
  expect(await toolbarCentreY(page, 'artifact-panel-head')).toBe(25);
});

test('folded at 1000px, the toolbar sits on the corner line in the top row of the artifact and of the chat', async ({
  page,
}) => {
  await page.setViewportSize({ width: 1000, height: 800 });
  await fold(page);
  await page.goto(ARTIFACT);
  await expect(page.getByTestId('artifact-panel')).toBeVisible();
  expect(await toolbarCentreY(page, 'artifact-panel-head')).toBe(25);

  await page.getByTestId('artifact-focus-chat').first().click();
  await expect(page.getByTestId('artifact-chat-bar')).toBeVisible();
  expect(await toolbarCentreY(page, 'artifact-chat-bar')).toBe(25);
  await expect(page.getByTestId('home-c-pane-buttons').getByTestId('sidebar-toggle')).toHaveCount(0);
});
