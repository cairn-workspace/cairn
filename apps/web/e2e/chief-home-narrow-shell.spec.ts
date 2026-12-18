import { expect, type Page, test } from '@playwright/test';

const HOME = '/app?scenario=home-c';

const tabs = (page: Page) => page.getByRole('navigation', { name: '对话和面板分区' });
const tab = (page: Page, name: RegExp) => tabs(page).getByRole('link', { name });
// Rex's dark accent (`--primary` #1c63c7): the badge follows the accent token.
const BADGE_BLUE = 'rgb(28, 99, 199)';
const top = (page: Page) => page.locator('[data-slot="narrow-top"]');
const box = async (page: Page, testId: string) => {
  const found = await page.getByTestId(testId).first().boundingBox();
  if (found === null) throw new Error(`${testId} has no box`);
  return found;
};
const overflow = (page: Page) =>
  page.evaluate(() => document.documentElement.scrollWidth - window.innerWidth);

for (const viewport of [
  { width: 390, height: 844 },
  { width: 360, height: 740 },
]) {
  test.describe(`narrow shell at ${viewport.width}`, () => {
    test.use({ viewport });

    test('C13: the top floats the menu and the channel name as on desktop, with no status mark of its own', async ({
      page,
    }) => {
      await page.goto(HOME);
      await expect(page.getByTestId('home-c-pane-buttons')).toHaveCount(0);
      const menu = await box(page, 'narrow-menu');
      expect(menu.width).toBe(46);
      expect(menu.height).toBe(46);
      expect(menu.x).toBe(16);
      expect(menu.y).toBe(12);
      await expect(top(page).getByRole('heading', { level: 1 })).toHaveText('Coordinator');
      await expect(top(page).getByTestId('channel-glyph').locator('[data-chief-mark]')).toHaveCount(1);
      await expect(page.getByTestId('chief-status-mark')).toHaveCount(0);
      const name = await box(page, 'channel-identity');
      expect(name.x).toBeGreaterThan(menu.x + menu.width);
      expect(Math.abs(name.y + name.height / 2 - (menu.y + menu.height / 2))).toBeLessThanOrEqual(1);
      await expect(page.getByTestId('drawer-toggle')).toHaveCount(0);
      expect(await tabs(page).evaluate((node) => getComputedStyle(node).boxShadow)).toBe(
        await page.getByTestId('narrow-menu').evaluate((node) => getComputedStyle(node).boxShadow),
      );
      await expect(tabs(page).getByTestId('tasks-badge')).toHaveText('3');
      expect(await overflow(page)).toBe(0);
    });

    test('count badges are the reference blue with a white digit in the bottom tab bar', async ({
      page,
    }) => {
      await page.goto(HOME);
      const badge = tabs(page).getByTestId('tasks-badge');
      await expect(badge).toHaveCSS('background-color', BADGE_BLUE);
      await expect(badge).toHaveCSS('color', 'rgb(255, 255, 255)');
      const size = await badge.boundingBox();
      expect(size!.height).toBe(18);
    });

    test('the top bar holds only the menu while nothing went wrong: no tasks, computer, browser or account button', async ({
      page,
    }) => {
      await page.goto(HOME);
      await expect(page.getByTestId('drawer-toggle')).toHaveCount(0);
      await expect(top(page).getByRole('button')).toHaveCount(1);
      await expect(top(page).getByRole('button', { name: '展开侧边栏' })).toHaveCount(1);
      await expect(top(page).locator('img')).toHaveCount(0);
      await expect(page.locator('[data-slot="phone-bar"]').getByRole('button')).toHaveCount(0);
    });

    test('the tab bar is the desktop drawer’s sections and keeps the URL of the desktop pane', async ({
      page,
    }) => {
      await page.goto(HOME);
      await expect(tabs(page).getByRole('link')).toHaveText(['对话', /详情/, '电脑', '记忆']);
      await expect(tab(page, /对话/)).toHaveAttribute('aria-current', 'page');
      await expect(tabs(page).getByTestId('tasks-badge')).toHaveText('3');
      for (const [name, pane, label] of [
        [/详情/, 'tasks', '任务'],
        [/电脑/, 'machines', '执行机'],
        [/记忆/, 'memory', '记忆'],
      ] as const) {
        await tab(page, name).click();
        await expect(page).toHaveURL(new RegExp(`[?&]pane=${pane}`));
        await expect(page.getByRole('complementary', { name: label })).toBeVisible();
        await expect(tab(page, name)).toHaveAttribute('aria-current', 'page');
        await expect(tabs(page).locator('[aria-current="page"]')).toHaveCount(1);
        // The bar is the section row: the panel draws no second one.
        await expect(page.getByRole('tablist', { name: '面板分区' })).toHaveCount(0);
      }
      await tab(page, /对话/).click();
      await expect(page).not.toHaveURL(/pane=/);
      await expect(page.getByTestId('chief-composer-input')).toBeVisible();
      expect(await overflow(page)).toBe(0);
    });

    test('each panel fills the space between the top controls and the tab bar', async ({
      page,
    }) => {
      for (const [pane, name] of [
        ['tasks', '任务'],
        ['made', '成果'],
        ['machines', '执行机'],
        ['memory', '记忆'],
      ] as const) {
        await page.goto(`${HOME}&pane=${pane}`);
        const panel = page.getByRole('complementary', { name });
        await expect(panel).toBeVisible();
        const body = await panel.getByTestId('side-panel-scroll').boundingBox();
        const menu = await box(page, 'narrow-menu');
        expect(body!.y, pane).toBeGreaterThanOrEqual(menu.y + menu.height);
        const bar = await tabs(page).boundingBox();
        const contentBottom = await panel.evaluate(
          (node) =>
            node.getBoundingClientRect().bottom -
            Number.parseFloat(getComputedStyle(node).paddingBottom),
        );
        expect(contentBottom, pane).toBeLessThanOrEqual(bar!.y);
        await expect(panel.locator('[data-panel-close]')).toBeHidden();
        expect(await overflow(page), pane).toBe(0);
      }
    });

    test('a deep link to a pane opens it under its section', async ({ page }) => {
      await page.goto(`${HOME}&pane=made`);
      await expect(page.getByRole('complementary', { name: '成果' })).toBeVisible();
      await expect(tab(page, /详情/)).toHaveAttribute('aria-current', 'page');
    });

    test('the drawer pushes the conversation back as a card and closes on a tap or a swipe', async ({
      page,
    }) => {
      await page.goto(HOME);
      await page.getByTestId('narrow-menu').click();
      const drawer = page.getByRole('dialog', { name: '侧边栏' });
      await expect(drawer).toBeVisible();
      await expect(drawer.locator('[data-slot="sidebar-nav-row"]', { hasText: 'Coordinator' })).toBeVisible();
      const row = await drawer.locator('[data-slot="sidebar-project-row"]').first().boundingBox();
      expect(row!.height).toBeGreaterThanOrEqual(44);
      await expect
        .poll(() =>
          page.evaluate(() => {
            const sheet = document.querySelector('.board-sheet');
            return sheet === null ? '' : getComputedStyle(sheet).transform;
          }),
        )
        .not.toBe('none');
      await expect
        .poll(async () => (await page.locator('.board-sheet').boundingBox())!.x)
        .toBeGreaterThan(viewport.width * 0.8);
      await page.mouse.click(viewport.width - 10, viewport.height / 2);
      await expect(drawer).toBeHidden();
      await expect
        .poll(() =>
          page.evaluate(() => getComputedStyle(document.querySelector('.board-sheet')!).transform),
        )
        .toBe('none');
      await page.getByTestId('narrow-menu').click();
      await expect(drawer).toBeVisible();
      await page.evaluate(() => {
        const touch = (x: number) =>
          new Touch({ identifier: 1, target: document.body, clientX: x, clientY: 300 });
        document.dispatchEvent(new TouchEvent('touchstart', { touches: [touch(300)] }));
        document.dispatchEvent(new TouchEvent('touchend', { changedTouches: [touch(120)] }));
      });
      await expect(drawer).toBeHidden();
    });

    test('settings and language stay reachable from the drawer footer', async ({ page }) => {
      await page.goto(HOME);
      await page.getByTestId('narrow-menu').click();
      const drawer = page.getByRole('dialog', { name: '侧边栏' });
      await expect(drawer.getByTestId('sidebar-account')).toBeVisible();
      await expect(drawer.getByTestId('sidebar-settings')).toBeVisible();
      await drawer.getByTestId('sidebar-settings').click();
      await expect(page).toHaveURL(/\/app\/settings/);
      await page.goto('/app/settings/account?scenario=home-c');
      await expect(page.getByRole('combobox', { name: '语言' })).toBeVisible();
    });

    test('the composer sits 20px above the tab bar', async ({ page }) => {
      await page.goto('/app?scenario=home-c-empty');
      const composer = await page.locator('.chief-composer').boundingBox();
      const bar = await tabs(page).boundingBox();
      expect(Math.round(bar!.y - (composer!.y + composer!.height))).toBe(20);
      expect(Math.round(viewport.height - bar!.y - bar!.height)).toBe(12);
    });

    test('the composer is one row and stays visible above the keyboard', async ({ page }) => {
      await page.goto('/app?scenario=home-c-empty');
      const input = page.getByTestId('chief-composer-input');
      const plus = page.locator('[data-testid="composer-plus"]:visible');
      const send = page.getByRole('button', { name: '发送' });
      const plusBox = await plus.boundingBox();
      const inputBox = await input.boundingBox();
      const sendBox = await send.boundingBox();
      expect(Math.abs(plusBox!.y + plusBox!.height / 2 - (sendBox!.y + sendBox!.height / 2))).toBeLessThanOrEqual(2);
      expect(plusBox!.x).toBeLessThan(inputBox!.x);
      expect(sendBox!.x).toBeGreaterThan(inputBox!.x + inputBox!.width - 1);
      expect(sendBox!.width).toBe(sendBox!.height);
      await plus.click();
      await expect(page.getByTestId('composer-model-row')).toBeVisible();
      await page.keyboard.press('Escape');
      await input.click();
      await input.fill('看一下 relay 的进度');
      await page.setViewportSize({ width: viewport.width, height: 420 });
      await expect(tabs(page)).toHaveCount(0);
      await expect(input).toBeInViewport();
      const field = await input.boundingBox();
      expect(field!.y + field!.height).toBeLessThanOrEqual(420);
      await input.blur();
      await expect(tabs(page)).toBeVisible();
    });
  });
}

