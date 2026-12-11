import { readFileSync } from 'node:fs';
import { expect, type Page, test } from '@playwright/test';
import { KEY_COMMAND_IDS } from '../src/keymap/bindings.js';
import { HISTORY, mockLive, TASK, THREAD } from './chief-home-mock';
import { expectDraft } from './plain-field';

// C44: one test per binding in src/keymap/bindings.ts, each named after its id; the last test keeps the two in step.
// Keys are pressed as a person presses them (page.keyboard), never dispatched to a handler.

const HOME = '/app?scenario=01';
const TASKS = '/app?scenario=01&pane=tasks';
const BOARD = '/app?scenario=home-c&pane=tasks';

const composer = (page: Page) => page.getByTestId('chief-composer-input').first();
const search = (page: Page) => page.getByRole('dialog', { name: '搜索' });
const settings = (page: Page) => page.getByRole('dialog', { name: '设置' });
const tasksPanel = (page: Page) => page.getByRole('complementary', { name: '任务' });
const sidebar = (page: Page) => page.locator('aside.board-sidebar');

/** The Tauri app: a desktop shell whose bridge has no menu bar of its own, so the page answers the app's chords. */
async function asDesktopApp(page: Page) {
  await page.addInitScript(() => {
    (window as unknown as { cairnDesktop: object }).cairnDesktop = {};
  });
}

async function openHome(page: Page, url = HOME) {
  await page.goto(url);
  await page.waitForSelector('.board-sidebar', { state: 'attached' });
}

async function blurAll(page: Page) {
  await page.evaluate(() => (document.activeElement as HTMLElement | null)?.blur());
}

const SVG = `<svg xmlns="http://www.w3.org/2000/svg" width="1200" height="1200" viewBox="0 0 1200 1200"><rect width="1200" height="1200" fill="#ecebe6"/><circle cx="600" cy="600" r="400" fill="#9a6500"/></svg>`;
const FILE_TASK = { ...TASK, id: 'todo-k', title: '画一张图', phase: 'done', seqNum: 15 };

async function openImage(page: Page) {
  await mockLive(page, { threads: [THREAD], messages: [], todos: [FILE_TASK] } as Parameters<typeof mockLive>[1], (path, route, json) => {
    if (path === `/api/todos/${FILE_TASK.id}`) return json(FILE_TASK);
    if (path === '/api/attachments/att-photo')
      return route.fulfill({ status: 200, contentType: 'image/svg+xml', body: SVG });
    return undefined;
  });
  await page.setViewportSize({ width: 1440, height: 900 });
  await page.goto('/app?artifact=att-photo.png&artifactName=diagram.png');
  const panel = page.getByTestId('artifact-panel');
  await expect(panel.getByTestId('file-preview-image')).toBeVisible();
  return { panel, fit: panel.getByTestId('artifact-zoom-fit') };
}

async function openPageWithHistory(page: Page) {
  const fileName = 'spec.html';
  const base = `/api/todos/${FILE_TASK.id}/design`;
  const version = (seq: number) => ({
    id: `ver-k${seq}`,
    todoId: FILE_TASK.id,
    fileName,
    seq,
    attachmentId: 'att-spec',
    sizeBytes: 64,
    source: 'agent',
    restoredFromSeq: null,
    createdAt: Date.now() - (3 - seq) * 60_000,
  });
  const older = version(1);
  const current = version(2);
  await mockLive(page, { threads: [THREAD], messages: [], todos: [FILE_TASK] } as Parameters<typeof mockLive>[1], (path, route, json) => {
    if (path === '/api/attachments/att-spec/artifact')
      return json({
        todoId: FILE_TASK.id,
        fileName,
        kind: 'page',
        versionId: current.id,
        versionSeq: 2,
        versionCount: 2,
        openComments: 0,
      });
    if (path === `/api/todos/${FILE_TASK.id}`) return json(FILE_TASK);
    if (path === base)
      return json({
        pages: [{ fileName, current, versionCount: 2, openComments: 0, shareToken: null }],
        shareOrigin: null,
      });
    if (path === `${base}/${fileName}/versions`) return json([older, current]);
    if (path === `${base}/${fileName}/comments`) return json([]);
    if (/^\/api\/design\/versions\/ver-k\d\/page$/.test(path))
      return route.fulfill({ status: 200, contentType: 'text/html', body: '<!doctype html><h1>Spec</h1>' });
    return undefined;
  });
  await page.setViewportSize({ width: 1440, height: 900 });
  await page.goto(`/app?artifact=att-spec.html&artifactName=${fileName}`);
  return page.getByTestId('artifact-panel');
}

const LAST_REPLY = '这条和 #9 是同一处，已经补给它了。';

