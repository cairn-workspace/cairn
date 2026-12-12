import { expect, test } from '@playwright/test';
import { mockLive, PROJECT, TASK, THREAD } from './chief-home-mock';

// The shared Tabs, horizontal by default, stack the tab list above the panel. The session inspector is the page that
// renders them (the drawer's section tabs are plain buttons).
const SESSION = TASK.latestBuildId;

test('horizontal tabs stack the list above the panel', async ({ page }) => {
  await mockLive(page, { threads: [THREAD], messages: [], todos: [TASK], projects: [PROJECT] }, (path, _route, json) => {
    if (path === `/api/oar/sessions/${SESSION}/records`)
      return json({ sessionId: SESSION, records: [], checkpoint: null, latestGlobalSeq: 0, nextBeforeSeq: null });
    if (path === `/api/oar/sessions/${SESSION}`) return json({ id: SESSION, status: 'running' });
    return undefined;
  });
  await page.goto(`/oar/sessions/${SESSION}`);
  await page.getByTestId('oar-worker-inspector-toggle').click();

  const root = page.getByTestId('oar-inspector');
  await expect(root).toHaveAttribute('data-orientation', 'horizontal');
  await expect(root).toHaveCSS('flex-direction', 'column');
  const panel = page.getByTestId('oar-inspector-diff-panel');
  await expect(panel).toBeVisible();
  const list = await page.getByTestId('oar-inspector-tablist').boundingBox();
  const content = await panel.boundingBox();
  if (list === null || content === null) throw new Error('Expected tab list and panel boxes');
  expect(list.y + list.height).toBeLessThanOrEqual(content.y + 1);
});
