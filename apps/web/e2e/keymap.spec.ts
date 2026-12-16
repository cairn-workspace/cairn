import { readFileSync } from 'node:fs';
import type { AddressInfo } from 'node:net';
import { expect, type Page, test } from '@playwright/test';
import { WebSocketServer } from 'ws';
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

declare global {
  interface Window {
    hostCalls: string[];
    sendMenu: (command: string) => void;
  }
}

/**
 * The desktop app. Its menu bar carries the app's chords and, when one is pressed or its item clicked, sends the
 * command to the page (the shell's `cairn:menu` event); `sendMenu` stands in for that. Its host bridge answers the
 * 更换主机 dialog and never restarts anything.
 */
async function asDesktopApp(page: Page) {
  await page.addInitScript(() => {
    const listeners = new Set<(command: string) => void>();
    window.hostCalls = [];
    const status = {
      activeId: 'local',
      connections: [
        { id: 'local', kind: 'local', name: 'This computer', url: null },
        { id: 'remote-mini', kind: 'remote', name: 'Mac mini', url: 'https://mini.tail4c2a.ts.net' },
      ],
      residentSupported: false,
      residentInstalled: false,
      attachedToResident: false,
    };
    const cairnDesktop = {
      menu: {
        subscribe: (listener: (command: string) => void) => {
          listeners.add(listener);
          return () => listeners.delete(listener);
        },
      },
      host: {
        status: async () => status,
        addRemote: async () => status,
        removeRemote: async () => status,
        switch: async (id: string) => {
          window.hostCalls.push(`switch ${id}`);
          return new Promise(() => {});
        },
        setResident: async () => status,
      },
    };
    Object.assign(window, { cairnDesktop });
    window.sendMenu = (command) => {
      for (const listener of listeners) listener(command);
    };
  });
}

/** A desktop build whose shell has no menu bar (the Tauri app before 12-11): the page answers the app's chords itself. */
async function asMenulessDesktopApp(page: Page) {
  await page.addInitScript(() => {
    Object.assign(window, { cairnDesktop: {} });
  });
}