async function selectLastReply(page: Page) {
  await mockLive(page, { threads: [THREAD], messages: [...HISTORY] }, (path, _route, json) =>
    path === '/api/todos/todo-1' ? json(TASK) : undefined,
  );
  await page.goto('/app');
  await expect(page.getByTestId('home-c').getByTestId('chief-stream')).toContainText(LAST_REPLY);
  const bubble = page.locator('[data-reply-source="m6"] [data-slot="reply-bubble"]').first();
  await bubble.scrollIntoViewIfNeeded();
  const box = await bubble.boundingBox();
  if (box === null) throw new Error('no reply bubble');
  await page.mouse.move(box.x + 4, box.y + box.height / 2);
  await page.mouse.down();
  await page.mouse.move(box.x + box.width - 4, box.y + box.height / 2, { steps: 6 });
  await page.mouse.up();
  const pill = page.getByTestId('selection-reply-bar');
  await expect(pill).toBeVisible();
  return pill;
}

const tick = (page: Page, title: string) =>
  tasksPanel(page)
    .locator('[data-slot="task-row-frame"]')
    .filter({ hasText: title })
    .getByRole('checkbox')
    .click();

test('search.toggle: ⌘K opens the palette and closes it again', async ({ page }) => {
  await openHome(page);
  await page.keyboard.press('Meta+k');
  await expect(search(page)).toBeVisible();
  await page.keyboard.press('Meta+k');
  await expect(search(page)).toBeHidden();
});

test('coordinator.open: ⌘J leaves the tasks pane for the Coordinator with its composer focused', async ({ page }) => {
  await openHome(page, TASKS);
  await expect(tasksPanel(page)).toBeVisible();
  await page.keyboard.press('Meta+j');
  await expect(page).toHaveURL(/\/app\?scenario=01$/);
  await expect(composer(page)).toBeFocused();
});

