import { expect, type Page, test } from '@playwright/test';
import { HISTORY, mockLive, PROJECT, TASK, THREAD } from './chief-home-mock';

const BROWSER_COMPUTER = {
  id: 'comp-browser',
  kind: 'browser',
  scopeKey: 'chief:u1',
  state: 'running',
  controlHolder: 'none',
  handoffReason: null,
  machine: { id: 'm1', name: 'Mac', online: true },
  // The agent is using it, so the 电脑 tab opens this runner on 浏览器.
  activity: { inUse: true, title: 'example.com', todoId: null, threadId: null, at: 0 },
};

const SECOND_PROJECT = {
  ...PROJECT,
  id: 'p-docs',
  name: 'Docs',
  repoPath: '/Users/xmon/docs',
};

function setupMock(page: Page) {
  let streamOpened = false;
  let streamClosed = false;
  const controlCalls: string[] = [];

  return {
    isStreamOpened: () => streamOpened,
    isStreamClosed: () => streamClosed,
    controlCalls,
    async install() {
      await page.routeWebSocket('**/ws/browser-stream', (ws) => {
        streamOpened = true;
        ws.send(JSON.stringify({ type: 'status', viewportWidth: 1280, viewportHeight: 800, url: 'https://example.com' }) + '\n');
        ws.onClose(() => {
          streamClosed = true;
        });
      });

      await mockLive(
        page,
        {
          threads: [
            THREAD,
            { ...THREAD, id: 'chief-proj-1', projectId: 'proj-1', title: 'cairn' },
          ],
          messages: HISTORY,
          projects: [PROJECT, SECOND_PROJECT],
          todos: [TASK],
          machines: [{ id: 'm1', name: 'Mac', kind: 'local', online: true }],
          // The page is open on m1, where the Coordinator's browser runs.
          hereMachineId: 'm1',
          channels: {
            'proj-1': [
              { id: 'c1', role: 'user', content: '检查仓库构建', createdAt: 50 },
              { id: 'c2', role: 'assistant', content: '已检查完毕。', createdAt: 51 },
            ],
          },
        },
        (path, route, json) => {
          if (path === '/api/computers' && route.request().method() === 'GET') {
            return json({ computers: [BROWSER_COMPUTER] });
          }
          if (path === '/api/teams/t1/computers/comp-browser/screen' && route.request().method() === 'POST') {
            return json({
              path: '/ws/browser-stream',
              wsProtocols: [],
              kind: 'view',
              expiresAt: Date.now() + 60_000,
              generation: 1,
            });
          }
          if (path === '/api/teams/t1/computers/comp-browser/control') {
            const method = route.request().method();
            controlCalls.push(method);
            if (method === 'POST') {
              return json({ leaseId: 'lease-1', expiresAt: Date.now() + 60_000 });
            }
            if (method === 'DELETE') {
              return json({ released: true });
            }
          }
          if (path === '/api/teams/t1/runs') {
            return json({ runs: [] });
          }
          if (path === '/api/teams/t1/memories') {
            return json([]);
          }
          if (path === '/api/teams/t1/memory-edits/current') {
            return json(null);
          }
          if (path === '/api/teams/t1/memory-imports/candidates') {
            return json({ candidates: [] });
          }
          if (path === '/api/teams/t1/chief/memory-usage') {
            return json({ usage: null });
          }
          if (path === '/api/teams/t1/corrections') {
            return json({ corrections: [] });
          }
          if (path === '/api/teams/t1/files/readme.md') {
            return json({
              content: '# Cairn README\nHello world\n',
              mime: 'text/markdown',
              name: 'readme.md',
            });
          }
          return undefined;
        },
      );
    },
  };
}

