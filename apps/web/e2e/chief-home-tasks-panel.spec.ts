import { todoDocEventSchema } from '@cairn/shared';
import { expect, type Page, test } from '@playwright/test';
import { mockLive, sessionRecordsBody, TASK, taskEntry, THREAD } from './chief-home-mock';
import { tops } from './live-stability';

const HOME = '/app?scenario=home-c';

const panel = (page: Page) => page.getByRole('complementary', { name: '任务', exact: true });
const madePanel = (page: Page) => page.getByRole('complementary', { name: '成果' });
const schedulesPanel = (page: Page) => page.getByRole('complementary', { name: '定时' });
const drawerToggle = (page: Page) => page.getByTestId('drawer-toggle');

// Details folds 接下来 and 已完成 under the active sections (S7); each label row opens its fold.
const openFold = (page: Page, fold: 'next' | 'done') =>
  panel(page).getByTestId(`details-fold-${fold}-toggle`).click();

// Schedules are a page of the drawer's 详情 tab: its 定时 row.
async function openSchedules(page: Page, url = HOME) {
  await page.goto(`${url}${url.includes('?') ? '&' : '?'}pane=tasks`);
  await page.getByTestId('details-row-schedules').click();
  await expect(schedulesPanel(page)).toBeVisible();
}

test('the drawer toggle opens Details with sections in Duet order, the needs-you count in the tab title', async ({
  page,
}) => {
  await page.goto(HOME);
  await expect(panel(page)).toHaveCount(0);
  await expect(page).toHaveTitle('(3) Cairn');
  await drawerToggle(page).click();
  await expect(panel(page)).toBeVisible();
  await expect(page).toHaveURL(/[?&]pane=tasks/);
  const sections = panel(page).getByTestId('tasks-section');
  await expect(sections).toHaveCount(2);
  await expect(sections.nth(0)).toHaveAttribute('data-section', 'needs_input');
  await expect(sections.nth(1)).toHaveAttribute('data-section', 'working');
  await expect(sections.nth(0)).toContainText('Fold finished turns into purpose and duration');
  await expect(sections.nth(0)).toContainText('Connect a Claude subscription token');
  await expect(sections.nth(1)).toContainText('Orb canary round 7');
  await expect(sections.nth(1)).toContainText('Rerun the relay probe');
  await expect(panel(page).getByTestId('details-fold-next-toggle')).toHaveText('接下来1');
  await expect(panel(page).getByTestId('details-fold-done-toggle')).toHaveText(/^已完成\d+$/);
  await expect(panel(page)).not.toContainText('Sidebar status groups');

  await page.reload();
  await expect(panel(page)).toBeVisible();
  await drawerToggle(page).click();
  await expect(panel(page)).toHaveCount(0);
  await expect(page).not.toHaveURL(/pane=/);
});

test('rows are one quiet line; a row waiting on the owner adds what waits, and every row describes its status and where to act', async ({
  page,
}) => {
  await page.goto(`${HOME}&pane=tasks`);
  const waiting = panel(page).locator('[data-slot="task-row"][data-waiting]');
  await expect(waiting).toHaveCount(3);
  for (const row of await waiting.all()) {
    await expect(row.locator('[data-slot="task-row-what"]')).toBeVisible();
    await expect(row).not.toHaveAccessibleDescription(/合并/);
    expect(await row.evaluate((el) => el.getBoundingClientRect().height)).toBeLessThanOrEqual(60);
  }
  const question = panel(page)
    .locator('[data-section="needs_input"] [data-slot="task-row"]')
    .first();
  await expect(question).toContainText('Relay model');
  await expect(question).toHaveAccessibleDescription(/在对话里回答/);
  await expect(
    panel(page).locator('[data-slot="task-row"]').filter({ hasText: 'Connect a Claude' }),
  ).toHaveAccessibleDescription(/到任务里回答/);
  await expect(
    panel(page).locator('[data-slot="task-row"]').filter({ hasText: 'Fold finished turns' }),
  ).toHaveAccessibleDescription(/待回答 · 在问你一个问题 →/);
  const working = panel(page).locator('[data-section="working"] [data-slot="task-row"]');
  await expect(working.locator('[data-slot="task-row-what"]')).toHaveCount(0);
  await expect(working.filter({ hasText: 'Push for finished threads' })).toHaveAccessibleDescription(
    /^运行中 · /,
  );
  await expect(working.first()).not.toHaveAccessibleDescription(/→/);
  await expect(panel(page).locator('[data-slot="task-row-running"]')).toHaveCount(0);
  for (const row of await working.all()) {
    expect(await row.evaluate((el) => el.getBoundingClientRect().height)).toBeLessThanOrEqual(50);
  }
  await working.filter({ hasText: 'Push for finished threads' }).hover();
  const hoverCard = page.getByTestId('task-row-hover-card');
  await expect(hoverCard).toBeVisible();
  await expect(hoverCard).toHaveAttribute('data-task-hover-card', '');
  await expect(hoverCard).toContainText('运行中');
  await expect(hoverCard).not.toContainText('打开任务');
  await expect(page.locator('[data-slot="task-row-tooltip"]')).toHaveCount(0);
  await page.mouse.move(1, 1);
  await expect(hoverCard).toHaveCount(0);
});

test('completable rows lead with unified status icons at rest that reveal a checkbox on hover while failed rows show retry/archive actions', async ({
  page,
}) => {
  await page.goto(`${HOME}&pane=tasks`);
  const frames = panel(page).locator('[data-slot="task-row-frame"]');
  await expect(frames).toHaveCount(7);
  const leads = await frames.evaluateAll((rows) =>
    rows.map((row) => {
      const frame = row.getBoundingClientRect();
      const mark = row.querySelector('[data-slot="task-status-icon"]')!;
      const markBox = mark.getBoundingClientRect();
      const box = row.querySelector('[data-slot="checkbox"]');
      return {
        state: mark.getAttribute('data-status-icon'),
        markOpacity: getComputedStyle(mark.parentElement ?? mark).opacity,
        hasCheckbox: box !== null,
        checkboxOpacity: box ? getComputedStyle(box).opacity : null,
        mark: [
          markBox.left + markBox.width / 2 - frame.left,
          Math.round(markBox.top + markBox.height / 2 - frame.top),
          markBox.width,
          markBox.height,
        ],
        height: Math.round(frame.height),
        twoLine: row.querySelector('[data-slot="task-row-what"], [data-slot="task-row-place"]') !== null,
      };
    }),
  );
  expect(leads.map((lead) => lead.state)).toEqual([
    'waiting',
    'waiting',
    'waiting',
    'failed',
    'running',
    'running',
    'running',
  ]);
  for (const lead of leads) {
    expect(lead.markOpacity).toBe('1');
    expect(lead.mark).toEqual([20, 16, 16, 16]);
    if (lead.hasCheckbox) expect(lead.checkboxOpacity).toBe('0');
    if (!lead.twoLine) expect(lead.height).toBe(32);
  }
  const completable = frames.nth(1);
  await completable.hover();
  await expect
    .poll(() =>
      completable.locator('[data-slot="checkbox"]').evaluate((el) => getComputedStyle(el).opacity),
    )
    .toBe('1');
  await page.mouse.move(1, 1);

  const question = frames.filter({ hasText: 'Relay model' });
  await expect(question.locator('[data-slot="checkbox"]')).toHaveCount(0);
  await question.locator('[data-slot="task-row-why"]').hover();
  await expect(page.locator('[data-slot="tooltip-content"]')).toHaveText(
    'Coordinator 在问你，到对话里回答',
  );
  await page.mouse.move(1, 1);
  const failed = frames.filter({ hasText: 'Rerun the relay probe' });
  await expect(failed.locator('[data-slot="checkbox"]')).toHaveCount(0);
  await expect(failed.locator('[data-slot="task-row-why"]')).toHaveCount(0);
  await expect(failed.locator('[data-slot="task-status-icon"][data-status-icon="failed"]')).toHaveCount(1);
  await expect(failed.locator('[data-testid="task-row-retry"]')).toBeVisible();
  await expect(failed.locator('[data-testid="task-row-archive"]')).toBeVisible();
});

test('the Up next and Done folds list their own entries, and Schedules list under 详情', async ({ page }) => {
  await page.goto(`${HOME}&pane=tasks`);
  const next = panel(page).locator('[data-section="up_next"] [data-slot="task-row"]');
  await expect(next).toHaveCount(0);
  await openFold(page, 'next');
  await expect(next).toHaveCount(1);
  await expect(next).toContainText('Sidebar status groups');
  await openFold(page, 'done');
  await expect(panel(page).locator('[data-section="resolved"]')).toContainText(
    'Unread dot on threads',
  );
  await expect(panel(page).locator('[data-section="resolved"] [data-slot="task-row"]')).toContainText(
    /\d+月\d+日/,
  );
  await openSchedules(page);
  await expect(schedulesPanel(page).locator('[data-slot="schedule-row"]')).toHaveCount(3);
  await expect(schedulesPanel(page)).not.toContainText('管理定时');
});

// C10 (apps/web/design/surfaces/tasks.md): a row that stands for work shows its state and its age. In every section,
// folds open, each row shows its square mark (state) and, on the title's line, how long it has been in that state: a
// compact age (20m, 3h, 2d) or, once done, the day it finished.
test('C10: every task row shows its state and its age, at 1440 and at 390', async ({ page }) => {
  for (const viewport of [
    { width: 1440, height: 900 },
    { width: 390, height: 844 },
  ]) {
    await page.setViewportSize(viewport);
    await page.goto(`${HOME}&pane=tasks`);
    await openFold(page, 'next');
    await openFold(page, 'done');
    await expect(panel(page).locator('[data-section="resolved"] [data-slot="task-row"]')).not.toHaveCount(0);
    const frames = panel(page).locator('[data-slot="task-row-frame"]');
    await expect(frames).toHaveCount(9);
    for (const frame of await frames.all()) {
      const title = (await frame.locator('[data-slot="task-row-title"]').innerText()).trim();
      const mark = frame.locator('[data-mark], [data-status-icon]');
      await expect(mark, `${title} at ${viewport.width}: state`).toHaveCount(1);
      await expect(mark, `${title} at ${viewport.width}: state`).toBeVisible();
      expect(['waiting', 'running', 'failed', 'done', 'idle'], `${title}: state`).toContain(
        (await mark.getAttribute('data-mark')) ?? (await mark.getAttribute('data-status-icon')),
      );
      const age = frame.locator('[data-slot="task-row-stamp"], [data-slot="task-row-date"]');
      await expect(age, `${title} at ${viewport.width}: age`).toHaveCount(1);
      await expect(age, `${title} at ${viewport.width}: age`).toBeVisible();
      await expect(age, `${title} at ${viewport.width}: age`).toHaveText(/^(\d+[mhdwy]|\d+月\d+日)$/);
      // The age sits on the title's line, inside the row.
      const [row, ageBox, titleBox] = await Promise.all([
        frame.boundingBox(),
        age.boundingBox(),
        frame.locator('[data-slot="task-row-title"]').boundingBox(),
      ]);
      expect(ageBox && row && titleBox).toBeTruthy();
      if (ageBox && row && titleBox) {
        expect(ageBox.x + ageBox.width).toBeLessThanOrEqual(row.x + row.width + 0.5);
        expect(Math.abs(ageBox.y + ageBox.height / 2 - (titleBox.y + titleBox.height / 2))).toBeLessThanOrEqual(2);
      }
    }
  }
});

