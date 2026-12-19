import { expect, type Locator, type Page, test } from '@playwright/test';
import { mockLive, sessionRecordsBody, TASK, taskEntry, THREAD } from './chief-home-mock';

const details = (page: Page) => page.getByRole('complementary', { name: '任务', exact: true });
const docked = (page: Page) => page.getByTestId('docked-task-panel');

async function edges(page: Page) {
  return page.evaluate(() =>
    Object.fromEntries(
      (
        [
          ['chat', '[data-testid="home-c"]'],
          ['task', '[data-testid="docked-task-panel"]'],
          ['details', 'aside[aria-label="任务"]'],
        ] as const
      ).map(([name, selector]) => {
        const box = document.querySelector(selector)!.getBoundingClientRect();
        return [name, { left: Math.round(box.left), right: Math.round(box.right), width: Math.round(box.width) }];
      }),
    ),
  );
}

async function drag(page: Page, handle: Locator, dx: number) {
  const box = await handle.boundingBox();
  if (box === null) throw new Error('resize handle is not on screen');
  const y = box.y + box.height / 2;
  await page.mouse.move(box.x + box.width / 2, y);
  await page.mouse.down();
  await page.mouse.move(box.x + box.width / 2 + dx, y, { steps: 8 });
  await page.mouse.up();
}

async function openDockedTask(page: Page, width: number) {
  const at = Date.now() - 60_000;
  const records = [
    { sessionId: TASK.latestBuildId, runEpoch: 1, oarSeq: 1, globalSeq: 1, at, kind: 'user', payload: { event: 'user_message', input: '修好计数' } },
    { sessionId: TASK.latestBuildId, runEpoch: 1, oarSeq: 2, globalSeq: 2, at: at + 1, kind: 'assistant', payload: { text: '计数已经修好。', messageId: 'm-2' } },
  ];
  await mockLive(
    page,
    { threads: [THREAD], messages: [], tasks: [taskEntry({ section: 'working' })], todos: [TASK] },
    (path, route, json) =>
      path === `/api/oar/sessions/${TASK.latestBuildId}/records`
        ? json(sessionRecordsBody(TASK.latestBuildId, records, route))
        : undefined,
  );
  await page.setViewportSize({ width, height: 860 });
  await page.goto('/app?pane=tasks');
  await details(page).locator('[data-slot="task-row"]').filter({ hasText: TASK.title }).click();
  await expect(docked(page)).toBeVisible();
}

test('the task docked between the conversation and Details widens from its left edge, keeps that width, and the Details edge leaves it alone', async ({
  page,
}) => {
  await openDockedTask(page, 1920);
  await expect(docked(page)).toHaveAttribute('data-docked', '');
  const handle = docked(page).getByTestId('side-panel-resize');
  await expect(handle).toHaveCount(1);
  await expect(handle).toHaveAttribute('aria-label', '调整面板宽度');

  const start = await edges(page);
  const handleBox = await handle.boundingBox();
  expect(Math.abs((handleBox?.x ?? 0) + (handleBox?.width ?? 0) / 2 - (start.task!.left - 4))).toBeLessThanOrEqual(8);

  await drag(page, handle, -120);
  const wider = await edges(page);
  expect(wider.task!.width - start.task!.width).toBeGreaterThanOrEqual(110);
  expect(wider.details!.width).toBe(start.details!.width);
  expect(wider.chat!.right).toBeLessThanOrEqual(wider.task!.left);
  await expect(docked(page)).toHaveAttribute('data-docked', '');

  await drag(page, details(page).getByTestId('side-panel-resize'), -80);
  const drawerWider = await edges(page);
  expect(drawerWider.details!.width - wider.details!.width).toBeGreaterThanOrEqual(70);
  expect(drawerWider.task!.width).toBe(wider.task!.width);

  await page.reload();
  await expect(docked(page)).toBeVisible();
  await expect.poll(async () => (await edges(page)).task!.width).toBe(drawerWider.task!.width);

  await drag(page, docked(page).getByTestId('side-panel-resize'), -2000);
  const widest = await edges(page);
  expect(widest.chat!.width).toBeGreaterThanOrEqual(400);
  await expect(docked(page)).toHaveAttribute('data-docked', '');

  const keyHandle = docked(page).getByTestId('side-panel-resize');
  await keyHandle.focus();
  await page.keyboard.press('ArrowRight');
  await expect.poll(async () => (await edges(page)).task!.width).toBe(widest.task!.width - 16);

  await keyHandle.dblclick();
  await expect.poll(async () => (await edges(page)).task!.width).toBeLessThan(widest.task!.width - 16);
  await expect.poll(async () => (await edges(page)).task!.width).toBeLessThanOrEqual(600);
});

test('a task floating over a narrow conversation widens from its left edge too', async ({ page }) => {
  await openDockedTask(page, 1280);
  await expect(docked(page)).toHaveAttribute('data-docked', 'floating');
  const handle = docked(page).getByTestId('side-panel-resize');
  await expect(handle).toHaveCount(1);
  const start = await edges(page);
  await drag(page, handle, -100);
  const wider = await edges(page);
  expect(wider.task!.width - start.task!.width).toBeGreaterThanOrEqual(90);
  expect(wider.details!.width).toBe(start.details!.width);
  await expect(page.getByTestId('docked-task-scrim')).toBeVisible();
});
