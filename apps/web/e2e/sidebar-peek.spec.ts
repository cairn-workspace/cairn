import { expect, type Page, test } from '@playwright/test';
import { dockedSidebar, foldSidebar, unfoldSidebar } from './helpers';

const HOME = '/app?scenario=chief-draft';
const COLLAPSED = 'cairn.sidebar-collapsed';

const drawerToggle = (page: Page) => page.getByTestId('home-c').getByTestId('drawer-toggle');

async function expectFull(page: Page) {
  await expect(dockedSidebar(page)).toBeVisible();
  await expect(dockedSidebar(page)).not.toHaveAttribute('data-collapsed');
}

async function expectRail(page: Page) {
  await expect(dockedSidebar(page)).toHaveAttribute('data-collapsed', 'true');
  await expect
    .poll(() => dockedSidebar(page).evaluate((el) => el.getBoundingClientRect().width))
    .toBe(84);
}

const sheetLeft = (page: Page) =>
  page.locator('.board-sheet').evaluate((el) => el.getBoundingClientRect().left);

test.describe('wide screens', () => {
  test.use({ viewport: { width: 1440, height: 900 } });

  test('collapsed leaves the 84px icon rail and the sheet starts beside it', async ({ page }) => {
    await page.addInitScript((key) => localStorage.setItem(key, '1'), COLLAPSED);
    await page.goto(HOME);
    await expectRail(page);
    await expect.poll(() => sheetLeft(page)).toBe(84);
    const rail = dockedSidebar(page);
    await expect(rail.getByRole('button', { name: 'Coordinator', exact: true })).toBeVisible();
    await expect(rail.getByTestId('sidebar-settings')).toBeVisible();
    // New and search ride in the sheet's title row with the toggle (direction A), not in the rail.
    const head = page.getByTestId('home-c-pane-buttons');
    await expect(head.getByTestId('sidebar-new-top')).toBeVisible();
    await expect(head.getByTestId('sidebar-search-btn')).toBeVisible();
    await expect(rail.getByTestId('sidebar-search-btn')).toHaveCount(0);
  });

  test('a project in the rail opens its conversation and the sidebar stays collapsed', async ({
    page,
  }) => {
    await page.addInitScript((key) => localStorage.setItem(key, '1'), COLLAPSED);
    await page.goto(HOME);
    await dockedSidebar(page).locator('[data-slot="sidebar-project-row"]').first().click();
    await expect(page).toHaveURL(/project=.*chat=1/);
    await expectRail(page);
  });

  test('the edge unfolds the rail and remembers it', async ({ page }) => {
    await page.addInitScript((key) => localStorage.setItem(key, '1'), COLLAPSED);
    await page.goto(HOME);
    await unfoldSidebar(page);
    await expectFull(page);
    expect(await page.evaluate((key) => localStorage.getItem(key), COLLAPSED)).toBe('0');
  });

  test('folding by hand from the edge collapses to the rail and remembers it', async ({ page }) => {
    await page.goto(HOME);
    await expectFull(page);
    await foldSidebar(page);
    await expectRail(page);
    expect(await page.evaluate((key) => localStorage.getItem(key), COLLAPSED)).toBe('1');
    await page.reload();
    await expectRail(page);
  });

  test('opening and closing a side panel leaves the sidebar where it is', async ({ page }) => {
    await page.goto(HOME);
    await expectFull(page);
    await drawerToggle(page).click();
    await expect(page.locator('.side-panel')).toBeVisible();
    await expectFull(page);
    await drawerToggle(page).click();
    await expect(page.locator('.side-panel')).toHaveCount(0);
    await expectFull(page);
    expect(await page.evaluate((key) => localStorage.getItem(key), COLLAPSED)).not.toBe('1');
  });

  test('a page opened with a panel or a task thread keeps the sidebar expanded', async ({
    page,
  }) => {
    await page.goto(`${HOME}&pane=tasks`);
    await expect(page.locator('.side-panel')).toBeVisible();
    await expectFull(page);
  });

  test('switching between a project with an open panel and one without never moves the sidebar', async ({
    page,
  }) => {
    await page.goto(HOME);
    const rows = dockedSidebar(page).locator('[data-slot="sidebar-project-row"]');
    const projectName = (await rows.nth(1).locator('span.truncate').first().innerText()).trim();
    await rows.nth(1).click();
    await expect(page.getByTestId('home-c').getByRole('heading', { level: 1 })).toHaveText(
      projectName,
    );
    await drawerToggle(page).click();
    await expect(page).toHaveURL(/pane=tasks/);
    await expectFull(page);
    await rows.nth(0).click();
    await expect(page).not.toHaveURL(/pane=/);
    await expectFull(page);
    await page.evaluate(() => {
      const w = window as unknown as { sidebarFolded: boolean };
      w.sidebarFolded = false;
      new MutationObserver(() => {
        if (document.querySelector('aside.board-sidebar[data-collapsed]') !== null) {
          w.sidebarFolded = true;
        }
      }).observe(document.body, { attributes: true, childList: true, subtree: true });
    });
    await rows.nth(1).click();
    await expect(page).toHaveURL(/pane=tasks/);
    await expect(page.locator('aside.side-panel')).toHaveAttribute('aria-label', '任务');
    await page.waitForTimeout(300);
    expect(
      await page.evaluate(() => (window as unknown as { sidebarFolded: boolean }).sidebarFolded),
    ).toBe(false);
    await expectFull(page);
  });

  test('a sidebar collapsed by hand stays collapsed after a panel opens and closes', async ({
    page,
  }) => {
    await page.addInitScript((key) => localStorage.setItem(key, '1'), COLLAPSED);
    await page.goto(HOME);
    await expectRail(page);
    await drawerToggle(page).click();
    await expect(page.locator('.side-panel')).toBeVisible();
    await expectRail(page);
    await drawerToggle(page).click();
    await expect(page.locator('.side-panel')).toHaveCount(0);
    await expectRail(page);
  });
});

test.describe('narrower screens keep their layout', () => {
  test('at 390px the drawer trigger stays and no rail docks', async ({ page }) => {
    await page.setViewportSize({ width: 390, height: 844 });
    await page.addInitScript((key) => localStorage.setItem(key, '1'), COLLAPSED);
    await page.goto(`${HOME}&pane=tasks`);
    await expect(page.getByRole('button', { name: '展开侧边栏' }).first()).toBeVisible();
    await expect(page.locator('.board-shell > .board-sidebar')).toHaveCount(0);
  });
});