test('a schedule row opens its editor as an M dialog titled with the task', async ({ page }) => {
  await openSchedules(page);
  const row = schedulesPanel(page).locator('[data-slot="schedule-row"]').first();
  const title = (await row.locator('span.truncate').first().textContent()) ?? '';
  await row.click();
  const editor = page.getByRole('dialog', { name: title });
  await expect(editor).toBeVisible();
  await expect(editor.getByTestId('schedule-dialog-runs')).toContainText('下次运行');
  await expect(editor.getByRole('button', { name: '保存' })).toBeVisible();
  await expect(editor).toHaveCSS('width', '480px');
  await page.keyboard.press('Escape');
  await expect(editor).toHaveCount(0);
});

test('a row menu offers open, mark done, rename, archive and delete; delete asks first', async ({ page }) => {
  await page.goto(`${HOME}&pane=tasks`);
  const row = panel(page).locator('[data-slot="task-row-frame"]').filter({ hasText: 'Orb canary round 7' });
  await row.hover();
  await row.getByTestId('task-row-menu-button').click();
  const menu = page.getByRole('menu');
  await expect(menu.getByRole('menuitem')).toHaveText([/打开任务/, /标记完成/, /重命名/, /归档/, /删除/]);
  await menu.getByRole('menuitem', { name: /删除/ }).click();
  await expect(page.getByRole('alertdialog')).toBeVisible();
});

test('an up-next row menu offers Move to project and Mark done with the current project marked', async ({
  page,
}) => {
  await page.goto(`${HOME}&pane=tasks`);
  await openFold(page, 'next');
  const row = panel(page).locator('[data-slot="task-row-frame"]').filter({ hasText: 'Sidebar status groups' });
  await row.hover();
  await row.getByTestId('task-row-menu-button').click();
  const menu = page.getByRole('menu');
  await expect(menu.getByRole('menuitem')).toHaveText([
    /打开任务/,
    /移到项目/,
    /标记完成/,
    /重命名/,
    /归档/,
    /删除/,
  ]);
  await menu.getByRole('menuitem', { name: /移到项目/ }).click();
  const projects = page.getByTestId('task-move-projects');
  await expect(projects.getByRole('menuitemradio')).toHaveText(['cairn', 'Credential relay']);
  await expect(projects.getByRole('menuitemradio', { name: 'cairn' })).toHaveAttribute(
    'aria-checked',
    'true',
  );
  await expect(projects.getByRole('menuitemradio', { name: 'Credential relay' })).toHaveAttribute(
    'aria-checked',
    'false',
  );
});

test('a started task cannot be moved to another project', async ({ page }) => {
  await page.goto(`${HOME}&pane=tasks`);
  const row = panel(page).locator('[data-slot="task-row-frame"]').filter({ hasText: 'Orb canary round 7' });
  await row.hover();
  await row.getByTestId('task-row-menu-button').click();
  await expect(page.getByRole('menuitem', { name: '打开任务' })).toBeVisible();
  await expect(page.getByRole('menuitem', { name: /移到项目/ })).toHaveCount(0);
});

test('a scheduled row menu offers run, pause and delete; delete asks first', async ({ page }) => {
  await openSchedules(page);
  const rows = schedulesPanel(page).locator('[data-slot="schedule-row-frame"]');
  await expect(rows).toHaveCount(3);
  const menuSlot = rows.first().locator('[data-slot="schedule-row-menu"]');
  // The click that opened 定时 leaves the pointer over the first row; rest means no pointer on it.
  await page.mouse.move(0, 0);
  await expect(menuSlot).toHaveCSS('opacity', '0');
  await rows.first().hover();
  await expect(menuSlot).toHaveCSS('opacity', '1');
  await rows.first().getByTestId('schedule-row-menu-button').hover();
  await expect(page.locator('[data-slot="tooltip-content"]')).toHaveText('更多');
  await rows.first().getByTestId('schedule-row-menu-button').click();
  const menu = page.getByRole('menu');
  await expect(menu.getByRole('menuitem')).toHaveText([
    /打开任务/,
    /立即运行/,
    /暂停定时/,
    /编辑/,
    /删除/,
  ]);
  await expect(menu.locator('[data-slot="schedule-menu-facts"]')).toHaveCount(0);
  await menu.getByRole('menuitem', { name: /删除/ }).click();
  await expect(page.getByRole('alertdialog')).toBeVisible();
});

test('Edit in the scheduled row menu opens the schedule dialog', async ({ page }) => {
  await openSchedules(page);
  const row = schedulesPanel(page).locator('[data-slot="schedule-row-frame"]').first();
  await row.hover();
  await row.getByTestId('schedule-row-menu-button').click();
  await page.getByRole('menuitem', { name: /编辑/ }).click();
  await expect(page.locator('[data-slot="dialog-content"]')).toBeVisible();
});

test('the task row menu groups open, move, mark done and rename above a divider, then archive and delete', async ({
  page,
}) => {
  await page.goto(`${HOME}&pane=tasks`);
  await openFold(page, 'next');
  const row = panel(page).locator('[data-slot="task-row-frame"]').filter({ hasText: 'Sidebar status groups' });
  await row.hover();
  await row.getByTestId('task-row-menu-button').hover();
  await expect(page.locator('[data-slot="tooltip-content"]')).toHaveText('更多');
  await row.getByTestId('task-row-menu-button').click();
  await expect(page.getByRole('menuitem', { name: '打开任务' })).toBeVisible();
  const order = await page
    .getByRole('menu')
    .locator('[role="menuitem"], [role="separator"]')
    .evaluateAll((nodes) =>
      nodes.map((node) => (node.getAttribute('role') === 'separator' ? '|' : node.getAttribute('data-action'))),
    );
  expect(order).toEqual(['open', 'move', 'done', 'rename', '|', 'archive', 'delete']);
});

test('a schedule whose task is running cannot be run again from the menu', async ({ page }) => {
  await openSchedules(page);
  const row = schedulesPanel(page).locator('[data-slot="schedule-row-frame"]').filter({ hasText: 'Orb canary round 7' });
  await row.hover();
  await row.getByTestId('schedule-row-menu-button').click();
  await expect(page.getByRole('menuitem', { name: /立即运行/ })).toHaveAttribute('data-disabled', '');
});

test('rename opens a dialog prefilled with the title', async ({ page }) => {
  await page.goto(`${HOME}&pane=tasks`);
  const row = panel(page).locator('[data-slot="task-row-frame"]').filter({ hasText: 'Orb canary round 7' });
  await row.hover();
  await row.getByTestId('task-row-menu-button').click();
  await page.getByRole('menuitem', { name: /重命名/ }).click();
  await expect(page.getByTestId('task-rename-input')).toHaveValue('Orb canary round 7');
});

test('every open task has a checkbox, failed and done rows do not, and it does not open the row', async ({
  page,
}) => {
  await page.goto(`${HOME}&pane=tasks`);
  const checks = panel(page).getByRole('checkbox');
  await expect(checks).toHaveCount(5);
  const rowOf = (title: string) =>
    panel(page).locator('[data-slot="task-row-frame"]').filter({ hasText: title });
  await expect(rowOf('Fold finished turns').getByRole('checkbox')).toHaveAccessibleName(
    /^选择：Fold finished turns/,
  );
  await expect(rowOf('Connect a Claude subscription token').getByRole('checkbox')).toHaveCount(1);
  await expect(rowOf('Orb canary round 7').getByRole('checkbox')).toHaveCount(1);
  await expect(rowOf('Rerun the relay probe').getByRole('checkbox')).toHaveCount(0);
  await openFold(page, 'next');
  await expect(panel(page).locator('[data-section="up_next"]').getByRole('checkbox')).toHaveCount(1);
  await openFold(page, 'done');
  const done = panel(page).locator('[data-section="resolved"]');
  await expect(done.locator('[data-slot="task-row"]')).not.toHaveCount(0);
  await expect(done.getByRole('checkbox')).toHaveCount(0);
  await rowOf('Fold finished turns').getByRole('checkbox').click();
  await expect(page).not.toHaveURL(/[?&]thread=/);
});

test('ticking rows selects them into one bar; Escape, the close button and leaving Details clear it', async ({
  page,
}) => {
  await page.goto(`${HOME}&pane=tasks`);
  const bar = panel(page).locator('[data-slot="tasks-selection-bar"]');
  const tick = (title: string) =>
    panel(page)
      .locator('[data-slot="task-row-frame"]')
      .filter({ hasText: title })
      .getByRole('checkbox')
      .click();
  await expect(bar).toHaveCount(0);
  await tick('Fold finished turns');
  await tick('Orb canary round 7');
  await expect(bar).toContainText('已选 2 个');
  await expect(panel(page).getByRole('checkbox', { checked: true })).toHaveCount(2);
  await tick('Orb canary round 7');
  await expect(bar).toContainText('已选 1 个');
  await page.keyboard.press('Escape');
  await expect(bar).toHaveCount(0);
  await tick('Fold finished turns');
  await bar.getByRole('button', { name: '取消选择' }).click();
  await expect(bar).toHaveCount(0);
  await tick('Fold finished turns');
  await expect(bar).toHaveCount(1);
  await page.getByTestId('drawer-tab-computer').click();
  await page.getByTestId('drawer-tab-tasks').click();
  await expect(bar).toHaveCount(0);
  await expect(panel(page).getByRole('checkbox', { checked: true })).toHaveCount(0);
});

test('completing a selection that holds a running task asks before stopping it', async ({ page }) => {
  await page.goto(`${HOME}&pane=tasks`);
  await panel(page)
    .locator('[data-slot="task-row-frame"]')
    .filter({ hasText: 'Orb canary round 7' })
    .getByRole('checkbox')
    .click();
  await panel(page).getByTestId('tasks-selection-resolve').click();
  const confirm = page.getByRole('alertdialog', { name: '停止并标记完成' });
  await expect(confirm).toBeVisible();
  await expect(confirm).toContainText('正在运行的工作会被停止');
  await confirm.getByRole('button', { name: '取消' }).click();
  await expect(confirm).toHaveCount(0);
});

