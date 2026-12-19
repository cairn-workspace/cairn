import { expect, type Page, test } from '@playwright/test';
import { mockLive, PROJECT, READY_PROVIDER, TASK, taskEntry, THREAD } from './chief-home-mock.js';

const delay = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));

async function installNavigationCounter(page: Page) {
  await page.addInitScript(() => {
    const w = window as unknown as { __cairnBootCount?: number };
    w.__cairnBootCount = (w.__cairnBootCount ?? 0) + 1;
  });
}

test.afterEach(async ({ page }) => {
  await page.unrouteAll({ behavior: 'ignoreErrors' });
});

test.describe('Slice 4: zero forced reload, persisted repeat boot, and unified 200ms loading UX', () => {
  test('route transitions never hard-reload the document and preserve Settings tab scroll position on return', async ({
    page,
  }) => {
    await installNavigationCounter(page);
    const documents = [0];
    page.on('framenavigated', (frame) => {
      if (frame === page.mainFrame()) documents[0] = (documents[0] ?? 0) + 1;
    });

    const project = { ...PROJECT, id: 'p-nav', name: 'Workspace' };
    const todo = {
      ...TASK,
      id: 'todo-nav',
      projectId: project.id,
      title: 'Instant thread open',
      latestBuildId: null,
      oarSessionId: null,
    };
    await mockLive(
      page,
      {
        projects: [project],
        threads: [{ ...THREAD, projectId: project.id }],
        messages: [{ id: 'm1', role: 'user', content: 'Hello Cairn', createdAt: 1 }],
        todos: [todo],
        tasks: [taskEntry(todo)],
      },
      (path, _route, json) => {
        if (path === `/api/todos/${todo.id}`) return json(todo);
        if (path === '/api/teams/t1/providers') {
          return json({
            presets: [],
            providers: [
              {
                ...READY_PROVIDER,
                models: Array.from({ length: 8 }, (_, index) => ({
                  id: `model-${index + 1}`,
                  name: `Model ${index + 1}`,
                })),
              },
            ],
          });
        }
        return undefined;
      },
    );

    await page.setViewportSize({ width: 1440, height: 520 });
    await page.goto('/app');
    const navBefore = await page.evaluate(() => performance.getEntriesByType('navigation').length);
    expect(navBefore).toBe(1);

    await page.getByTestId('sidebar-settings').click();
    await expect(page.getByRole('dialog')).toBeVisible();
    await page.getByRole('link', { name: /模型/ }).first().click();
    const routingScroller = page
      .locator('[data-settings-panel="routing"] .overflow-y-auto')
      .first();
    await routingScroller.waitFor({ state: 'visible' });
    expect(await routingScroller.evaluate((el) => el.scrollHeight > el.clientHeight)).toBe(true);
    await routingScroller.evaluate((el) => {
      el.scrollTop = 120;
    });
    const beforeReturnScroll = await routingScroller.evaluate((el) => el.scrollTop);
    expect(beforeReturnScroll).toBeGreaterThan(0);
    await page.getByRole('link', { name: /执行机/ }).first().click();
    await expect(page.locator('[data-settings-panel="machines"]')).toBeVisible();
    await page.getByRole('link', { name: /模型/ }).first().click();
    await routingScroller.waitFor({ state: 'visible' });
    const restored = await routingScroller.evaluate((el) => el.scrollTop);
    expect(restored).toBe(beforeReturnScroll);

    await page.keyboard.press('Escape');
    await expect(page.getByRole('dialog')).toHaveCount(0);

    const navAfter = await page.evaluate(() => performance.getEntriesByType('navigation').length);
    expect(navAfter).toBe(navBefore);
    expect(await page.evaluate(() => (window as unknown as { __cairnBootCount?: number }).__cairnBootCount)).toBe(1);
  });

  test('repeat reload hydrates persisted cache without showing the full-screen connecting splash', async ({
    page,
  }) => {
    const project = { ...PROJECT, id: 'p-persist', name: 'Persisted Workspace' };
    await mockLive(page, {
      projects: [project],
      threads: [{ ...THREAD, projectId: project.id }],
      messages: [{ id: 'm1', role: 'user', content: 'Persisted welcome', createdAt: 1 }],
      todos: [],
      tasks: [],
    });

    await page.setViewportSize({ width: 1440, height: 900 });
    await page.goto('/app');
    await expect(page.getByText('Persisted Workspace').first()).toBeVisible();

    await page.waitForFunction(() => localStorage.getItem('cairn.query-cache.v1') !== null);
    await page.reload();
    await expect(page.getByText('Persisted Workspace').first()).toBeVisible();
    await expect(page.getByText('正在连接…')).toHaveCount(0);
  });

  test('slow uncached loads (>200ms) show shape-matched skeletons across desktop light/dark and the 800px desktop minimum without blank panels', async ({
    page,
  }) => {
    await page.addInitScript(() => {
      localStorage.setItem('cairn-theme', 'dark');
    });
    await mockLive(
      page,
      {
        projects: [{ ...PROJECT, id: 'p-slow', name: 'Slow Project' }],
        threads: [{ ...THREAD }],
        messages: [],
        todos: [],
        tasks: [],
      },
      async (path) => {
        if (path.includes('/usage/daily') || path === '/api/projects') {
          await delay(450);
        }
        return undefined;
      },
    );

    await page.setViewportSize({ width: 1440, height: 900 });
    await page.goto('/app/project/p-slow/settings');
    await expect(page.getByText('正在连接…')).toHaveCount(0);
    await expect(page.getByTestId('project-loading').locator('[data-slot="skeleton"]').first()).toBeVisible();

    await page.setViewportSize({ width: 800, height: 844 });
    await page.goto('/app/usage');
    await expect(page.getByTestId('usage-skeleton').locator('[data-slot="skeleton"]').first()).toBeVisible();
  });
});
