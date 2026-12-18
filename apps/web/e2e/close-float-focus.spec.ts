import { expect, type Page, test } from '@playwright/test';
import { HISTORY, mockLive, TASK, taskEntry, THREAD } from './chief-home-mock';
import { expectDraft } from './plain-field';

const composer = (page: Page) =>
  page.getByTestId('home-c').getByTestId('chief-composer-input').first();
const taskPanel = (page: Page) => page.getByTestId('docked-task-panel');
const taskRow = (page: Page) =>
  page.locator('aside.side-panel [data-slot="task-row"]').filter({ hasText: TASK.title });

async function openCoordinatorWithDetails(page: Page) {
  const entry = taskEntry({ id: TASK.id, section: 'working' });
  await mockLive(page, { threads: [THREAD], messages: [...HISTORY], tasks: [entry], todos: [TASK] }, (path, _route, json) =>
    path === `/api/todos/${TASK.id}` ? json(TASK) : undefined,
  );
  await page.setViewportSize({ width: 1280, height: 820 });
  await page.goto('/app?pane=tasks');
  await expect(taskRow(page)).toBeVisible();
}

async function openFromCoordinator(page: Page) {
  await page.getByTestId('home-c').getByTestId('chief-stream').getByTestId('task-mention').first().click();
  await expect(taskPanel(page)).toHaveAttribute('data-docked', 'floating');
}

test('Esc on a floating task view opened from the Coordinator puts focus back in the Coordinator composer', async ({
  page,
}) => {
  await openCoordinatorWithDetails(page);
  await openFromCoordinator(page);

  await page.keyboard.press('Escape');

  await expect(taskPanel(page)).toHaveCount(0);
  await expect(composer(page)).toBeFocused();
  await page.keyboard.type('x');
  await expectDraft(composer(page)).toBe('x');
});

test('a click on the scrim of a floating task view opened from the Coordinator puts focus back in its composer', async ({
  page,
}) => {
  await openCoordinatorWithDetails(page);
  await openFromCoordinator(page);

  const scrim = await page.getByTestId('docked-task-scrim').boundingBox();
  if (scrim === null) throw new Error('no scrim');
  await page.mouse.click(scrim.x + 80, scrim.y + scrim.height / 2);

  await expect(taskPanel(page)).toHaveCount(0);
  await expect(composer(page)).toBeFocused();
});

test('Esc on a task view opened from its row in 详情 puts focus back on that row, even after one opened from the Coordinator', async ({
  page,
}) => {
  await openCoordinatorWithDetails(page);
  await openFromCoordinator(page);
  await page.keyboard.press('Escape');
  await expect(composer(page)).toBeFocused();

  await taskRow(page).click();
  await expect(taskPanel(page)).toBeVisible();

  await page.keyboard.press('Escape');

  await expect(taskPanel(page)).toHaveCount(0);
  await expect(taskRow(page)).toBeFocused();
});