test('marking a task ready for review done opens no accept dialog', async ({ page }) => {
  await page.goto(`${HOME}&pane=tasks`);
  const frame = panel(page)
    .locator('[data-slot="task-row-frame"]')
    .filter({ hasText: 'Fold finished turns' });
  await frame.hover();
  await frame.getByTestId('task-row-menu-button').click();
  await page.getByRole('menuitem', { name: /标记完成/ }).click();
  await expect(page.getByRole('dialog')).toHaveCount(0);
  await expect(page.getByRole('alertdialog')).toHaveCount(0);
});

test('the menu offers Mark done on open tasks only and follows the checkbox', async ({ page }) => {
  await page.goto(`${HOME}&pane=tasks`);
  const frame = (title: string) =>
    panel(page).locator('[data-slot="task-row-frame"]').filter({ hasText: title });
  const openMenu = async (title: string) => {
    await frame(title).hover();
    await frame(title).getByTestId('task-row-menu-button').click();
  };
  await openMenu('Rerun the relay probe');
  const firstMenu = page.getByRole('menu', { name: 'Rerun the relay probe 的菜单' });
  await expect(firstMenu.getByRole('menuitem', { name: '打开任务' })).toBeVisible();
  await expect(firstMenu.getByRole('menuitem', { name: /标记完成/ })).toHaveCount(0);
  await page.keyboard.press('Escape');
  await expect(firstMenu).toHaveCount(0);
  await openMenu('Serif greeting fix');
  await page.getByRole('menuitem', { name: /标记完成/ }).click();
  await expect(page.getByRole('alertdialog', { name: '停止并标记完成' })).toBeVisible();
});

test('an empty active Details omits the placeholder line, and an empty schedule list offers New schedule', async ({
  page,
}) => {
  for (const scenario of ['home-c-empty', 'home-c-quiet']) {
    await page.goto(`/app?scenario=${scenario}&pane=tasks`);
    await expect(panel(page).getByTestId('tasks-section')).toHaveCount(0);
    await expect(panel(page)).not.toContainText('现在没有进行中的任务');
    await expect(panel(page).getByRole('button', { name: '添加任务' })).toHaveCount(0);
    await openFold(page, 'next');
    await expect(panel(page).getByTestId('details-fold-next')).toContainText('接下来没有安排');
  }
  await openSchedules(page, '/app?scenario=home-c-quiet');
  const empty = schedulesPanel(page).getByTestId('tasks-empty');
  await expect(empty).toContainText('暂无定时任务');
  await expect(empty).not.toContainText('也可以告诉 Coordinator');
  await empty.getByRole('button', { name: '新建定时' }).click();
  await expect(page.getByRole('dialog', { name: '新建定时' })).toBeVisible();
});

const queued = taskEntry({
  id: 'todo-next',
  seqNum: 12,
  title: 'Draft the release notes',
  phase: 'todo',
  latestBuildId: null,
  oarSessionId: null,
  section: 'up_next',
});

async function mockSlowTasks(page: Page, tasks: unknown[]) {
  await mockLive(page, { threads: [THREAD], messages: [], tasks }, (path, _route, json) =>
    path === '/api/tasks'
      ? new Promise<void>((resolve) => setTimeout(resolve, 800)).then(() => json({ entries: tasks }))
      : undefined,
  );
}

test('with nothing in progress Details lists no active section once tasks load, and the queued task waits in the Up next fold', async ({
  page,
}) => {
  await mockSlowTasks(page, [queued]);
  await page.goto('/app?pane=tasks');
  await expect(panel(page).getByTestId('details-fold-next-toggle')).toHaveText('接下来1');
  await expect(panel(page).getByTestId('tasks-section')).toHaveCount(0);
  await expect(panel(page)).not.toContainText('现在没有进行中的任务');
  await openFold(page, 'next');
  await expect(panel(page).locator('[data-section="up_next"]')).toContainText('Draft the release notes');
});

test('with a task in progress Details lists it first and keeps the queued one folded', async ({ page }) => {
  await mockSlowTasks(page, [taskEntry({ section: 'working', title: TASK.title }), queued]);
  await page.goto('/app?pane=tasks');
  await expect(panel(page).getByTestId('tasks-section').first()).toHaveAttribute('data-section', 'working');
  await expect(panel(page).locator('[data-section="working"]')).toContainText(TASK.title);
  await expect(panel(page).getByTestId('details-fold-next-toggle')).toHaveAttribute('aria-expanded', 'false');
  await expect(panel(page)).not.toContainText('Draft the release notes');
});

test('the Made row under 详情 opens finished work, and back returns to 详情', async ({ page }) => {
  await page.goto(`${HOME}&pane=tasks`);
  await page.getByTestId('details-row-made').click();
  await expect(madePanel(page)).toBeVisible();
  await expect(page).toHaveURL(/[?&]pane=made/);
  await expect(madePanel(page)).toContainText('Unread dot on threads');
  await expect(madePanel(page)).not.toContainText('Orb canary round 7');
  await page.getByTestId('details-back').click();
  await expect(madePanel(page)).toHaveCount(0);
  await expect(page.getByTestId('details-row-made')).toBeVisible();
});

test('Made shows an empty state when nothing has finished', async ({ page }) => {
  await page.goto('/app?scenario=home-c-empty&pane=made');
  await expect(madePanel(page).getByTestId('made-empty')).toBeVisible();
});

const MADE = '/app?scenario=home-c-made&pane=made';

test('Made groups the last seven days by kind and everything older under Earlier, as rows in one card per group', async ({
  page,
}) => {
  await page.goto('/app?scenario=make-ref&pane=made');
  const groups = madePanel(page).getByTestId('made-group');
  await expect(groups).toHaveCount(4);
  await expect(groups.locator('h3')).toHaveText(['文档6', '设计3', '其他1', '更早1']);
  await expect(groups.nth(3).getByTestId('made-row')).toContainText('0.8 版本发布落地页');
  const docs = groups.nth(0).getByTestId('made-row');
  await expect(docs).toHaveCount(6);
  const first = docs.first();
  await expect(first).toContainText('发布会演讲稿');
  await expect(first.getByTestId('made-row-meta')).toHaveText('18 小时前 · cairn');
  await expect(first).toContainText('仅自己可见');
  await expect(first.locator('img')).toHaveCount(1);
  const other = groups.nth(2).getByTestId('made-row').first();
  await expect(other.locator('img')).toHaveCount(0);
  await expect(other.getByTestId('made-row-icon')).toHaveAttribute('data-kind', 'other');
  await expect(groups.nth(1).getByTestId('made-row').last().getByTestId('made-row-icon')).toHaveAttribute(
    'data-kind',
    'design',
  );
  const boxes = await docs.evaluateAll((rows) =>
    rows.map((row) => {
      const box = row.getBoundingClientRect();
      return { left: box.left, top: box.top, bottom: box.bottom, card: row.parentElement === rows[0]?.parentElement };
    }),
  );
  for (let i = 1; i < boxes.length; i++) {
    expect(boxes[i]?.card, 'V20: one card holds the group').toBe(true);
    expect(Math.abs((boxes[i]?.left ?? 0) - (boxes[0]?.left ?? 0))).toBeLessThan(1);
    expect(boxes[i]?.top ?? 0).toBeGreaterThanOrEqual((boxes[i - 1]?.bottom ?? 0) - 0.5);
  }
  await expect(madePanel(page)).not.toContainText('Unread dot on threads');
});

test('a Made row shows its time and source in full and opens its task by click or keyboard', async ({
  page,
}) => {
  await page.goto('/app?scenario=home-c-made-many&pane=made');
  const rows = madePanel(page).getByTestId('made-row');
  await expect(rows.first()).toBeVisible();
  const clipped = await madePanel(page)
    .getByTestId('made-row-meta')
    .evaluateAll((metas) =>
      metas.filter((meta) => meta.scrollWidth > meta.clientWidth + 1).map((meta) => meta.textContent),
    );
  expect(clipped).toEqual([]);
  await expect(rows.first().getByTestId('made-row-meta')).toContainText('Credential relay');
  await rows.filter({ hasText: 'Repository overview' }).getByRole('button').focus();
  await page.keyboard.press('Enter');
  await expect(page).toHaveURL(/[?&]task=made-many-1/);
  await expect(page).toHaveURL(/[?&]pane=tasks/);
});

test('Made search also matches the kind and keeps the matching group', async ({ page }) => {
  await page.goto('/app?scenario=make-ref&pane=made');
  await madePanel(page).getByRole('button', { name: '搜索成果' }).click();
  await madePanel(page).getByTestId('made-search').fill('设计');
  await expect(madePanel(page).getByTestId('made-group').locator('h3')).toHaveText(['设计3']);
  await madePanel(page).getByTestId('made-search').fill('网页');
  await expect(madePanel(page).getByTestId('made-group').locator('h3')).toHaveText(['更早1']);
});

test('Made with many finished items scrolls the groups under fixed tabs', async ({ page }) => {
  await page.goto('/app?scenario=home-c-made-many&pane=made');
  const cards = madePanel(page).getByTestId('made-row');
  await expect(cards).toHaveCount(15);
  const last = madePanel(page).getByTestId('made-group').last();
  await expect(last).not.toBeInViewport();
  await last.scrollIntoViewIfNeeded();
  await expect(last).toBeInViewport();
  await expect(madePanel(page).getByRole('tab', { name: '全部' })).toBeInViewport({ ratio: 1 });
});

test('Made search filters by title and project, and Escape clears and closes it', async ({
  page,
}) => {
  await page.goto(MADE);
  const rows = madePanel(page).getByTestId('made-row');
  await expect(rows).toHaveCount(5);
  await expect(madePanel(page).getByTestId('made-search')).toHaveCount(0);
  await madePanel(page).getByRole('button', { name: '搜索成果' }).click();
  const input = madePanel(page).getByTestId('made-search');
  await expect(input).toBeFocused();
  await input.fill('CONTRIB');
  await expect(rows).toHaveCount(1);
  await expect(rows.first()).toContainText('Contributing guide');
  await input.fill('credential');
  await expect(rows).toHaveCount(2);
  await input.fill('zzz-nothing');
  await expect(madePanel(page).getByTestId('made-no-match')).toContainText('没有匹配的成果');
  await expect(madePanel(page).getByTestId('made-empty')).toHaveCount(0);
  await input.press('Escape');
  await expect(input).toHaveCount(0);
  await expect(rows).toHaveCount(5);
  await expect(madePanel(page)).toBeVisible();
});

test('Made archived tab lists archived finished work and keeps the retention note', async ({
  page,
}) => {
  await page.goto(MADE);
  const tabs = madePanel(page).getByTestId('made-tabs');
  await expect(tabs).toBeVisible();
  await madePanel(page).getByRole('tab', { name: '已归档' }).click();
  const rows = madePanel(page).getByTestId('made-row');
  await expect(rows).toHaveCount(1);
  await expect(rows.first()).toContainText('Retired onboarding checklist');
  await expect(madePanel(page).getByTestId('made-archived-note')).toHaveText(
    '已归档的成果会一直保留，直到你删除它或它所在的项目。',
  );
  await madePanel(page).getByRole('tab', { name: '全部' }).click();
  await expect(madePanel(page)).not.toContainText('Retired onboarding checklist');
});

