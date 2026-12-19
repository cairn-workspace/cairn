import { expect, type Page, test } from '@playwright/test';

const HOME = '/app?scenario=home-c';

const tabs = (page: Page) => page.getByRole('navigation', { name: '对话和面板分区' });
const panel = (page: Page) => page.getByRole('complementary', { name: '任务' });

test.describe('at phone width', () => {
  test.use({ viewport: { width: 390, height: 844 } });

  test('Chat and Details are bottom tabs, and the top bar drops the duplicate drawer toggle', async ({
    page,
  }) => {
    await page.goto(HOME);
    await expect(tabs(page)).toBeVisible();
    await expect(page.getByTestId('home-c-pane-buttons')).toHaveCount(0);
    await expect(page.getByTestId('drawer-toggle')).toHaveCount(0);
    const chat = tabs(page).getByRole('link', { name: '对话' });
    const tasks = tabs(page).getByRole('link', { name: /详情/ });
    await expect(chat).toHaveAttribute('aria-current', 'page');
    await expect(tabs(page).getByTestId('tasks-badge')).toHaveText('3');
    await tasks.click();
    await expect(panel(page)).toBeVisible();
    await expect(page).toHaveURL(/[?&]pane=tasks/);
    await expect(tasks).toHaveAttribute('aria-current', 'page');
    const bar = await tabs(page).boundingBox();
    const sheetBottom = await panel(page).evaluate((node) => {
      const box = node.getBoundingClientRect();
      return box.bottom - Number.parseFloat(getComputedStyle(node).paddingBottom);
    });
    expect(bar).not.toBeNull();
    expect(sheetBottom).toBeLessThanOrEqual(bar!.y + 1);
    await chat.click();
    await expect(panel(page)).toHaveCount(0);
    await expect(page).not.toHaveURL(/pane=/);
    expect(await page.evaluate(() => document.documentElement.scrollWidth - window.innerWidth)).toBe(0);
  });

  test('the drawer button stays on top of the Tasks sheet and opens the drawer', async ({
    page,
  }) => {
    await page.goto(`${HOME}&pane=tasks`);
    await expect(panel(page)).toBeVisible();
    await page.getByRole('button', { name: '展开侧边栏' }).click({ trial: true, timeout: 2000 });
    await page.getByRole('button', { name: '展开侧边栏' }).click();
    await expect(page.locator('aside.board-sidebar')).toBeVisible();
  });

  test('drawer project rows keep their status in the description, under the name', async ({ page }) => {
    await page.goto(HOME);
    await page.getByRole('button', { name: '展开侧边栏' }).click();
    const aside = page.locator('aside.board-sidebar');
    const row = (name: string) =>
      aside.locator('[data-slot="sidebar-project-row"]').filter({ hasText: name });
    await expect(row('cairn')).toHaveAttribute('aria-description', '待回答 · 在问你一个问题');
    await expect(row('cairn').locator('span[title]')).toHaveText('cairn');
    await expect(row('Credential relay')).toHaveAttribute('aria-description', '2 个运行中');
    await expect(row('Credential relay').locator('span[title]')).toHaveText('Credential relay');
  });
});

test('wide screens keep the header drawer toggle and draw no tabs or status lines', async ({
  page,
}) => {
  await page.goto(HOME);
  await expect(page.getByTestId('drawer-toggle')).toBeVisible();
  await expect(tabs(page)).toHaveCount(0);
  await expect(page.locator('[data-slot="project-status"]')).toHaveCount(0);
});