test('settings.open: ⌘, opens Settings in the browser and the sidebar names the key', async ({ page }) => {
  await openHome(page);
  await page.getByTestId('sidebar-settings').hover();
  await expect(page.locator('[data-slot="tooltip-content"] [data-slot="kbd"]')).toHaveText(/^(⌘,|Ctrl\+,)$/);
  await page.mouse.move(700, 400);
  await page.keyboard.press('Meta+Comma');
  await expect(settings(page)).toBeVisible();
  await expect(page).toHaveURL(/\/app\/settings\//);
});

test('settings.open: ⌘, opens Settings in the desktop app, also from the composer', async ({ page }) => {
  await asDesktopApp(page);
  await openHome(page);
  await composer(page).click();
  await page.keyboard.press('Meta+Comma');
  await expect(settings(page)).toBeVisible();
});

test('sidebar.toggle: ⌘\\ folds and unfolds the sidebar', async ({ page }) => {
  await openHome(page);
  await expect(sidebar(page)).not.toHaveAttribute('data-collapsed', 'true');
  await page.keyboard.press('Meta+Backslash');
  await expect(sidebar(page)).toHaveAttribute('data-collapsed', 'true');
  await page.keyboard.press('Meta+Backslash');
  await expect(sidebar(page)).not.toHaveAttribute('data-collapsed', 'true');
});

test('task.new: ⌘N in the desktop app starts a task in the Coordinator composer', async ({ page }) => {
  await asDesktopApp(page);
  await openHome(page, TASKS);
  await expect(tasksPanel(page)).toBeVisible();
  await page.keyboard.press('Meta+n');
  await expect(page).toHaveURL(/\/app\?scenario=01$/);
  await expect(composer(page)).toBeFocused();
});

test('search.open: ⌘F in the desktop app opens the palette, and a second ⌘F keeps it open', async ({ page }) => {
  await asDesktopApp(page);
  await openHome(page);
  await page.keyboard.press('Meta+f');
  await expect(search(page)).toBeVisible();
  await page.keyboard.press('Meta+f');
  await expect(search(page)).toBeVisible();
});

test('page.reload: ⌘R in the desktop app reloads the page', async ({ page }) => {
  await asDesktopApp(page);
  await openHome(page);
  const reloaded = page.waitForEvent('load', { timeout: 5_000 });
  await page.keyboard.press('Meta+r');
  await reloaded;
  await page.waitForSelector('.board-sidebar', { state: 'attached' });
});

test('history.back: ⌘[ in the desktop app goes back a page, never out of the app', async ({ page }) => {
  await asDesktopApp(page);
  await openHome(page);
  await page.keyboard.press('Meta+BracketLeft');
  await page.waitForTimeout(200);
  await expect(page).toHaveURL(/\/app\?scenario=01$/);
  await page.getByTestId('sidebar-settings').click();
  await expect(settings(page)).toBeVisible();
  await page.keyboard.press('Meta+BracketLeft');
  await expect(settings(page)).toBeHidden();
  await expect(page).toHaveURL(/\/app\?scenario=01$/);
});

test('history.forward: ⌘] in the desktop app goes forward again', async ({ page }) => {
  await asDesktopApp(page);
  await openHome(page);
  await page.getByTestId('sidebar-settings').click();
  await expect(settings(page)).toBeVisible();
  await page.goBack();
  await expect(settings(page)).toBeHidden();
  await page.keyboard.press('Meta+BracketRight');
  await expect(settings(page)).toBeVisible();
});

test('artifact.zoomIn: ⌘= zooms the open image in', async ({ page }) => {
  const { fit } = await openImage(page);
  await expect(fit).toHaveText('适应');
  await page.keyboard.press('Meta+Equal');
  await expect(fit).toHaveText(/^\d+%$/);
});

test('artifact.zoomOut: ⌘- zooms the open image out', async ({ page }) => {
  const { fit } = await openImage(page);
  await page.keyboard.press('Meta+Equal');
  await page.keyboard.press('Meta+Equal');
  await expect(fit).toHaveText(/^\d+%$/);
  const zoomedIn = Number((await fit.innerText()).replace('%', ''));
  await page.keyboard.press('Meta+Minus');
  await expect.poll(async () => Number((await fit.innerText()).replace('%', ''))).toBeLessThan(zoomedIn);
});

test('artifact.zoomFit: ⌘0 fits the open image again', async ({ page }) => {
  const { fit } = await openImage(page);
  await page.keyboard.press('Meta+Equal');
  await expect(fit).toHaveText(/^\d+%$/);
  await page.keyboard.press('Meta+Digit0');
  await expect(fit).toHaveText('适应');
});

test('artifact.close: Escape closes the artifact panel, but not from the composer', async ({ page }) => {
  const { panel } = await openImage(page);
  await composer(page).click();
  await page.keyboard.press('Escape');
  await expect(panel).toBeVisible();
  await blurAll(page);
  await page.keyboard.press('Escape');
  await expect(panel).toHaveCount(0);
  await expect(page).not.toHaveURL(/artifact=/);
});

test('artifact.closeHistory: Escape closes the version history before the panel', async ({ page }) => {
  const panel = await openPageWithHistory(page);
  await panel.getByTestId('artifact-history-toggle').click();
  const history = panel.getByTestId('artifact-history');
  await expect(history).toBeVisible();
  await page.keyboard.press('Escape');
  await expect(history).toBeHidden();
  await expect(panel).toBeVisible();
  await page.keyboard.press('Escape');
  await expect(panel).toHaveCount(0);
});

test('task.back: Escape leaves an open task for the task list', async ({ page }) => {
  await openHome(page, BOARD);
  await tasksPanel(page).locator('[data-slot="task-row-frame"]').filter({ hasText: 'Fold finished turns' }).click();
  const view = page.getByTestId('task-stream-view');
  await expect(view).toBeVisible();
  await blurAll(page);
  await page.keyboard.press('Escape');
  await expect(view).toHaveCount(0);
  await expect(tasksPanel(page).locator('[data-slot="task-row-frame"]').first()).toBeVisible();
});

test('tasks.clearPicks: Escape clears the picked tasks', async ({ page }) => {
  await openHome(page, BOARD);
  const bar = tasksPanel(page).locator('[data-slot="tasks-selection-bar"]');
  await tick(page, 'Fold finished turns');
  await expect(bar).toContainText('已选 1 个');
  await page.keyboard.press('Escape');
  await expect(bar).toHaveCount(0);
});

test('dialog.dismiss: Escape closes the confirmation and only the confirmation', async ({ page }) => {
  await openHome(page, BOARD);
  const bar = tasksPanel(page).locator('[data-slot="tasks-selection-bar"]');
  await tick(page, 'Orb canary round 7');
  await tasksPanel(page).getByTestId('tasks-selection-resolve').click();
  const confirm = page.getByRole('alertdialog', { name: '停止并标记完成' });
  await expect(confirm).toBeVisible();
  await page.keyboard.press('Escape');
  await expect(confirm).toHaveCount(0);
  await expect(bar).toContainText('已选 1 个');
});

test('selection.reply: R on a selected reply opens the quote box', async ({ page }) => {
  const pill = await selectLastReply(page);
  await expect(pill.getByTestId('selection-quote')).toContainText('R');
  await page.keyboard.press('r');
  await expect(page.getByTestId('selection-quote-box')).toBeVisible();
  await expect(page.getByTestId('selection-quote-input')).toBeFocused();
});

test('selection.dismiss: Escape drops the selection pill and types nothing', async ({ page }) => {
  const pill = await selectLastReply(page);
  await page.keyboard.press('Escape');
  await expect(pill).toHaveCount(0);
  await expectDraft(composer(page)).toBe('');
});

test('typing.focusField: a typed character with nothing focused lands in the composer', async ({ page }) => {
  await openHome(page);
  await expect(composer(page)).toBeVisible();
  await blurAll(page);
  await page.keyboard.type('hi');
  await expect(composer(page)).toBeFocused();
  await expectDraft(composer(page)).toBe('hi');
});

test('every binding in the keymap has a test here', () => {
  const source = readFileSync(new URL(import.meta.url), 'utf8');
  const missing = KEY_COMMAND_IDS.filter((id) => !source.includes(`test('${id}: `));
  expect(missing).toEqual([]);
});