test('Made archived tab says so when nothing is archived', async ({ page }) => {
  await page.goto(`${HOME}&pane=made`);
  await madePanel(page).getByRole('tab', { name: '已归档' }).click();
  const empty = madePanel(page).getByTestId('made-archived-empty');
  await expect(empty).toHaveText('暂无已归档的成果');
  await expect(madePanel(page).getByTestId('made-empty')).toHaveCount(0);
  const note = madePanel(page).getByTestId('made-archived-note');
  const noteBox = await note.boundingBox();
  const emptyBox = await empty.boundingBox();
  expect(noteBox?.y ?? 0).toBeLessThan(emptyBox?.y ?? 0);
});

test('the composer has no in-progress pill above it', async ({ page }) => {
  await page.goto(HOME);
  await expect(page.getByTestId('home-c').locator('.chief-composer')).toBeVisible();
  await expect(page.getByTestId('in-progress-pill')).toHaveCount(0);
});

test('Schedules live under the drawer 详情 tab, not in the sidebar', async ({ page }) => {
  await page.goto(`${HOME}&pane=tasks`);
  const aside = page.locator('.board-sidebar');
  await expect(aside.getByRole('link', { name: '定时' })).toHaveCount(0);
  await expect(aside.getByRole('button', { name: '定时' })).toHaveCount(0);
  const drawer = page.locator('aside.side-panel');
  await drawer.getByTestId('drawer-tab-tasks').click();
  await drawer.getByTestId('details-row-schedules').click();
  await expect(page).toHaveURL('/app?scenario=home-c&pane=tasks&tab=scheduled');
  await expect(drawer.getByTestId('schedule-new')).toBeVisible();
  await expect(drawer.locator('[data-slot="schedule-row"]')).toHaveCount(3);
  await expect(
    aside.locator('[data-slot="sidebar-nav-row"]', { hasText: 'Coordinator' }),
  ).toHaveAttribute('aria-current', 'page');
  await page.reload();
  await expect(page).toHaveURL('/app?scenario=home-c&pane=tasks&tab=scheduled');
  await expect(drawer.getByTestId('schedule-new')).toBeVisible();
  await expect(drawer.locator('[data-slot="schedule-row"]')).toHaveCount(3);
  await drawer.getByTestId('details-back').click();
  await expect(page).toHaveURL('/app?scenario=home-c&pane=tasks');
  await expect(drawer.getByTestId('details-row-schedules')).toBeVisible();
  await expect(drawer.locator('[data-slot="schedule-row"]')).toHaveCount(0);
  await page.reload();
  await expect(page).toHaveURL('/app?scenario=home-c&pane=tasks');
  await expect(drawer.getByTestId('details-row-schedules')).toBeVisible();
});

test('the schedules URL keeps scheduled state across reloads and clears it on back to 详情', async ({
  page,
}) => {
  await page.goto('/app/schedules?scenario=home-c');
  await expect(page).toHaveURL('/app?scenario=home-c&pane=tasks&tab=scheduled');
  const drawer = page.locator('aside.side-panel');
  await expect(drawer.getByTestId('drawer-tab-tasks')).toHaveAttribute('aria-selected', 'true');
  await expect(drawer.locator('[data-slot="schedule-row"]')).toHaveCount(3);
  await expect(drawer.getByTestId('schedule-new')).toBeVisible();
  await expect(
    page.locator('.board-sidebar [data-slot="sidebar-nav-row"]', { hasText: 'Coordinator' }),
  ).toHaveAttribute('aria-current', 'page');
  await page.reload();
  await expect(page).toHaveURL('/app?scenario=home-c&pane=tasks&tab=scheduled');
  await expect(drawer.getByTestId('schedule-new')).toBeVisible();
  await expect(drawer.locator('[data-slot="schedule-row"]')).toHaveCount(3);
  await drawer.getByTestId('details-back').click();
  await expect(page).toHaveURL('/app?scenario=home-c&pane=tasks');
  await expect(drawer.getByTestId('details-row-schedules')).toBeVisible();
});

test('legacy pane=tasks&tab=scheduled URL normalizes to pane=tasks&tab=scheduled and survives reload', async ({
  page,
}) => {
  await page.goto('/app?scenario=home-c&pane=tasks&tab=scheduled');
  await expect(page).toHaveURL('/app?scenario=home-c&pane=tasks&tab=scheduled');
  const drawer = page.locator('aside.side-panel');
  await expect(drawer.getByTestId('drawer-tab-tasks')).toHaveAttribute('aria-selected', 'true');
  await expect(drawer.getByTestId('schedule-new')).toBeVisible();
  await page.reload();
  await expect(page).toHaveURL('/app?scenario=home-c&pane=tasks&tab=scheduled');
  await expect(drawer.getByTestId('schedule-new')).toBeVisible();
});

test('bare tab=scheduled URL syncs pane=tasks&tab=scheduled and survives drawer collapse and reopen', async ({
  page,
}) => {
  await page.goto('/app?scenario=home-c&tab=scheduled');
  await expect(page).toHaveURL('/app?scenario=home-c&pane=tasks&tab=scheduled');
  const drawer = page.locator('aside.side-panel');
  await expect(drawer.getByTestId('drawer-tab-tasks')).toHaveAttribute('aria-selected', 'true');
  await expect(drawer.getByTestId('schedule-new')).toBeVisible();

  await page.getByTestId('drawer-toggle').click();
  await expect(page).toHaveURL('/app?scenario=home-c');
  await expect(drawer).toHaveCount(0);

  await page.getByTestId('drawer-toggle').click();
  await expect(page).toHaveURL('/app?scenario=home-c&pane=tasks&tab=scheduled');
  await expect(drawer.getByTestId('schedule-new')).toBeVisible();
});

test('at phone width the panel overlays without horizontal overflow', async ({ page }) => {
  await page.setViewportSize({ width: 390, height: 844 });
  await page.goto(`${HOME}&pane=tasks`);
  await expect(panel(page)).toBeVisible();
  expect(await page.evaluate(() => document.documentElement.scrollWidth - window.innerWidth)).toBe(
    0,
  );
});

test('one mark holds the left edge: the checkbox when the row has one, its edge in the accent when it waits on the owner, else the status mark', async ({
  page,
}) => {
  await page.goto(`${HOME}&pane=tasks`);
  const frame = (title: string) =>
    panel(page).locator('[data-slot="task-row-frame"]').filter({ hasText: title });
  const review = frame('Fold finished turns');
  await expect(review.getByRole('checkbox')).toHaveCount(1);
  await expect(review.locator('[data-slot="task-mark"]')).toHaveCount(0);
  const accent = await page.evaluate(() => {
    const probe = document.createElement('span');
    probe.style.color = 'var(--card-button)';
    document.body.append(probe);
    const color = getComputedStyle(probe).color;
    probe.remove();
    return color;
  });
  await expect(review.getByRole('checkbox')).toHaveCSS('border-top-color', accent);
  const running = frame('Push for finished threads');
  await expect(running.getByRole('checkbox')).not.toHaveCSS('border-top-color', accent);
  await expect(running.locator('[data-slot="task-mark"]')).toHaveCount(0);
  await expect(running).toContainText('运行中');
  const failed = frame('Rerun the relay probe');
  await expect(failed.getByRole('checkbox')).toHaveCount(0);
  await expect(failed.locator('[data-slot="task-status-icon"][data-status-icon="failed"]')).toHaveCount(1);
  const title = review.locator('[data-slot="task-row-title"]');
  expect(await title.evaluate((el) => el.getBoundingClientRect().height)).toBe(20);
  await expect(review.locator('[data-slot="task-row-what"]')).toHaveText('在问你一个问题');
});

test('a research report waiting on the owner is already in Made, marked as waiting', async ({
  page,
}) => {
  const research = {
    ...TASK,
    id: 'todo-research',
    seqNum: 10,
    title: 'Research export formats',
    phase: 'needs_input',
    output: 'info',
  };
  const coding = { ...TASK, id: 'todo-code', seqNum: 11, title: 'Wire the export', phase: 'needs_input' };
  await mockLive(page, { threads: [THREAD], messages: [], todos: [research, coding] });
  await page.goto('/app?pane=made');
  const cards = madePanel(page).getByTestId('made-row');
  await expect(cards).toHaveCount(1);
  await expect(cards.first()).toContainText('Research export formats');
  await expect(cards.first().getByTestId('made-row-meta')).toHaveText(/^待你决定 · /);
});

test('Made lists finished documents with the opening line of each report and leaves code changes out', async ({
  page,
}) => {
  const research = {
    ...TASK,
    id: 'todo-research',
    seqNum: 10,
    title: 'Research export formats',
    phase: 'done',
    output: 'info',
    latestBuildId: 'build-research',
    oarSessionId: 'build-research',
  };
  const merged = { ...TASK, id: 'todo-merged', seqNum: 11, title: 'Wire the export', phase: 'done', output: 'code' };
  const report = {
    id: 'info-report-build-research',
    role: 'system',
    createdAt: 30,
    content: JSON.stringify({
      kind: 'info-report',
      attachmentId: 'att-r',
      attachmentToken: '![report.md](attachment:t1/att-r.md)',
      content:
        '## Export formats\n\nParquet halves the file size of CSV, see [the benchmark](https://example.com/bench).\n\n- Parquet keeps types',
    }),
  };
  const page0 = { chips: null, historyEpoch: 0, activeRun: null, nextCursor: null };
  await mockLive(page, { threads: [THREAD], messages: [], todos: [research, merged] }, (path, _route, json) =>
    path === '/api/conversations/build-research/messages' ? json({ messages: [report], ...page0 }) : undefined,
  );
  await page.goto('/app?pane=made');
  await expect(madePanel(page).getByTestId('made-group').locator('h3')).toHaveText(['文档1']);
  await expect(madePanel(page)).not.toContainText('Wire the export');
  await expect(madePanel(page).getByTestId('made-row')).toContainText('Research export formats');
  await page.goto('/app?pane=tasks');
  await expect(page.getByTestId('details-row-made').getByText(/^\d+$/)).toHaveText('1');
});