test.describe('unified side panel lifecycle and persistence', () => {
  test.use({ viewport: { width: 1440, height: 900 } });

  test('the drawer keeps its pane and width across tabs, close and conversations, and releases the browser on close', async ({
    page,
  }) => {
    const env = setupMock(page);
    await env.install();
    await page.addInitScript(() => localStorage.setItem('cairn.locale', 'zh'));

    await page.goto('/app');
    await expect(page.getByTestId('home-c')).toBeVisible();

    const toggle = page.getByTestId('drawer-toggle');
    await toggle.click();
    const sidePanel = page.locator('aside.side-panel');
    await expect(sidePanel).toHaveAttribute('aria-label', '任务');
    await expect(toggle).toHaveAttribute('aria-expanded', 'true');
    await expect(sidePanel.getByRole('tab')).toHaveText(['详情', '电脑', '高级']);
    await expect(page).toHaveURL(/pane=tasks/);

    // The landmark is named for what the drawer shows: 高级, then the 记忆 page inside it.
    await sidePanel.getByTestId('drawer-tab-advanced').click();
    await expect(sidePanel).toHaveAttribute('aria-label', '高级');
    await expect(page).toHaveURL(/pane=memory/);
    await sidePanel.getByTestId('advanced-row-memory').click();
    await expect(sidePanel).toHaveAttribute('aria-label', '记忆');
    await sidePanel.getByTestId('advanced-back').click();
    await expect(sidePanel).toHaveAttribute('aria-label', '高级');

    await page.waitForFunction(() =>
      document
        .getAnimations()
        .every(
          (animation) =>
            animation.timeline !== document.timeline || animation.playState !== 'running' ||
            animation.effect?.getTiming().iterations === Number.POSITIVE_INFINITY,
        ),
    );
    const resizeHandle = sidePanel.getByRole('separator', { name: '调整面板宽度' });
    const handleBox = await resizeHandle.boundingBox();
    const initialPanelBox = await sidePanel.boundingBox();
    expect(handleBox).not.toBeNull();
    expect(initialPanelBox).not.toBeNull();
    await page.mouse.move(handleBox!.x + handleBox!.width / 2, handleBox!.y + handleBox!.height / 2);
    await page.mouse.down();
    await page.mouse.move(handleBox!.x - 90, handleBox!.y + handleBox!.height / 2, { steps: 6 });
    await page.mouse.up();
    const resizedBox = await sidePanel.boundingBox();
    expect(resizedBox!.width).toBeGreaterThan(initialPanelBox!.width + 40);

    await sidePanel.getByTestId('drawer-tab-tasks').click();
    await expect(sidePanel).toHaveAttribute('aria-label', '任务');
    const afterSwitchBox = await sidePanel.boundingBox();
    expect(Math.abs(afterSwitchBox!.width - resizedBox!.width)).toBeLessThanOrEqual(2);

    await sidePanel.getByTestId('side-panel-close').click();
    await expect(sidePanel).toHaveCount(0);
    await expect(toggle).toHaveAttribute('aria-expanded', 'false');
    await toggle.click();
    await expect(sidePanel).toHaveAttribute('aria-label', '任务');
    await expect(page).toHaveURL(/pane=tasks/);
    const reopenedBox = await sidePanel.boundingBox();
    expect(Math.abs(reopenedBox!.width - resizedBox!.width)).toBeLessThanOrEqual(2);

    const sidebar = page.locator('.board-shell > .board-sidebar');
    await expect(sidebar).toBeVisible();
    await sidebar.locator('[data-slot="sidebar-project-row"]').filter({ hasText: 'cairn' }).click();
    await expect(page).toHaveURL(/project=proj-1/);
    await expect(sidePanel).toBeVisible();
    await expect(sidePanel.getByTestId('drawer-tab-tasks')).toHaveAttribute('aria-selected', 'true');

    await sidebar.locator('[data-slot="sidebar-nav-row"]').filter({ hasText: 'Coordinator' }).click();
    await expect(page).not.toHaveURL(/project=/);
    await expect(sidePanel).toHaveAttribute('aria-label', '任务');

    await page.reload();
    await expect(sidePanel).toHaveAttribute('aria-label', '任务');
    await expect(page).toHaveURL(/pane=tasks/);

    await sidePanel.getByTestId('drawer-tab-computer').click();
    await expect(sidePanel).toHaveAttribute('aria-label', '执行机');
    await expect(page).toHaveURL(/pane=machines/);
    await expect.poll(() => env.isStreamOpened()).toBe(true);

    const takeOver = page.getByRole('button', { name: '接管' });
    if (await takeOver.isVisible()) {
      await takeOver.click();
      await expect.poll(() => env.controlCalls).toContain('POST');
    }

    await sidePanel.getByTestId('side-panel-close').click();
    await expect(sidePanel).toHaveCount(0);
    await expect.poll(() => env.isStreamClosed()).toBe(true);
    if (env.controlCalls.includes('POST')) {
      await expect.poll(() => env.controlCalls).toContain('DELETE');
    }
  });

  test('a file opened over the drawer keeps one clean head row, and the head toggle brings the drawer back', async ({
    page,
  }) => {
    const env = setupMock(page);
    await env.install();
    await page.addInitScript(() => localStorage.setItem('cairn.locale', 'zh'));

    await page.goto('/app?pane=machines');
    const sidePanel = page.locator('aside.side-panel');
    await expect(sidePanel).toHaveAttribute('aria-label', '执行机');
    await expect(sidePanel.getByTestId('drawer-tab-computer')).toHaveAttribute('aria-selected', 'true');

    await page.goto('/app?artifact=team-files/att-notes.log&artifactName=notes.log');
    const title = sidePanel.getByTestId('artifact-name');
    await expect(title).toHaveAttribute('data-name', 'notes.log');
    await expect(sidePanel.getByRole('tab')).toHaveCount(0);
    const head = sidePanel.locator('[data-panel-head]');
    const rows = () =>
      head.evaluate(
        (node) =>
          new Set(
            [...node.querySelectorAll<HTMLElement>('button, a')]
              .filter((control) => control.getBoundingClientRect().width > 0)
              .map((control) => {
                const box = control.getBoundingClientRect();
                return Math.round(box.top + box.height / 2);
              }),
          ).size,
      );
    expect(await rows()).toBe(1);
    await expect(head.getByTestId('artifact-name')).toHaveCount(1);
    expect(await head.evaluate((node) => node.scrollWidth - node.clientWidth)).toBeLessThanOrEqual(1);

    await page.getByTestId('drawer-toggle').click();
    await expect(sidePanel).toHaveAttribute('aria-label', '任务');
    await expect(title).toHaveCount(0);
    await expect(sidePanel.getByRole('tab')).toHaveCount(3);
  });

  test('works cleanly in dark mode and narrow 390px phone tabs without horizontal overflow', async ({
    page,
  }) => {
    const env = setupMock(page);
    await env.install();
    await page.addInitScript(() => {
      localStorage.setItem('cairn.locale', 'zh');
      localStorage.setItem('cairn-theme', 'dark');
    });

    await page.setViewportSize({ width: 390, height: 844 });
    await page.goto('/app');
    await expect(page.getByTestId('home-c')).toBeVisible();
    await page
      .getByRole('navigation', { name: '对话和面板分区' })
      .locator('a[href*="pane=tasks"]')
      .click();
    await expect(page.locator('aside.side-panel')).toBeVisible();
    const overflow = await page.evaluate(
      () => document.documentElement.scrollWidth > window.innerWidth,
    );
    expect(overflow).toBe(false);
  });
});