const sendMenu = (page: Page, command: string) =>
  page.evaluate((sent) => window.sendMenu(sent), command);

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
  const sent = await mockLive(page, { threads: [THREAD], messages: [...HISTORY] }, (path, _route, json) =>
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
  const hint = page.getByTestId('selection-quote-hint');
  await expect(hint).toBeVisible();
  return { hint, sent };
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

test('settings.open: in the desktop app the menu bar carries ⌘, and its 设置… opens Settings, also from the composer', async ({ page }) => {
  await asDesktopApp(page);
  await openHome(page);
  await composer(page).click();
  await page.keyboard.press('Meta+Comma');
  await page.waitForTimeout(200);
  await expect(settings(page)).toBeHidden();
  await sendMenu(page, 'settings');
  await expect(settings(page)).toBeVisible();
});

test('settings.open: a desktop build without a menu bar opens Settings on ⌘, from the page', async ({ page }) => {
  await asMenulessDesktopApp(page);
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

test('task.new: 新建任务 in the desktop menu bar starts a task in the Coordinator composer', async ({ page }) => {
  await asDesktopApp(page);
  await openHome(page, TASKS);
  await expect(tasksPanel(page)).toBeVisible();
  await sendMenu(page, 'new-task');
  await expect(page).toHaveURL(/\/app\?scenario=01$/);
  await expect(composer(page)).toBeFocused();
});

test('search.open: 查找… in the desktop menu bar opens the palette, and a second one keeps it open', async ({ page }) => {
  await asDesktopApp(page);
  await openHome(page);
  await sendMenu(page, 'search');
  await expect(search(page)).toBeVisible();
  await sendMenu(page, 'search');
  await expect(search(page)).toBeVisible();
});

test('task.new: a desktop build without a menu bar starts a task on ⌘N from the page', async ({ page }) => {
  await asMenulessDesktopApp(page);
  await openHome(page, TASKS);
  await expect(tasksPanel(page)).toBeVisible();
  await page.keyboard.press('Meta+n');
  await expect(page).toHaveURL(/\/app\?scenario=01$/);
  await expect(composer(page)).toBeFocused();
});

test('search.open: a desktop build without a menu bar opens the palette on ⌘F from the page', async ({ page }) => {
  await asMenulessDesktopApp(page);
  await openHome(page);
  await page.keyboard.press('Meta+f');
  await expect(search(page)).toBeVisible();
});

test('page.reload: a desktop build without a menu bar reloads on ⌘R from the page; with one, the page leaves ⌘R to it', async ({ page }) => {
  await asMenulessDesktopApp(page);
  await openHome(page);
  const reloaded = page.waitForEvent('load', { timeout: 5_000 });
  await page.keyboard.press('Meta+r');
  await reloaded;
  await page.waitForSelector('.board-sidebar', { state: 'attached' });

  await asDesktopApp(page);
  await openHome(page);
  let loads = 0;
  page.on('load', () => {
    loads += 1;
  });
  await page.keyboard.press('Meta+r');
  await page.waitForTimeout(500);
  expect(loads).toBe(0);
});

test('history.back: a desktop build without a menu bar goes back one page on ⌘[ and ⌘] goes forward again', async ({ page }) => {
  await asMenulessDesktopApp(page);
  await openHome(page);
  await page.getByTestId('sidebar-settings').click();
  await expect(settings(page)).toBeVisible();
  await page.keyboard.press('Meta+BracketLeft');
  await expect(settings(page)).toBeHidden();
  await expect(page).toHaveURL(/\/app\?scenario=01$/);
  await page.keyboard.press('Meta+BracketRight');
  await expect(settings(page)).toBeVisible();
});

test('history.back: 后退 in the desktop menu bar goes back one page, never out of the app, and the page leaves ⌘[ to it', async ({ page }) => {
  await asDesktopApp(page);
  await openHome(page);
  await sendMenu(page, 'back');
  await page.waitForTimeout(200);
  await expect(page).toHaveURL(/\/app\?scenario=01$/);
  await page.getByTestId('sidebar-settings').click();
  await expect(settings(page)).toBeVisible();
  // The menu bar takes ⌘[ before the page; were the page to answer it as well, one press would go back twice.
  await page.keyboard.press('Meta+BracketLeft');
  await page.waitForTimeout(200);
  await expect(settings(page)).toBeVisible();
  await sendMenu(page, 'back');
  await expect(settings(page)).toBeHidden();
  await expect(page).toHaveURL(/\/app\?scenario=01$/);
});

test('history.forward: 前进 in the desktop menu bar goes forward again', async ({ page }) => {
  await asDesktopApp(page);
  await openHome(page);
  await page.getByTestId('sidebar-settings').click();
  await expect(settings(page)).toBeVisible();
  await page.goBack();
  await expect(settings(page)).toBeHidden();
  await sendMenu(page, 'forward');
  await expect(settings(page)).toBeVisible();
});

test('host.change: 更换主机… in the desktop menu bar or tray opens the 更换主机 dialog and changes nothing yet', async ({ page }) => {
  await asDesktopApp(page);
  await openHome(page);
  await sendMenu(page, 'change-host');
  const dialog = page.getByTestId('host-change-dialog');
  await expect(dialog).toBeVisible();
  await expect(dialog.getByTestId('host-change-target')).toHaveText([/Mac mini/, /新地址/]);
  expect(await page.evaluate(() => window.hostCalls)).toEqual([]);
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

test('sidebar.cancelDrag: Escape drops a lifted project back where it was', async ({ page }) => {
  await openHome(page, '/app?scenario=sidebar-project-icons');
  const projects = sidebar(page).locator('[data-sidebar-project-id]');
  await expect(projects).toHaveCount(4);
  const order = () => projects.evaluateAll((rows) => rows.map((row) => row.getAttribute('data-sidebar-project-id')));
  const before = await order();
  const first = await projects.nth(0).locator('[data-slot="sidebar-project-row"]').boundingBox();
  const second = await projects.nth(1).boundingBox();
  if (first === null || second === null) throw new Error('no project rows');
  const x = first.x + first.width / 2;
  await page.mouse.move(x, first.y + first.height / 2);
  await page.mouse.down();
  await page.mouse.move(x, second.y + second.height, { steps: 8 });
  await expect(projects.first()).toHaveAttribute('data-dragging', 'true');
  await page.keyboard.press('Escape');
  await page.mouse.up();
  await expect(sidebar(page).locator('[data-dragging]')).toHaveCount(0);
  expect(await order()).toEqual(before);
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

test('selection.quote: Enter on a selected reply stages the quote and focuses the composer', async ({
  page,
}) => {
  const { hint } = await selectLastReply(page);
  await expect(hint).toContainText('↵');
  await page.keyboard.press('Enter');
  await expect(hint).toHaveCount(0);
  await expect(page.getByTestId('composer-quote-text')).toHaveText(LAST_REPLY);
  await expect(composer(page)).toBeFocused();
});

test('selection.send: Cmd/Ctrl+Enter on a selected reply sends the quote immediately', async ({
  page,
}) => {
  const { hint, sent } = await selectLastReply(page);
  await expect(hint).toContainText('发送');
  await page.keyboard.press('ControlOrMeta+Enter');
  await expect(hint).toHaveCount(0);
  await expect.poll(() => sent.at(-1)).toBe(`<!-- reply source=m6 -->\n> ${LAST_REPLY}`);
});

test('selection.dismiss: Escape drops the selection hint and types nothing', async ({ page }) => {
  const { hint } = await selectLastReply(page);
  await page.keyboard.press('Escape');
  await expect(hint).toHaveCount(0);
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

test('desktop.shrink: Escape shrinks an enlarged desktop screen back to the panel', async ({ page }) => {
  const relay = new WebSocketServer({
    host: '127.0.0.1',
    port: 0,
    handleProtocols: (protocols) => (protocols.has('binary') ? 'binary' : false),
  });
  relay.on('connection', (ws) => {
    let stage = 0;
    ws.send(Buffer.from('RFB 003.008\n', 'ascii'));
    ws.on('message', (raw: Buffer) => {
      stage += 1;
      if (stage === 1) ws.send(Buffer.from([1, 1]));
      else if (stage === 2) ws.send(Buffer.from([0, 0, 0, 0]));
      else if (stage === 3) {
        const pf = [32, 24, 0, 1, 0, 255, 0, 255, 0, 255, 0, 8, 16, 0, 0, 0];
        ws.send(Buffer.from([0, 64, 0, 40, ...pf, 0, 0, 0, 2, 0x74, 0x77]));
      } else if (raw[0] === 3) {
        const head = Buffer.from([0, 0, 0, 1, 0, 0, 0, 0, 0, 64, 0, 40, 0, 0, 0, 0]);
        ws.send(Buffer.concat([head, Buffer.alloc(64 * 40 * 4, 0x40)]));
      }
    });
  });
  await new Promise<void>((resolve) => relay.once('listening', () => resolve()));
  page.once('close', () => relay.close());
  const screenUrl = `ws://127.0.0.1:${(relay.address() as AddressInfo).port}/desktop-stream`;
  await mockLive(
    page,
    {
      threads: [THREAD],
      messages: [],
      machines: [
        {
          id: 'm-tw',
          kind: 'remote',
          name: 'tw-dev',
          online: true,
          capabilities: { mcpServers: [], skills: [], osPlatform: 'linux', desktop: { ready: true } },
        },
      ],
    },
    (path, route, json) => {
      if (path === '/api/computers' && route.request().method() === 'GET') {
        return json({
          computers: [
            {
              id: 'comp-desk',
              kind: 'desktop',
              scopeKey: 'desktop:m-tw',
              state: 'running',
              controlHolder: 'none',
              handoffReason: null,
              machine: { id: 'm-tw', name: 'tw-dev', online: true },
              activity: null,
            },
          ],
        });
      }
      if (path === '/api/teams/t1/computers/comp-desk/screen' && route.request().method() === 'POST') {
        return json({
          path: screenUrl,
          wsProtocols: ['binary'],
          kind: 'view',
          expiresAt: Date.now() + 60_000,
          generation: 1,
        });
      }
      return undefined;
    },
  );
  await page.goto('/app?pane=machines');
  const screen = page.getByRole('complementary', { name: '执行机' }).getByTestId('computer-screen');
  await expect(screen).toHaveAttribute('data-state', 'live');
  await screen.getByTestId('desktop-screen-enlarge').click();
  const overlay = page.getByTestId('computer-screen');
  await expect(overlay).toHaveAttribute('data-enlarged', 'true');
  await page.keyboard.press('Escape');
  await expect(screen).not.toHaveAttribute('data-enlarged', 'true');
});

test('every binding in the keymap has a test here', () => {
  const source = readFileSync(new URL(import.meta.url), 'utf8');
  const missing = KEY_COMMAND_IDS.filter((id) => !source.includes(`test('${id}: `));
  expect(missing).toEqual([]);
});