test('the scheduled tab opens from the URL, creates and edits schedules in the dialog, and folds ended ones', async ({
  page,
}) => {
  const free = taskEntry({ id: 'todo-2', title: 'Weekly dependency sweep', phase: 'todo', seqNum: 12, section: 'up_next' });
  const embed = (title: string) => ({ seqNum: 9, title, phase: 'done', projectName: 'cairn', ownerId: 'u1' });
  const base = {
    teamId: 't1', projectId: 'proj-1', prompt: '', tz: 'Asia/Shanghai', cron: null, createdBy: 'u1',
    lastRunAt: null, lastRunStatus: null, lastRunError: null, pausedReason: null,
  };
  const rows = [
    { ...base, id: 's-daily', todoId: 'todo-1', kind: 'daily', at: Date.now(), enabled: true, nextRunAt: Date.now() + 3_600_000, todo: embed('Nightly release checks') },
    { ...base, id: 's-ended', todoId: 'todo-3', kind: 'once', at: Date.now(), enabled: false, nextRunAt: null, pausedReason: 'Task archived', todo: embed('Stop retry storms') },
  ];
  const posted: Record<string, unknown>[] = [];
  await mockLive(page, { threads: [THREAD], messages: [], tasks: [free] }, (path, route, json) => {
    if (!path.startsWith('/api/schedules')) return undefined;
    if (route.request().method() === 'GET') return json(rows);
    const body = route.request().postDataJSON() as Record<string, unknown>;
    posted.push(body);
    return json({ ...rows[0], ...body, id: `s-${body.todoId}` });
  });
  await page.goto('/app?pane=tasks&tab=scheduled');
  await expect(page.getByTestId('drawer-tab-tasks')).toHaveAttribute('aria-selected', 'true');
  await expect(schedulesPanel(page).locator('[data-slot="schedule-row"]')).toHaveCount(1);
  const ended = schedulesPanel(page).getByTestId('schedules-ended');
  const toggle = ended.getByRole('button', { name: /已结束/ });
  await expect(toggle).toHaveAttribute('aria-expanded', 'false');
  await expect(toggle).toContainText('1');
  await expect(schedulesPanel(page).getByText('Stop retry storms')).toHaveCount(0);
  await toggle.click();
  await expect(ended.getByText('任务已归档，定时随之停用')).toBeVisible();
  await expect(schedulesPanel(page).getByText('Task archived')).toHaveCount(0);

  await schedulesPanel(page).getByTestId('schedule-new').click();
  const editor = page.locator('[data-slot="dialog-content"]');
  await expect(editor.getByRole('heading', { name: '新建定时' })).toBeVisible();
  await expect(editor.getByRole('combobox', { name: '任务' })).toContainText('Weekly dependency sweep');
  await editor.getByRole('button', { name: '保存' }).click();
  await expect(editor).toHaveCount(0);
  expect(posted[0]).toMatchObject({ todoId: 'todo-2', projectId: 'proj-1', kind: 'daily', enabled: true });

  await schedulesPanel(page).locator('[data-slot="schedule-row"]').first().click();
  await expect(editor).toContainText('Nightly release checks');
  await editor.getByRole('button', { name: '保存' }).click();
  await expect(editor).toHaveCount(0);
  expect(posted[1]).toMatchObject({ todoId: 'todo-1', kind: 'daily', tz: 'Asia/Shanghai', enabled: true });
});

test('the schedule editor keeps Save off while a custom cron has the wrong number of fields', async ({ page }) => {
  await openSchedules(page);
  await schedulesPanel(page).locator('[data-slot="schedule-row"]').first().click();
  const editor = page.locator('[data-slot="dialog-content"]');
  const save = editor.getByRole('button', { name: '保存' });
  await expect(save).toBeEnabled();
  await editor.getByRole('combobox', { name: '频率' }).click();
  await page.getByRole('option', { name: '自定义 Cron', exact: true }).click();
  const cron = editor.getByRole('textbox', { name: 'Cron 表达式' });
  await cron.fill('0 9 * *');
  await expect(editor.getByText('Cron 需要 5 段：分 时 日 月 周。')).toBeVisible();
  await expect(save).toBeDisabled();
  await cron.fill('0 9 * * 1');
  await expect(save).toBeEnabled();
});

test('a schedule deleted while its editor is open says so and cannot be saved', async ({ page }) => {
  const embed = { seqNum: 9, title: 'Nightly release checks', phase: 'done', projectName: 'cairn', ownerId: 'u1' };
  const nightly = {
    id: 's-daily', teamId: 't1', projectId: 'proj-1', todoId: 'todo-1', kind: 'daily', at: Date.now(),
    cron: null, prompt: '', tz: 'Asia/Shanghai', enabled: true, nextRunAt: Date.now() + 3_600_000,
    lastRunAt: null, lastRunStatus: null, lastRunError: null, pausedReason: null, createdBy: 'u1', todo: embed,
  };
  let rows: unknown[] = [nightly];
  const posted: unknown[] = [];
  await mockLive(page, { threads: [THREAD], messages: [] }, (path, route, json) => {
    if (!path.startsWith('/api/schedules')) return undefined;
    if (route.request().method() === 'GET') return json(rows);
    posted.push(route.request().postDataJSON());
    return json(nightly);
  });
  await page.goto('/app?pane=tasks&tab=scheduled');
  await schedulesPanel(page).locator('[data-slot="schedule-row"]').first().click();
  const editor = page.getByRole('dialog', { name: 'Nightly release checks' });
  await expect(editor).toBeVisible();
  await expect(editor.getByRole('button', { name: '保存' })).toBeEnabled();
  rows = [];
  await page.waitForFunction(() => window.__es.some((entry) => entry.url.includes('/api/teams/t1/stream')));
  await page.evaluate((frame) => {
    const stream = window.__es.find((entry) => entry.url.includes('/api/teams/t1/stream'));
    if (stream === undefined) throw new Error('team stream did not connect');
    stream.emit(frame);
  }, todoDocEventSchema.parse({ type: 'todo', v: 2, doc: taskEntry({ ...embed, v: 2 }) }));
  await expect(editor.getByTestId('dialog-foot').getByRole('status')).toHaveText('这条定时已被删除');
  await expect(editor.getByRole('button', { name: '保存' })).toHaveCount(0);
  expect(posted).toHaveLength(0);
  await editor.getByTestId('dialog-foot').getByRole('button', { name: '关闭' }).click();
  await expect(editor).toHaveCount(0);
  await expect(schedulesPanel(page).locator('[data-slot="schedule-row"]')).toHaveCount(0);
});

test('A4: the loading skeleton has the shape of the list, so nothing moves when the tasks arrive', async ({ page }) => {
  const tasks = ['A', 'B', 'C'].map((title, n) =>
    taskEntry({ id: `todo-${n}`, title, seqNum: n + 1, section: 'working' }),
  );
  let release = () => {};
  const held = new Promise<void>((resolve) => { release = resolve; });
  await mockLive(page, { threads: [THREAD], messages: [], tasks }, (path, _route, json) =>
    path === '/api/tasks' ? held.then(() => json({ entries: tasks })) : undefined,
  );
  await page.goto('/app?pane=tasks');
  const skeleton = panel(page).getByTestId('tasks-skeleton');
  await expect(skeleton).toBeVisible();
  const before = await tops(skeleton.locator(':scope > div'));
  release();
  await expect(panel(page).getByTestId('tasks-section')).toHaveCount(1);
  const after = await tops(panel(page).locator('[data-testid="tasks-section"] > h3, [data-slot="task-row-frame"]'));
  expect(after).toEqual(before);
});

test('the Made skeleton rows sit where the rows land', async ({ page }) => {
  const research = { ...TASK, id: 'todo-research', seqNum: 10, title: 'Research export formats', phase: 'needs_input', output: 'info' };
  let release = () => {};
  const held = new Promise<void>((resolve) => { release = resolve; });
  await mockLive(page, { threads: [THREAD], messages: [], todos: [research] }, (path, _route, json) =>
    path === '/api/todos' ? held.then(() => json([research])) : undefined,
  );
  await page.goto('/app?pane=made');
  const ghost = madePanel(page).locator('[data-slot="made-skeleton-row"]').first();
  await expect(ghost).toBeVisible();
  const [before] = await tops(ghost);
  release();
  await expect(madePanel(page).getByTestId('made-row')).toHaveCount(1);
  expect(await tops(madePanel(page).getByTestId('made-row'))).toEqual([before]);
});

for (const outcome of ['lands', 'fails'] as const) {
  test(`C24: Mark done moves the row before the server answers, and ${outcome === 'lands' ? 'keeps it there' : 'puts it back with an error when the request fails'}`, async ({
    page,
  }) => {
    const review = taskEntry({ id: 'todo-1', title: 'Fold finished turns', phase: 'confirm', section: 'needs_input' });
    const other = taskEntry({ id: 'todo-2', title: 'Sweep dependencies', seqNum: 12, section: 'working' });
    const state = { threads: [THREAD], messages: [], tasks: [review, other], todos: [review, other] };
    let release = () => {};
    const held = new Promise<void>((resolve) => { release = resolve; });
    await mockLive(page, state, (path, route, json) => {
      if (path === '/api/todos/todo-1' && route.request().method() === 'GET') return json(state.tasks[0]);
      if (path !== '/api/todos/todo-1/stop-and-done' || route.request().method() !== 'POST') return undefined;
      return held.then(() => {
        if (outcome === 'fails') return json({ error: 'boom' }, 500);
        const done = { ...review, phase: 'done', section: 'resolved', v: 2 };
        state.tasks = state.todos = [done, other];
        return json({ state: 'done', todo: done });
      });
    });
    await page.goto('/app?pane=tasks');
    const row = panel(page).locator('[data-slot="task-row-frame"]').filter({ hasText: 'Fold finished turns' });
    await row.hover();
    await row.getByTestId('task-row-menu-button').click();
    await page.getByRole('menuitem', { name: /标记完成/ }).click();
    await expect(panel(page).locator('[data-section="needs_input"]')).toHaveCount(0);
    release();
    if (outcome === 'lands') {
      await expect(page.getByText('任务已标记完成。')).toBeVisible();
      await expect(panel(page).locator('[data-section="needs_input"]')).toHaveCount(0);
    } else {
      await expect(page.getByText('标记完成没有成功，请重试。')).toBeVisible();
      await expect(panel(page).locator('[data-section="needs_input"]').getByText('Fold finished turns')).toBeVisible();
    }
  });
}

test('a question row opens its card even when the card sits far above the stream', async ({
  page,
}) => {
  const asked = {
    id: 'q-verify',
    role: 'assistant',
    content: JSON.stringify({
      kind: 'ask_user_question',
      requestId: 'q-verify',
      status: 'pending',
      questions: [
        {
          header: '生产验证受阻',
          question: '生产验证跑不过，先修哪一块？',
          options: [{ label: '先做 A' }, { label: '先做 B' }],
        },
      ],
      answers: null,
    }),
    createdAt: 30,
  };
  const filler = Array.from({ length: 80 }, (_, i) => ({
    id: `filler-${i}`,
    role: i % 2 === 0 ? 'user' : 'assistant',
    content: `铺垫 ${i}：先做能验证的部分。`,
    createdAt: 100 + i,
  }));
  await mockLive(page, { threads: [THREAD], messages: [asked, ...filler] });
  await page.goto('/app?pane=tasks');
  const frames = panel(page).locator('[data-section="needs_input"] [data-slot="task-row-frame"]');
  await expect(frames).toHaveCount(1);
  await expect(frames.first().locator('[data-slot="task-row-what"]')).toHaveText(
    '生产验证跑不过，先修哪一块？',
  );
  await expect(frames.first().locator('[data-slot="task-row-stamp"]')).toHaveText(/\d+[mhdwy]/);
  await frames.first().locator('[data-slot="task-row"]').click();
  await expect(page.getByTestId('chief-question')).toBeInViewport();
});