test('wide screens keep the header controls and draw no narrow chrome', async ({ page }) => {
  await page.goto(HOME);
  await expect(page.getByTestId('home-c-pane-buttons')).toBeVisible();
  await expect(page.getByTestId('narrow-menu')).toHaveCount(0);
  await expect(page.locator('[data-slot="phone-bar"]')).toHaveCount(0);
  await expect(page.locator('html')).not.toHaveAttribute('data-narrow-chrome', '');
});

test('the channel name and its glyph read the same at 1440 and 390, the glyph carrying the Coordinator’s state', async ({
  page,
}) => {
  for (const width of [1440, 390]) {
    await page.setViewportSize({ width, height: 844 });
    await page.goto(HOME);
    await expect(page.getByRole('heading', { level: 1 })).toHaveText('Coordinator');
    await expect(page.getByTestId('channel-glyph').locator('[data-chief-mark]')).toHaveAttribute(
      'data-chief-mark',
      'ask',
    );
  }
});

test.describe('dark theme', () => {
  test.use({ viewport: { width: 390, height: 844 } });

  test('the count badge keeps the same blue and white digit', async ({ page }) => {
    await page.addInitScript(() => localStorage.setItem('cairn-theme', 'dark'));
    await page.goto(HOME);
    const badge = tabs(page).getByTestId('tasks-badge');
    await expect(badge).toHaveCSS('background-color', BADGE_BLUE);
    await expect(badge).toHaveCSS('color', 'rgb(255, 255, 255)');
  });
});
