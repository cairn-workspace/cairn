import { expect, test } from '@playwright/test';
import { mockLive, PROJECT, TASK, THREAD } from './chief-home-mock';

// The inspector on the session page (`/oar/sessions/:id`, 详情) offers the four panels that carry data: 变更, 预览,
// 终端 and 视口. The memory and task tabs it once had were never given anything to show, so they are gone and 变更 opens.

const SESSION = TASK.latestBuildId;

test('the session page inspector has no 任务 or 记忆 tab and opens on 变更', async ({ page }) => {
  await mockLive(page, { threads: [THREAD], messages: [], todos: [TASK], projects: [PROJECT] }, (path, _route, json) => {
    if (path === `/api/oar/sessions/${SESSION}/records`)
      return json({ sessionId: SESSION, records: [], checkpoint: null, latestGlobalSeq: 0, nextBeforeSeq: null });
    if (path === `/api/oar/sessions/${SESSION}`) return json({ id: SESSION, status: 'running' });
    return undefined;
  });
  await page.goto(`/oar/sessions/${SESSION}`);
  await page.getByTestId('oar-worker-inspector-toggle').click();

  const tablist = page.getByTestId('oar-inspector-tablist');
  await expect(tablist.getByRole('tab')).toHaveText(['变更', '预览', '终端', '视口']);
  await expect(page.getByTestId('oar-inspector-tab-tasks')).toHaveCount(0);
  await expect(page.getByTestId('oar-inspector-tab-memory')).toHaveCount(0);
  await expect(page.getByTestId('oar-inspector-tab-diff')).toHaveAttribute('aria-selected', 'true');
  await expect(page.getByTestId('oar-inspector-diff-panel')).toBeVisible();
  await expect(page.getByTestId('oar-inspector-memory-tasks-panel')).toHaveCount(0);
});