test('a worker question shows once, on its task row, and the row opens the question card', async ({
  page,
}) => {
  const question = '除以 0 时要抛错还是返回 Infinity？';
  const asked = {
    id: 'q-div',
    role: 'assistant',
    content: JSON.stringify({
      kind: 'ask_user_question',
      requestId: 'q-div',
      status: 'pending',
      askedFor: ['q-div', `oar-question-session:${TASK.latestBuildId}`],
      questions: [
        { header: 'div(0)', question, options: [{ label: '抛错' }, { label: '返回 Infinity' }] },
      ],
      answers: null,
    }),
    createdAt: 30,
  };
  const asking = taskEntry({
    title: 'tiny: 新增 div(a,b)',
    phase: 'needs_input',
    owner: 'owner',
    section: 'needs_input',
    question: { requestId: 'q-div', threadId: THREAD.id, projectId: null, text: question },
  });
  await mockLive(page, { threads: [THREAD], messages: [asked] }, (path, _route, json) =>
    path === '/api/tasks' ? json({ entries: [asking] }) : undefined,
  );
  await page.goto('/app?pane=tasks');
  const frames = panel(page).locator('[data-section="needs_input"] [data-slot="task-row-frame"]');
  await expect(frames).toHaveCount(1);
  await expect(frames.first()).toContainText('tiny: 新增 div(a,b)');
  await expect(frames.first().locator('[data-slot="task-row-what"]')).toHaveText(question);
  await expect(frames.first().locator('[data-slot="task-row"]')).toHaveAccessibleDescription(
    /在对话里回答/,
  );
  await frames.first().locator('[data-slot="task-row"]').click();
  await expect(page.getByTestId('chief-question')).toBeInViewport();
});

test('a question row that no longer resolves says so instead of doing nothing', async ({ page }) => {
  await mockLive(page, { threads: [THREAD], messages: [] }, (path, _route, json) =>
    path === '/api/tasks'
      ? json({
          entries: [
            {
              kind: 'question',
              requestId: 'q-gone',
              threadId: THREAD.id,
              projectId: null,
              title: '复现环境',
              section: 'needs_input',
              createdAt: Date.now() - 60_000,
              content: {
                kind: 'ask_user_question',
                requestId: 'q-gone',
                status: 'pending',
                questions: [{ header: '复现环境', question: '要用哪台机器复现？', options: [] }],
                answers: null,
              },
            },
          ],
        })
      : undefined,
  );
  await page.goto('/app?pane=tasks');
  await panel(page)
    .locator('[data-section="needs_input"] [data-slot="task-row"]')
    .first()
    .click();
  await expect(page.getByText('未能定位到这条消息')).toBeVisible();
  await expect(page).not.toHaveURL(/msg=/);
});

test('related DAG tasks cluster below their parent and clicking a relation link opens the related task thread', async ({
  page,
}) => {
  const now = Date.now();
  const parent = taskEntry({
    id: 'todo-schema',
    seqNum: 101,
    title: 'Migrate auth schema',
    phase: 'todo',
    phaseAt: now - 300_000,
    section: 'up_next',
  });
  const unrelated = taskEntry({
    id: 'todo-docs',
    seqNum: 102,
    title: 'Update API docs',
    phase: 'todo',
    phaseAt: now - 200_000,
    section: 'up_next',
  });
  const child = taskEntry({
    id: 'todo-middleware',
    seqNum: 103,
    title: 'Wire login middleware',
    phase: 'todo',
    phaseAt: now - 100_000,
    section: 'up_next',
    blockedBy: ['todo-schema'],
    sourceTodo: 'todo-schema',
  });
  const tasks = [parent, unrelated, child];
  await mockLive(page, { threads: [THREAD], messages: [], tasks, todos: tasks });
  await page.goto('/app?pane=tasks');
  await openFold(page, 'next');

  const titles = panel(page).locator('[data-section="up_next"] [data-slot="task-row-title"]');
  await expect(titles).toHaveText([
    'Update API docs',
    'Migrate auth schema',
    'Wire login middleware',
  ]);

  const frames = panel(page).locator('[data-section="up_next"] [data-slot="task-row-frame"]');
  await expect(frames.nth(1).locator('[data-slot="task-relation-link"]')).toHaveText(
    '阻塞「Wire login middleware」',
  );
  const childLink = frames.nth(2).locator('[data-slot="task-relation-link"]');
  await expect(childLink).toHaveText('等「Migrate auth schema」');
  await expect(panel(page)).not.toContainText('#101');
  await expect(panel(page)).not.toContainText('#103');

  const linkHeight = await childLink.evaluate((el) => el.getBoundingClientRect().height);
  expect(linkHeight).toBeGreaterThanOrEqual(24);

  await page.setViewportSize({ width: 390, height: 844 });
  const overflow = await page.evaluate(
    () => document.documentElement.scrollWidth <= window.innerWidth,
  );
  expect(overflow).toBe(true);
});


test('Details says the tasks did not load instead of claiming there are none', async ({
  page,
}) => {
  await mockLive(page, { threads: [THREAD], messages: [] }, (path, _route, json) =>
    path === '/api/tasks' ? json({ error: 'boom' }, 500) : undefined,
  );
  await page.goto('/app?pane=tasks');
  const drawer = page.locator('aside.side-panel');
  await expect(drawer.getByText('任务未能加载')).toBeVisible();
  await expect(drawer.getByText('现在没有进行中的任务')).toHaveCount(0);
});

// C14: an opened task is its conversation under the drawer's one head row (back, title, status, 详情 and close), in the
// Coordinator's own bubbles and composer, the composer docked at the sheet's bottom edge.
test('going back from a task opened in 已完成 finds the fold still open at the same scroll position', async ({ page }) => {
  const done = Array.from({ length: 40 }, (_, n) =>
    taskEntry({
      id: `todo-done-${n}`,
      seqNum: 100 + n,
      title: `已完成的任务 ${n}`,
      phase: 'done',
      phaseAt: Date.now() - (n + 1) * 60_000,
      latestBuildId: null,
      oarSessionId: null,
      section: 'resolved',
    }),
  );
  await mockLive(page, { threads: [THREAD], messages: [], tasks: done, todos: done });
  await page.goto('/app?pane=tasks');
  await openFold(page, 'done');
  const scroll = page.getByTestId('side-panel-scroll');
  const row = panel(page).locator('[data-slot="task-row"]').filter({ hasText: '已完成的任务 20' });
  await row.scrollIntoViewIfNeeded();
  await scroll.evaluate((node) => node.scrollBy(0, 40));
  const top = await scroll.evaluate((node) => node.scrollTop);
  expect(top).toBeGreaterThan(200);

  await row.getByText('已完成的任务 20').click();
  await expect(page.getByTestId('task-stream-title')).toHaveText('已完成的任务 20');
  await expect(panel(page)).toBeVisible();
  await expect(row).toHaveAttribute('aria-current', 'true');
  await page.getByTestId('task-stream-back').click();

  await expect(panel(page).getByTestId('details-fold-done-toggle')).toHaveAttribute('aria-expanded', 'true');
  await expect(row).toBeInViewport();
  expect(await scroll.evaluate((node) => node.scrollTop)).toBe(top);
  await expect(row).not.toHaveAttribute('aria-current', 'true');
  await expect(row).toBeFocused();
});

test('a task title with no spaces wraps inside the drawer instead of running off its edge', async ({ page }) => {
  const title = 'VeryLongUnbrokenIdentifier_ABCDEFGHIJKLMNOPQRSTUVWXYZ_0123456789_ABCDEFGHIJKLMNOPQRSTUVWXYZ';
  const task = taskEntry({ id: 'todo-unbroken', title, phase: 'todo', latestBuildId: null, oarSessionId: null, section: 'up_next' });
  await mockLive(page, { threads: [THREAD], messages: [], tasks: [task], todos: [task] });
  for (const width of [1440, 390]) {
    await page.setViewportSize({ width, height: 900 });
    await page.goto('/app?pane=tasks&task=todo-unbroken');
    const heading = page.getByTestId('task-stream-waiting').locator('h2');
    await expect(heading).toHaveText(title);
    const spill = await heading.evaluate((node) => {
      const frame = node.closest('aside')?.getBoundingClientRect();
      return {
        scroll: node.scrollWidth - node.clientWidth,
        right: node.getBoundingClientRect().right - (frame?.right ?? 0),
      };
    });
    expect(spill.scroll).toBe(0);
    expect(spill.right).toBeLessThanOrEqual(0);
  }
});

test('a task with a long history shows its newest reply without waiting for the whole history', async ({ page }) => {
  const sessionId = 'worker-long';
  const total = 3000;
  const at = Date.now() - total * 1000;
  const records = Array.from({ length: total }, (_, n) => {
    const globalSeq = n + 1;
    const base = { sessionId, runEpoch: 1, oarSeq: n, globalSeq, at: at + n * 1000 };
    if (globalSeq === 1) return { ...base, kind: 'user', payload: { text: '把整个仓库检查一遍' } };
    if (globalSeq === total) return { ...base, kind: 'assistant', payload: { text: '这是最新的回复', messageId: 'm-last' } };
    return globalSeq % 3 === 0
      ? { ...base, kind: 'assistant', payload: { text: `第 ${globalSeq} 条回复`, messageId: `m-${globalSeq}` } }
      : { ...base, kind: 'tool', payload: { name: 'bash', callId: `c-${globalSeq}`, stage: 'ended', result: 'ok' } };
  });
  const task = taskEntry({ id: 'todo-long', title: '检查整个仓库', phase: 'done', latestBuildId: sessionId, oarSessionId: sessionId, section: 'resolved' });
  await mockLive(page, { threads: [THREAD], messages: [], tasks: [task], todos: [task] }, (path, route, json) => {
    if (path !== `/api/oar/sessions/${sessionId}/records`) return undefined;
    const body = sessionRecordsBody(sessionId, records, route);
    const wireMs = body.records.length;
    return new Promise<void>((resolve) => setTimeout(resolve, wireMs)).then(() => json(body));
  });
  await page.goto('/app?pane=tasks');
  await openFold(page, 'done');
  await panel(page).getByText('检查整个仓库').click();
  await expect(page.getByTestId('task-stream-view').getByText('这是最新的回复')).toBeVisible({ timeout: 1500 });
});

test('on wide desktop an opened task docks in the middle beside stationary Details, keeps a single-row head, and toggles closed', async ({
  page,
}) => {
  const at = Date.now() - 60_000;
  const record = (globalSeq: number, kind: string, payload: unknown) => ({
    sessionId: TASK.latestBuildId,
    runEpoch: 1,
    oarSeq: globalSeq,
    globalSeq,
    at: at + globalSeq,
    kind,
    payload,
  });
  const records = [
    record(1, 'user', { event: 'user_message', input: '新建 hello.txt' }),
    record(2, 'thinking', { delta: { text: '先看目录' } }),
    record(3, 'tool', { name: 'write', input: { path: 'hello.txt' } }),
    record(4, 'assistant', {
      text: '已创建 hello.txt，内容是「OAR 测试 12-11 第五次」，末尾带一个换行符，并用 cat 和 pwd 验证过它所在的目录。',
      messageId: 'm-4',
    }),
  ];
  await mockLive(page, { threads: [THREAD], messages: [], tasks: [taskEntry({ section: 'working' })], todos: [TASK] }, (path, route, json) =>
    path === `/api/oar/sessions/${TASK.latestBuildId}/records`
      ? json(sessionRecordsBody(TASK.latestBuildId, records, route))
      : undefined,
  );
  await page.setViewportSize({ width: 1680, height: 800 });
  await page.goto('/app?pane=tasks');
  const detailsDrawer = panel(page);
  const row = detailsDrawer.locator('[data-slot="task-row"]').filter({ hasText: TASK.title });
  await row.click();

  const docked = page.getByTestId('docked-task-panel');
  await expect(docked).toBeVisible();
  await expect(docked).toHaveAttribute('data-docked', '');
  await expect(detailsDrawer).toBeVisible();
  await expect(detailsDrawer.getByRole('tab')).toHaveCount(3);
  await expect(row).toHaveAttribute('aria-current', 'true');

  const head = docked.getByTestId('side-panel-head');
  await expect(head).toHaveCount(1);
  await expect(head.getByTestId('task-stream-title')).toHaveText(TASK.title);
  await expect(head.getByTestId('task-stream-back')).toBeVisible();
  const headBox = await head.boundingBox();
  expect(headBox?.height ?? 99).toBeLessThanOrEqual(38);

  const boxes = await page.evaluate(() =>
    ['[data-testid="home-c"]', '[data-testid="docked-task-panel"]', 'aside[aria-label="任务"]'].map((selector) => {
      const box = document.querySelector(selector)!.getBoundingClientRect();
      return [Math.round(box.left), Math.round(box.right)];
    }),
  );
  expect(boxes[0]![1]).toBeLessThanOrEqual(boxes[1]![0]);
  expect(boxes[1]![1]).toBeLessThanOrEqual(boxes[2]![0]);

  await expect(docked.getByTestId('chief-bubble')).toContainText('新建 hello.txt');
  await expect(docked.getByTestId('chief-reply')).toContainText('已创建 hello.txt');
  const widths = await docked.evaluate((aside) => ({
    stream: aside.querySelector('[data-testid="chief-stream"]')?.getBoundingClientRect().width ?? 0,
    reply: aside.querySelector('[data-testid="chief-reply"]')?.getBoundingClientRect().width ?? 0,
  }));
  expect(widths.reply).toBeGreaterThan(widths.stream * 0.65);
  await expect(docked.getByTestId('oar-stream-steps-toggle')).toHaveAttribute('aria-expanded', 'false');
  await expect(docked.getByTestId('chief-composer-input')).toHaveCount(1);
  const gap = await docked.evaluate((aside) => {
    const block = aside.querySelector('[data-testid="chief-composer-block"]');
    return block === null ? null : aside.getBoundingClientRect().bottom - block.getBoundingClientRect().bottom;
  });
  expect(gap).not.toBeNull();
  expect(gap ?? Infinity).toBeLessThanOrEqual(24);

  const handle = detailsDrawer.getByTestId('side-panel-resize');
  const hBox = await handle.boundingBox();
  if (hBox === null) throw new Error('missing resize handle');
  await page.mouse.move(hBox.x + hBox.width / 2, hBox.y + hBox.height / 2);
  await page.mouse.down();
  await page.mouse.move(hBox.x - 100, hBox.y + hBox.height / 2, { steps: 6 });
  await page.mouse.up();
  const afterResize = await page.evaluate(() => {
    const mid = document.querySelector('[data-testid="docked-task-panel"]')!.getBoundingClientRect();
    const right = document.querySelector('aside[aria-label="任务"]')!.getBoundingClientRect();
    return { midRight: Math.round(mid.right), rightLeft: Math.round(right.left) };
  });
  expect(afterResize.midRight).toBeLessThanOrEqual(afterResize.rightLeft);

  await row.click();
  await expect(docked).toHaveCount(0);
  await expect(detailsDrawer).toBeVisible();
  await expect(detailsDrawer.getByRole('tab')).toHaveCount(3);

  await page.setViewportSize({ width: 1280, height: 800 });
  await row.click();
  await expect(docked).toHaveAttribute('data-docked', 'floating');
  await expect(detailsDrawer).toBeVisible();

  await page.setViewportSize({ width: 1024, height: 800 });
  await expect(docked).toHaveCount(0);
  const undocked = page.getByTestId('task-stream-view');
  await expect(undocked).toBeVisible();
  await undocked.getByTestId('chief-reply').hover();
  await expect(undocked.locator('[data-slot="message-meta"]')).toHaveCount(0);
  await expect(undocked.getByTestId('task-stream-back')).toBeVisible();
  await undocked.getByTestId('task-stream-back').click();
  await expect(detailsDrawer.getByRole('tab')).toHaveCount(3);
});

test('TaskRow reuses compact TaskHoverCard positioned left of drawer with rich metadata, warm switching, scroll dismiss, dark reduced-motion and 390px safety', async ({
  page,
}) => {
  const now = Date.now();
  const runTask = taskEntry({
    id: 'todo-rich-run',
    seqNum: 41,
    title: '统一悬停浮卡宽度与字段排版',
    phase: 'building',
    phaseAt: now - 2 * 60_000,
    section: 'working',
    execution: {
      runtime: 'antigravity',
      modelId: 'gemini-pro-orchestrator-neon',
      provider: 'antigravity',
      machineId: 'm-mac',
    },
  });
  const waitMergeTask = taskEntry({
    id: 'todo-rich-merge',
    seqNum: 42,
    title: '验证待合并任务浮卡状态提示',
    phase: 'waiting_merge',
    phaseAt: now - 4 * 60_000,
    section: 'needs_input',
    owner: 'owner',
    execution: {
      runtime: 'antigravity',
      modelId: 'gemini-4-neon',
      provider: 'antigravity',
      machineId: 'm-mac',
    },
  });
  const failTask = taskEntry({
    id: 'todo-rich-fail',
    seqNum: 43,
    title: '验证失败态离线执行机浮卡横幅',
    phase: 'failed',
    phaseAt: now - 15 * 60_000,
    section: 'failed',
    failureCode: 'model_unavailable',
    execution: {
      runtime: 'pi',
      modelId: 'deepseek-reasoner',
      provider: 'deepseek',
      machineId: 'm-dev',
    },
    waitingOn: { on: 'machine', retryAt: null, waitingFor: { machineId: 'm-dev', name: 'tw-dev' } },
  });
  const extraScrollRows = Array.from({ length: 12 }, (_, idx) =>
    taskEntry({
      id: `todo-scroll-${idx}`,
      seqNum: 50 + idx,
      title: `滚动列表验证项 ${idx + 1}`,
      phase: 'building',
      phaseAt: now - (idx + 6) * 60_000,
      section: 'working',
    }),
  );
  const questionMessage = {
    id: 'q-msg-1',
    role: 'assistant',
    createdAt: now - 6 * 60_000,
    content: JSON.stringify({
      kind: 'ask_user_question',
      requestId: 'q-req-1',
      status: 'pending',
      questions: [
        {
          header: '确认发布目标',
          question: '要将本次改动直接合入主分支吗？',
          options: [{ label: '合入主分支', recommended: true }],
        },
      ],
      answers: null,
    }),
  };

  const longMergeQuestion = {
    id: 'q-msg-merge',
    role: 'assistant',
    createdAt: now - 2 * 60_000,
    content: JSON.stringify({
      kind: 'ask_user_question',
      requestId: 'q-req-merge',
      status: 'pending',
      questions: [
        {
          header: '确认合并',
          question:
            '「统一悬停浮卡宽度与字段排版」已对齐最新主干并更新对比验收报告，是否直接合并到主干还是继续调整样式？',
          options: [{ label: '直接合并', recommended: true }],
        },
      ],
      answers: null,
    }),
  };

  await mockLive(
    page,
    {
      threads: [THREAD],
      messages: [longMergeQuestion, questionMessage],
      tasks: [waitMergeTask, failTask, runTask, ...extraScrollRows],
      machines: [
        {
          id: 'm-mac',
          name: 'Ian’s Mac mini',
          online: true,
          capabilities: { osPlatform: 'darwin', arch: 'arm64', computerName: 'Ian’s Mac mini' },
        },
        {
          id: 'm-dev',
          name: 'tw-dev',
          online: false,
          capabilities: { osPlatform: 'linux', osDistribution: 'ubuntu', arch: 'x64', computerName: 'tw-dev' },
        },
      ],
    },
    (path, _route, json) => {
      if (path === '/api/teams/t1/model-sources') {
        return json({
          sources: [
            {
              runtime: 'antigravity',
              provider: 'antigravity',
              providerLabel: 'Antigravity',
              installed: true,
              models: [
                { id: 'gemini-pro-orchestrator-neon', name: 'Orchestrator (Neon)' },
                { id: 'gemini-4-neon', name: 'Gemini 4 Neon' },
              ],
            },
            {
              runtime: 'deepseek',
              provider: 'deepseek',
              providerLabel: 'DeepSeek',
              installed: true,
              models: [{ id: 'deepseek-reasoner', name: 'DeepSeek Reasoner' }],
            },
          ],
        });
      }
      return undefined;
    },
  );

  await page.goto('/app?pane=tasks');
  const rowOf = (title: string) =>
    panel(page)
      .locator('[data-slot="task-row"]')
      .filter({ has: page.locator('[data-slot="task-row-title"]', { hasText: title }) });
  const frameOf = (title: string) =>
    panel(page)
      .locator('[data-slot="task-row-frame"]')
      .filter({ has: page.locator('[data-slot="task-row-title"]', { hasText: title }) });
  const card = page.getByTestId('task-row-hover-card');

  await rowOf(runTask.title).hover();
  await expect(card).toBeVisible();
  await expect(card).toHaveAttribute('data-task-hover-card', '');
  await expect(card.locator('[data-slot="task-ref-status"]')).toContainText('运行中');
  await expect(card.locator('[data-slot="task-ref-model"]')).toContainText('Orchestrator (Neon)');
  await expect(card.locator('[data-slot="task-ref-harness"]')).toContainText('环境');
  await expect(card.locator('[data-slot="task-ref-harness"]')).toContainText('Antigravity');
  await expect(card.locator('[data-slot="task-ref-machine"]')).toContainText('执行机');
  await expect(card.locator('[data-slot="task-ref-machine"]')).toContainText('Ian’s Mac mini');
  await expect(card.locator('[data-slot="task-ref-project"]')).toContainText('cairn');
  await expect(card.locator('[data-slot="separator"]')).toHaveCount(0);
  await expect(card).not.toContainText('打开任务');

  const [rowBox, cardBox] = await Promise.all([rowOf(runTask.title).boundingBox(), card.boundingBox()]);
  expect(rowBox && cardBox).toBeTruthy();
  if (rowBox && cardBox) {
    expect(cardBox.width).toBeLessThanOrEqual(270);
    expect(cardBox.x).toBeGreaterThanOrEqual(0);
    expect(cardBox.y).toBeGreaterThanOrEqual(0);
    expect(cardBox.x + cardBox.width).toBeLessThanOrEqual(rowBox.x + 1);
    expect(cardBox.y + cardBox.height).toBeLessThanOrEqual(732);
  }

  await rowOf(waitMergeTask.title).hover();
  await expect(card).toHaveCount(1);
  await expect(card.locator('[data-slot="task-ref-waits"]')).toContainText('代码改动已就绪，待合并');

  await rowOf(failTask.title).hover();
  await expect(card).toHaveCount(1);
  await expect(card.locator('[data-slot="task-ref-failure"]')).toContainText('所选模型不可用，请更换模型后重试');
  await expect(card.locator('[data-slot="task-ref-machine"]')).toContainText('tw-dev · 离线');

  await rowOf('确认发布目标').hover();
  await expect(card).toHaveCount(1);
  await expect(card.locator('[data-slot="task-ref-waits"]')).toContainText('要将本次改动直接合入主分支吗？');

  await rowOf('确认合并').hover();
  await expect(card).toHaveCount(1);
  await expect(card.locator('[data-slot="task-ref-model"]')).toContainText('Orchestrator (Neon)');
  await expect(card.locator('[data-slot="task-ref-harness"]')).toContainText('Antigravity');
  await expect(card.locator('[data-slot="task-ref-machine"]')).toContainText('Ian’s Mac mini');
  const calloutLayout = await card.evaluate((el) => {
    const outer = el.querySelector<HTMLElement>('[data-callout]');
    const inner = el.querySelector<HTMLElement>('[data-slot="task-ref-waits"]');
    if (!outer || !inner) return null;
    const outerRect = outer.getBoundingClientRect();
    const innerRect = inner.getBoundingClientRect();
    const outerStyle = getComputedStyle(outer);
    const innerStyle = getComputedStyle(inner);
    return {
      outerBottom: outerRect.bottom,
      innerBottom: innerRect.bottom,
      paddingBottom: parseFloat(outerStyle.paddingBottom),
      lineHeight: parseFloat(innerStyle.lineHeight),
      innerHeight: innerRect.height,
      outerLineClamp: outerStyle.webkitLineClamp,
    };
  });
  expect(calloutLayout).not.toBeNull();
  if (calloutLayout) {
    expect(calloutLayout.outerLineClamp).toBe('none');
    expect(calloutLayout.innerHeight).toBeLessThanOrEqual(calloutLayout.lineHeight * 2 + 2);
    expect(calloutLayout.outerBottom - calloutLayout.innerBottom).toBeGreaterThanOrEqual(
      calloutLayout.paddingBottom - 0.5,
    );
  }

  await page.getByTestId('side-panel-scroll').evaluate((el) => el.scrollBy(0, 120));
  await expect(card).toHaveCount(0);

  await page.getByTestId('side-panel-scroll').evaluate((el) => {
    el.scrollTop = 0;
  });
  await frameOf(runTask.title).hover();
  await frameOf(runTask.title).getByTestId('task-row-menu-button').hover();
  await expect(card).toHaveCount(0);
  await expect(page.locator('[data-slot="tooltip-content"]')).toHaveText('更多');

  await page.emulateMedia({ reducedMotion: 'reduce' });
  await page.evaluate(() => localStorage.setItem('cairn-theme', 'dark'));
  await page.reload();
  await rowOf(runTask.title).hover();
  await expect(card).toBeVisible();
  const animDur = await card.evaluate((el) => parseFloat(getComputedStyle(el).animationDuration) || 0);
  expect(animDur).toBeLessThanOrEqual(0.001);
});

test('rapidly sweeping and scrolling across task rows never leaves blank shells or semi-transparent closing ghosts', async ({
  page,
}) => {
  const now = Date.now();
  const tasks = Array.from({ length: 14 }, (_, idx) =>
    taskEntry({
      id: `todo-sweep-${idx}`,
      seqNum: 100 + idx,
      title: `快速掠过验证任务 ${idx + 1}`,
      phase: idx % 3 === 0 ? 'waiting_merge' : idx % 3 === 1 ? 'building' : 'failed',
      phaseAt: now - (idx + 1) * 60_000,
      section: idx % 3 === 1 ? 'working' : idx % 3 === 0 ? 'needs_input' : 'failed',
      ...(idx % 3 === 2 ? { failureCode: 'model_unavailable' } : {}),
    }),
  );
  await mockLive(page, { threads: [THREAD], messages: [], tasks });
  await page.goto('/app?pane=tasks');

  const rows = panel(page).locator('[data-slot="task-row"]');
  await expect(rows).toHaveCount(14);

  await page.evaluate(() => {
    interface HoverObserverWindow extends Window {
      __hoverAnomalies?: Array<Record<string, unknown>>;
      __stopHoverObserver?: () => void;
      __stopHoverCheck?: boolean;
    }
    const w: HoverObserverWindow = window;
    const anomalies: Array<Record<string, unknown>> = [];
    const inspect = () => {
      const cards = [...document.querySelectorAll<HTMLElement>('[data-task-hover-card]')];
      const visible = cards.filter((c) => getComputedStyle(c).visibility !== 'hidden');
      if (visible.length > 1) {
        anomalies.push({ type: 'multiple-visible', count: visible.length });
      }
      for (const c of cards) {
        const cs = getComputedStyle(c);
        if (c.children.length === 0) {
          anomalies.push({
            type: 'empty-shell',
            closed: c.hasAttribute('data-closed'),
            visibility: cs.visibility,
            opacity: cs.opacity,
          });
        }
        if (c.hasAttribute('data-closed') && cs.visibility !== 'hidden') {
          anomalies.push({
            type: 'visible-closed-ghost',
            visibility: cs.visibility,
            opacity: cs.opacity,
          });
        }
      }
    };
    const mo = new MutationObserver(inspect);
    mo.observe(document.body, {
      childList: true,
      subtree: true,
      attributes: true,
      attributeFilter: ['data-open', 'data-closed'],
    });
    const tick = () => {
      inspect();
      if (!w.__stopHoverCheck) {
        requestAnimationFrame(tick);
      }
    };
    requestAnimationFrame(tick);
    w.__hoverAnomalies = anomalies;
    w.__stopHoverObserver = () => {
      w.__stopHoverCheck = true;
      mo.disconnect();
    };
  });

  const boxes: Array<{ x: number; y: number; width: number; height: number }> = [];
  for (let i = 0; i < 10; i++) {
    const box = await rows.nth(i).boundingBox();
    if (box) boxes.push(box);
  }
  await page.mouse.move(boxes[0].x + boxes[0].width / 2, boxes[0].y + boxes[0].height / 2);
  await expect(page.getByTestId('task-row-hover-card')).toBeVisible();

  for (let round = 0; round < 3; round++) {
    for (const box of boxes) {
      await page.mouse.move(box.x + box.width / 2, box.y + box.height / 2, { steps: 2 });
      await page.waitForTimeout(16);
    }
    for (const box of [...boxes].reverse()) {
      await page.mouse.move(box.x + box.width / 2, box.y + box.height / 2, { steps: 2 });
      await page.waitForTimeout(16);
    }
  }
  await page.mouse.move(10, 10, { steps: 3 });
  await expect(page.getByTestId('task-row-hover-card')).toHaveCount(0);

  await page.mouse.move(boxes[1].x + boxes[1].width / 2, boxes[1].y + boxes[1].height / 2);
  await page.waitForTimeout(80);
  await page.getByTestId('side-panel-scroll').evaluate((el) => el.scrollBy(0, 120));
  await page.waitForTimeout(260);
  await expect(page.getByTestId('task-row-hover-card')).toHaveCount(0);

  const anomalies = await page.evaluate(() => {
    interface HoverObserverWindow extends Window {
      __hoverAnomalies?: Array<Record<string, unknown>>;
      __stopHoverObserver?: () => void;
    }
    const w: HoverObserverWindow = window;
    w.__stopHoverObserver?.();
    return w.__hoverAnomalies ?? [];
  });
  expect(anomalies).toEqual([]);
});

test.describe('mobile 390px TaskRow touch safety', () => {
  test.use({ viewport: { width: 390, height: 844 }, hasTouch: true, isMobile: true });

  test('tapping a task row on 390px touch opens the task without horizontal overflow or stuck hover card', async ({
    page,
  }) => {
    const now = Date.now();
    const runTask = taskEntry({
      id: 'todo-mobile-touch',
      seqNum: 91,
      title: '移动端点击任务行不溢出且不残留悬停卡片',
      phase: 'building',
      phaseAt: now - 60_000,
      section: 'working',
      execution: {
        runtime: 'antigravity',
        modelId: 'gemini-pro-orchestrator-neon',
        provider: 'antigravity',
        machineId: 'm-mac',
      },
    });
    await mockLive(page, {
      threads: [THREAD],
      messages: [],
      tasks: [runTask],
      todos: [runTask],
      machines: [
        {
          id: 'm-mac',
          name: 'Ian’s Mac mini',
          online: true,
          capabilities: { osPlatform: 'darwin', arch: 'arm64', computerName: 'Ian’s Mac mini' },
        },
      ],
    });
    await page.goto('/app?pane=tasks');
    const row = panel(page).locator('[data-slot="task-row"]').filter({ hasText: runTask.title });
    await expect(row).toBeVisible();
    expect(
      await page.evaluate(() => document.documentElement.scrollWidth - window.innerWidth),
    ).toBe(0);
    await row.tap();
    await expect(page.getByTestId('task-stream-view')).toBeVisible();
    await expect(page.getByTestId('task-row-hover-card')).toHaveCount(0);
  });
});
