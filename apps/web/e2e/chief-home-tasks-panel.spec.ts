import { todoDocEventSchema } from '@cairn/shared';
import { expect, type Page, test } from '@playwright/test';
import { mockLive, TASK, taskEntry, THREAD } from './chief-home-mock';
import { tops } from './live-stability';
import { expectDraft } from './plain-field';

const HOME = '/app?scenario=home-c';

const panel = (page: Page) => page.getByRole('complementary', { name: '任务' });
const madePanel = (page: Page) => page.getByRole('complementary', { name: '成果' });
const tasksButton = (page: Page) => page.getByTestId('home-c').getByRole('button', { name: '任务' });
const madeButton = (page: Page) => page.getByTestId('home-c').getByRole('button', { name: '成果' });

test('the Tasks toggle carries the needs-you count and opens sections in Duet order', async ({
  page,
}) => {
  await page.goto(HOME);
  await expect(panel(page)).toHaveCount(0);
  await expect(page.getByTestId('tasks-badge')).toHaveText('3');
  await tasksButton(page).click();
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
  await expect(panel(page).getByRole('tab')).toHaveText(['进行中', '接下来', '定时', '已完成']);
  await expect(panel(page)).not.toContainText('Sidebar status groups');

  await page.reload();
  await expect(panel(page)).toBeVisible();
  await tasksButton(page).click();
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
  await expect(working.first()).toHaveAccessibleDescription(/^进行中 · /);
  await expect(working.first()).not.toHaveAccessibleDescription(/→/);
  await expect(panel(page).locator('[data-slot="task-row-running"]')).toHaveCount(0);
  for (const row of await working.all()) {
    expect(await row.evaluate((el) => el.getBoundingClientRect().height)).toBeLessThanOrEqual(50);
  }
  await working.first().hover();
  await expect(page.locator('[data-slot="task-row-tooltip"]')).toContainText('进行中 · ');
});

test('every row leads with the same 28px box and no tile: a checkbox when it can be marked done, else one quiet glyph that says why', async ({
  page,
}) => {
  await page.goto(`${HOME}&pane=tasks`);
  const frames = panel(page).locator('[data-slot="task-row-frame"]');
  await expect(frames).toHaveCount(7);
  const leads = await frames.evaluateAll((rows) =>
    rows.map((row) => {
      const frame = row.getBoundingClientRect();
      const lead = row.querySelector('[data-slot="task-row-lead"]')!;
      const box = lead.getBoundingClientRect();
      const mark = (row.querySelector('[data-slot="checkbox"]') ??
        row.querySelector('[data-slot="task-row-why"] svg'))!;
      const markBox = mark.getBoundingClientRect();
      const why = row.querySelector('[data-slot="task-row-why"]');
      return {
        kind: mark.getAttribute('data-slot') === 'checkbox' ? 'check' : 'glyph',
        lead: [box.left - frame.left, box.top - frame.top, box.width, box.height],
        leadFill: getComputedStyle(lead).backgroundColor,
        whyFill: why === null ? null : getComputedStyle(why).backgroundColor,
        mark: [
          markBox.left + markBox.width / 2 - frame.left,
          markBox.top + markBox.height / 2 - frame.top,
          markBox.width,
          markBox.height,
        ],
        ink: mark.tagName === 'svg' ? getComputedStyle(mark).color : null,
      };
    }),
  );
  expect(leads.map((lead) => lead.kind)).toEqual([
    'glyph', 'check', 'check', 'glyph', 'check', 'check', 'check',
  ]);
  const secondaryInk = await page.evaluate(() => {
    const probe = document.createElement('span');
    probe.style.color = 'var(--text-secondary)';
    document.body.append(probe);
    const ink = getComputedStyle(probe).color;
    probe.remove();
    return ink;
  });
  for (const lead of leads) {
    expect(lead.lead).toEqual([11, 9, 28, 28]);
    expect(lead.leadFill).toBe('rgba(0, 0, 0, 0)');
    expect(lead.mark).toEqual([24, 22, 16, 16]);
    if (lead.kind === 'glyph') {
      expect(lead.whyFill).toBe('rgba(0, 0, 0, 0)');
      expect(lead.ink).toBe(secondaryInk);
    }
  }
  const question = frames.filter({ hasText: 'Relay model' });
  await expect(question.locator('[data-slot="checkbox"]')).toHaveCount(0);
  await question.locator('[data-slot="task-row-why"]').hover();
  await expect(page.locator('[data-slot="tooltip-content"]')).toHaveText(
    'Coordinator 在问你，到对话里回答',
  );
  await page.mouse.move(1, 1);
  const failed = frames.filter({ hasText: 'Rerun the relay probe' });
  await expect(failed.locator('svg[data-glyph="failed"]')).toHaveCount(1);
  const mark = failed.locator('svg[data-glyph="failed"]');
  expect(await mark.evaluate((svg) => (svg as SVGElement).getBoundingClientRect().width)).toBe(16);
  expect(
    await mark.evaluate((svg) =>
      [...svg.querySelectorAll('circle, path')].map((el) => getComputedStyle(el).fill),
    ),
  ).toEqual(['none', 'none']);
  expect(await mark.evaluate((svg) => getComputedStyle(svg).color)).toBe(
    await failed.locator('[data-slot="task-row-title"]').evaluate((el) => {
      const probe = document.createElement('span');
      probe.className = 'text-content-secondary';
      document.body.appendChild(probe);
      const ink = getComputedStyle(probe).color;
      probe.remove();
      return ink;
    }),
  );
  await expect(failed.locator('[data-slot="task-row-why"]')).toHaveAccessibleName(
    '运行失败，重新运行后才能完成',
  );
  await failed.locator('[data-slot="task-row-why"]').hover();
  await expect(page.locator('[data-slot="tooltip-content"]')).toHaveText(
    '运行失败，重新运行后才能完成',
  );
  await expect(failed.locator('[data-slot="task-row-why"]')).toHaveCSS(
    'background-color',
    'rgba(0, 0, 0, 0)',
  );
});

test('Up next, Scheduled and Done tabs list their own entries', async ({ page }) => {
  await page.goto(`${HOME}&pane=tasks`);
  await panel(page).getByRole('tab', { name: /接下来/ }).click();
  const next = panel(page).locator('[data-section="up_next"] [data-slot="task-row"]');
  await expect(next).toHaveCount(1);
  await expect(next).toContainText('Sidebar status groups');
  await panel(page).getByRole('tab', { name: '定时' }).click();
  await expect(panel(page).locator('[data-slot="schedule-row"]')).toHaveCount(3);
  await expect(panel(page)).not.toContainText('管理定时');
  await panel(page).getByRole('tab', { name: '已完成' }).click();
  await expect(panel(page).locator('[data-section="resolved"]')).toContainText(
    'Unread dot on threads',
  );
  await expect(panel(page).locator('[data-section="resolved"] [data-slot="task-row"]')).toContainText(
    /\d+月\d+日/,
  );
});

test('a schedule row opens a small editor next to it, not a dialog', async ({ page }) => {
  await page.goto(`${HOME}&pane=tasks`);
  await panel(page).getByRole('tab', { name: '定时' }).click();
  const row = panel(page).locator('[data-slot="schedule-row"]').first();
  const title = (await row.locator('span.truncate').first().textContent()) ?? '';
  await row.click();
  const editor = page.getByTestId('schedule-popover');
  await expect(editor).toBeVisible();
  await expect(editor).toContainText(title);
  await expect(editor.getByTestId('schedule-popover-runs')).toContainText('下次运行');
  await expect(editor.getByRole('button', { name: '保存' })).toBeVisible();
  await expect(page.locator('[data-slot="dialog-content"]')).toHaveCount(0);
  await expect(editor).toHaveCSS('width', '320px');
  await page.keyboard.press('Escape');
  await expect(editor).toHaveCount(0);
});

test('the plus button opens an inline add input; Escape closes it; without a server to save to, submit hands the text to the composer', async ({
  page,
}) => {
  await page.goto(`${HOME}&pane=tasks`);
  const input = panel(page).getByTestId('tasks-add-input');
  await expect(input).toHaveCount(0);
  await panel(page).getByTestId('tasks-new').click();
  await expect(input).toBeFocused();
  await expect(input).toHaveAttribute('placeholder', '添加任务…');
  const field = panel(page).getByTestId('tasks-add-field');
  const tabsBox = await panel(page).getByRole('tablist').boundingBox();
  const fieldBox = await field.boundingBox();
  expect(fieldBox?.y ?? 0).toBeGreaterThan((tabsBox?.y ?? 0) + (tabsBox?.height ?? 0));
  expect(fieldBox?.height).toBe(42);
  await expect(field).not.toHaveCSS('outline-style', 'none');
  await expect(panel(page).getByTestId('tasks-add-submit')).toBeDisabled();
  await page.keyboard.press('Escape');
  await expect(input).toHaveCount(0);
  await panel(page).getByTestId('tasks-new').click();
  await input.fill('Audit the relay probe retries');
  await input.press('Enter');
  await expect(input).toHaveCount(0);
  await expectDraft(page.locator('.chief-composer [data-compose-target]')).toBe(
    'Audit the relay probe retries',
  );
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
  await panel(page).getByRole('tab', { name: /接下来/ }).click();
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
  await page.goto(`${HOME}&pane=tasks`);
  await panel(page).getByRole('tab', { name: '定时' }).click();
  const rows = panel(page).locator('[data-slot="schedule-row-frame"]');
  await expect(rows).toHaveCount(3);
  const menuSlot = rows.first().locator('[data-slot="schedule-row-menu"]');
  await expect(menuSlot).toHaveCSS('opacity', '0');
  await rows.first().hover();
  await expect(menuSlot).toHaveCSS('opacity', '1');
  await rows.first().getByTestId('schedule-row-menu-button').hover();
  await expect(page.locator('[data-slot="tooltip-content"]')).toHaveText('更多');
  await rows.first().getByTestId('schedule-row-menu-button').click();
  const menu = page.getByRole('menu');
  await expect(menu.getByRole('menuitem')).toHaveText([
    /立即运行/,
    /暂停定时/,
    /编辑/,
    /删除/,
  ]);
  await expect(menu.locator('[data-slot="schedule-menu-facts"]')).toHaveCount(0);
  await menu.getByRole('menuitem', { name: /删除/ }).click();
  await expect(page.getByRole('alertdialog')).toBeVisible();
});

test('Edit in the scheduled row menu opens the small editor', async ({ page }) => {
  await page.goto(`${HOME}&pane=tasks`);
  await panel(page).getByRole('tab', { name: '定时' }).click();
  const row = panel(page).locator('[data-slot="schedule-row-frame"]').first();
  await row.hover();
  await row.getByTestId('schedule-row-menu-button').click();
  await page.getByRole('menuitem', { name: /编辑/ }).click();
  await expect(page.getByTestId('schedule-popover')).toBeVisible();
});

test('the task row menu groups open, move, mark done and rename above a divider, then archive and delete', async ({
  page,
}) => {
  await page.goto(`${HOME}&pane=tasks`);
  await panel(page).getByRole('tab', { name: /接下来/ }).click();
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
  await page.goto(`${HOME}&pane=tasks`);
  await panel(page).getByRole('tab', { name: '定时' }).click();
  const row = panel(page).locator('[data-slot="schedule-row-frame"]').filter({ hasText: 'Orb canary round 7' });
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
  await panel(page).getByRole('tab', { name: /接下来/ }).click();
  await expect(panel(page).getByRole('checkbox')).toHaveCount(1);
  await panel(page).getByRole('tab', { name: '已完成' }).click();
  await expect(panel(page).getByRole('checkbox')).toHaveCount(0);
  await panel(page).getByRole('tab', { name: '进行中' }).click();
  await rowOf('Fold finished turns').getByRole('checkbox').click();
  await expect(page).not.toHaveURL(/[?&]thread=/);
});

test('ticking rows selects them into one bar; Escape, the close button and a tab switch clear it', async ({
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
  await panel(page).getByRole('tab', { name: /接下来/ }).click();
  await panel(page).getByRole('tab', { name: '进行中' }).click();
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

const emptyShape = (page: Page) =>
  panel(page)
    .getByTestId('tasks-empty')
    .evaluate((note) => {
      const list = note.parentElement!.closest('[class*="overflow-y-auto"]')!.getBoundingClientRect();
      const box = note.getBoundingClientRect();
      const lines = [...note.querySelectorAll('p')].map((line) => getComputedStyle(line).color);
      return {
        align: getComputedStyle(note).textAlign,
        centred: Math.abs(box.left + box.width / 2 - (list.left + list.width / 2)) <= 1,
        top: Math.round(box.top - list.top),
        lines: lines.length,
        sameInk: new Set(lines).size === 1,
        buttons: note.querySelectorAll('button').length,
      };
    });

test('every empty tab, with or without tasks elsewhere, is the same centred note with at most one action', async ({
  page,
}) => {
  await page.goto('/app?scenario=home-c-empty&pane=tasks');
  const empty = panel(page).getByTestId('tasks-empty');
  await expect(empty).toContainText('现在没有任务');
  await expect(empty.locator('svg')).toHaveCount(0);
  await expect(page.getByTestId('tasks-badge')).toHaveCount(0);
  const firstRun = await emptyShape(page);
  expect(firstRun).toMatchObject({ align: 'center', centred: true, lines: 1, sameInk: true, buttons: 1 });
  const shapes: Awaited<ReturnType<typeof emptyShape>>[] = [];
  await page.goto('/app?scenario=home-c-quiet&pane=tasks');
  await expect(empty).toContainText('现在没有进行中的任务');
  await expect(empty.getByRole('button', { name: '添加任务' })).toBeVisible();
  shapes.push(await emptyShape(page));
  await panel(page).getByRole('tab', { name: /接下来/ }).click();
  await expect(empty).toContainText('接下来没有安排');
  await expect(empty.getByRole('button', { name: '添加任务' })).toBeVisible();
  shapes.push(await emptyShape(page));
  await panel(page).getByRole('tab', { name: '定时' }).click();
  await expect(empty).toContainText('暂无定时任务');
  await expect(empty).not.toContainText('也可以告诉 Coordinator');
  await expect(empty.getByRole('button', { name: '新建定时' })).toBeVisible();
  shapes.push(await emptyShape(page));
  for (const shape of shapes) expect(shape).toEqual(firstRun);
  await empty.getByRole('button', { name: '新建定时' }).click();
  await expect(page.getByTestId('schedule-popover')).toContainText('新建定时');
});

test('with no tasks anywhere the note button opens the add field', async ({ page }) => {
  await page.goto('/app?scenario=home-c-empty&pane=tasks');
  await panel(page).getByTestId('tasks-empty').getByRole('button', { name: '添加任务' }).click();
  await expect(panel(page).getByTestId('tasks-add-input')).toBeFocused();
});

const queued = taskEntry({
  id: 'todo-next',
  seqNum: 12,
  title: 'Draft the release notes',
  phase: 'todo',
  latestBuildId: null,
  section: 'up_next',
});

async function mockSlowTasks(page: Page, tasks: unknown[]) {
  await mockLive(page, { threads: [THREAD], messages: [], tasks }, (path, _route, json) =>
    path === '/api/tasks'
      ? new Promise<void>((resolve) => setTimeout(resolve, 800)).then(() => json({ entries: tasks }))
      : undefined,
  );
}

test('with nothing in progress the panel opens on Up next once the tasks load, and the picked tab stays', async ({
  page,
}) => {
  await mockSlowTasks(page, [queued]);
  await page.goto('/app?pane=tasks');
  const next = panel(page).getByRole('tab', { name: '接下来' });
  await expect(next).toHaveAttribute('aria-selected', 'true');
  await expect(panel(page).locator('[data-section="up_next"]')).toContainText('Draft the release notes');
  await panel(page).getByRole('tab', { name: '进行中' }).click();
  const empty = panel(page).getByTestId('tasks-empty');
  await expect(empty).toContainText('现在没有进行中的任务');
  await expect(empty).toContainText('接下来有 1 个任务在排队');
  await page.waitForTimeout(1000);
  await expect(panel(page).getByRole('tab', { name: '进行中' })).toHaveAttribute('aria-selected', 'true');
  await empty.getByRole('button', { name: '查看接下来' }).click();
  await expect(next).toHaveAttribute('aria-selected', 'true');
  await expect(panel(page).locator('[data-section="up_next"]')).toContainText('Draft the release notes');
});

test('with a task in progress the panel still opens on In progress', async ({ page }) => {
  await mockSlowTasks(page, [taskEntry({ section: 'working', title: TASK.title }), queued]);
  await page.goto('/app?pane=tasks');
  await expect(panel(page).locator('[data-section="working"]')).toContainText(TASK.title);
  await expect(panel(page).getByRole('tab', { name: '进行中' })).toHaveAttribute('aria-selected', 'true');
});

test('the Made button swaps the panel to finished work', async ({ page }) => {
  await page.goto(`${HOME}&pane=tasks`);
  await madeButton(page).click();
  await expect(panel(page)).toHaveCount(0);
  await expect(madePanel(page)).toBeVisible();
  await expect(page).toHaveURL(/[?&]pane=made/);
  await expect(madePanel(page)).toContainText('Unread dot on threads');
  await expect(madePanel(page)).not.toContainText('Orb canary round 7');
  await madeButton(page).click();
  await expect(madePanel(page)).toHaveCount(0);
});

test('Made shows an empty state when nothing has finished', async ({ page }) => {
  await page.goto('/app?scenario=home-c-empty&pane=made');
  await expect(madePanel(page).getByTestId('made-empty')).toBeVisible();
});

const MADE = '/app?scenario=home-c-made&pane=made';

test('Made groups the last seven days by kind and everything older under Earlier, as horizontal rows of preview cards', async ({
  page,
}) => {
  await page.goto('/app?scenario=make-ref&pane=made');
  const groups = madePanel(page).getByTestId('made-group');
  await expect(groups).toHaveCount(4);
  await expect(groups.locator('h3')).toHaveText(['文档6', '设计3', '其他1', '更早1']);
  await expect(groups.nth(3).getByTestId('made-card')).toContainText('0.8 版本发布落地页');
  await expect(groups.nth(0).getByTestId('made-card')).toHaveCount(6);
  const first = groups.nth(0).getByTestId('made-card').first();
  await expect(first).toContainText('发布会演讲稿');
  await expect(first.getByTestId('made-card-meta')).toHaveText('18 小时前 · cairn');
  await expect(first).toContainText('仅自己可见');
  await expect(first.locator('img')).toHaveCount(1);
  const other = groups.nth(2).getByTestId('made-card').first();
  await expect(other.locator('img')).toHaveCount(0);
  await expect(other.getByTestId('made-card-preview')).toHaveText('');
  await expect(other.getByTestId('made-card-empty-icon')).toHaveAttribute('data-kind', 'other');
  const box = await first.boundingBox();
  const second = await groups.nth(0).getByTestId('made-card').nth(1).boundingBox();
  expect(Math.abs((box?.y ?? 0) - (second?.y ?? 1))).toBeLessThan(1);
  expect(box?.height).toBe(168);
  await expect(madePanel(page)).not.toContainText('Unread dot on threads');
});

test('a carousel never clips the border of a fully visible card at either edge', async ({
  page,
}) => {
  await page.goto('/app?scenario=make-ref&pane=made');
  const docs = madePanel(page).getByTestId('made-group').first();
  const scroller = docs.getByTestId('made-carousel');
  const cards = docs.getByTestId('made-card');
  const edges = async () => {
    const frame = await scroller.boundingBox();
    const boxes = await cards.evaluateAll((els) =>
      els.map((el) => {
        const { left, right } = el.getBoundingClientRect();
        return { left, right };
      }),
    );
    return { frame: frame!, boxes };
  };
  const insideFrame = async (index: number) => {
    const { frame, boxes } = await edges();
    const box = boxes.at(index);
    expect(box).toBeDefined();
    expect(box!.left).toBeGreaterThanOrEqual(frame.x + 1);
    expect(box!.right).toBeLessThanOrEqual(frame.x + frame.width - 1);
  };
  await expect(docs.getByTestId('made-carousel-prev')).toHaveCount(0);
  await insideFrame(0);
  await insideFrame(1);
  await docs.getByTestId('made-carousel-next').click();
  await expect(cards.nth(2)).toBeInViewport({ ratio: 0.99 });
  await expect
    .poll(async () => {
      const { frame, boxes } = await edges();
      return boxes[2].left - frame.x;
    })
    .toBeGreaterThanOrEqual(1);
  await insideFrame(2);
  await docs.getByTestId('made-carousel-next').click();
  await expect(docs.getByTestId('made-carousel-next')).toHaveCount(0);
  await expect
    .poll(async () => {
      const { frame, boxes } = await edges();
      return frame.x + frame.width - (boxes.at(-1)?.right ?? Number.POSITIVE_INFINITY);
    })
    .toBeGreaterThanOrEqual(1);
  await insideFrame(-1);
  await insideFrame(-2);
  expect(await scroller.evaluate((el) => document.documentElement.scrollWidth <= window.innerWidth)).toBe(true);
});

test('a carousel pages with its arrows and keeps the next page reachable by keyboard', async ({
  page,
}) => {
  await page.goto('/app?scenario=make-ref&pane=made');
  const docs = madePanel(page).getByTestId('made-group').first();
  const cards = docs.getByTestId('made-card');
  await expect(docs.getByTestId('made-carousel-prev')).toHaveCount(0);
  await expect(cards.nth(2)).not.toBeInViewport({ ratio: 0.9 });
  await docs.getByTestId('made-carousel-next').click();
  await expect(cards.nth(2)).toBeInViewport({ ratio: 0.99 });
  await expect(docs.getByTestId('made-carousel-prev')).toBeVisible();
  await docs.getByTestId('made-carousel-next').click();
  await expect(cards.nth(5)).toBeInViewport({ ratio: 0.9 });
  await expect(docs.getByTestId('made-carousel-next')).toHaveCount(0);
  await docs.getByTestId('made-carousel-prev').click();
  await expect(cards.nth(2)).toBeInViewport({ ratio: 0.99 });
  await docs.getByTestId('made-carousel-prev').click();
  await expect(docs.getByTestId('made-carousel-prev')).toHaveCount(0);
  await expect(cards.nth(0)).toBeInViewport({ ratio: 0.9 });
  await cards.nth(0).getByRole('button').focus();
  await page.keyboard.press('Tab');
  await page.keyboard.press('Tab');
  await expect(cards.nth(2).getByRole('button')).toBeFocused();
  await expect(cards.nth(2)).toBeInViewport({ ratio: 0.9 });
  await page.keyboard.press('Enter');
  await expect(page).toHaveURL(/[?&]task=ref-doc-2/);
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
  const cards = madePanel(page).getByTestId('made-card');
  await expect(cards).toHaveCount(15);
  const tabs = madePanel(page).getByTestId('made-tabs');
  await tabs.evaluate((el) => {
    el.scrollTop = el.scrollHeight;
  });
  await expect(madePanel(page).getByRole('tab', { name: '全部' })).toBeInViewport();
  await expect(madePanel(page).getByTestId('made-group').last()).toBeInViewport();
});

test('Made search filters by title and project, and Escape clears and closes it', async ({
  page,
}) => {
  await page.goto(MADE);
  const rows = madePanel(page).getByTestId('made-card');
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
  const rows = madePanel(page).getByTestId('made-card');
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

test('Schedules is a labelled row pinned above 新建项目, not a tree row or a footer icon', async ({ page }) => {
  await page.goto(HOME);
  const aside = page.locator('.board-sidebar');
  await expect(aside.locator('nav').getByRole('link', { name: '定时' })).toHaveCount(0);
  await expect(page.getByTestId('sidebar-footer').getByRole('link', { name: '定时' })).toHaveCount(0);
  const pinned = page.getByTestId('sidebar-pinned');
  const schedules = pinned.getByRole('link', { name: '定时', exact: true });
  await expect(schedules).toHaveText('定时');
  const rowTop = await schedules.evaluate((el) => el.getBoundingClientRect().top);
  const newTop = await pinned.locator('[data-slot="sidebar-new-project"]').evaluate((el) => el.getBoundingClientRect().top);
  expect(rowTop).toBeLessThan(newTop);
  await expect(schedules).not.toHaveAttribute('aria-current');
  await schedules.click();
  await expect(page).toHaveURL('/app?scenario=home-c&pane=tasks&tab=scheduled');
  await expect(panel(page).getByRole('tab', { name: '定时' })).toHaveAttribute('aria-selected', 'true');
  await expect(schedules).toHaveAttribute('aria-current', 'page');
  await expect(
    aside.locator('[data-slot="sidebar-nav-row"]', { hasText: 'Coordinator' }),
  ).not.toHaveAttribute('aria-current');
});

test('the old schedules URL opens the Tasks panel on 定时, and picking another tab drops the link and the sidebar highlight', async ({
  page,
}) => {
  await page.goto('/app/schedules?scenario=home-c');
  await expect(page).toHaveURL('/app?scenario=home-c&pane=tasks&tab=scheduled');
  const scheduledTab = panel(page).getByRole('tab', { name: '定时' });
  await expect(scheduledTab).toHaveAttribute('aria-selected', 'true');
  await expect(panel(page).locator('[data-slot="schedule-row"]')).toHaveCount(3);
  const row = page.getByTestId('sidebar-schedules');
  await expect(row).toHaveAttribute('aria-current', 'page');

  await panel(page).getByRole('tab', { name: '接下来' }).click();
  await expect(panel(page).getByRole('tab', { name: '接下来' })).toHaveAttribute('aria-selected', 'true');
  await expect(page).toHaveURL('/app?scenario=home-c&pane=tasks');
  await expect(row).not.toHaveAttribute('aria-current');
  await expect(
    page.locator('.board-sidebar [data-slot="sidebar-nav-row"]', { hasText: 'Coordinator' }),
  ).toHaveAttribute('aria-current', 'page');
});

test('at phone width the panel overlays without horizontal overflow', async ({ page }) => {
  await page.setViewportSize({ width: 390, height: 844 });
  await page.goto(`${HOME}&pane=tasks`);
  await expect(panel(page)).toBeVisible();
  expect(await page.evaluate(() => document.documentElement.scrollWidth - window.innerWidth)).toBe(
    0,
  );
});

test('one mark holds the left edge: the checkbox when the row has one, its ring in the accent when it waits on the owner, else the status glyph', async ({
  page,
}) => {
  await page.goto(`${HOME}&pane=tasks`);
  const frame = (title: string) =>
    panel(page).locator('[data-slot="task-row-frame"]').filter({ hasText: title });
  const review = frame('Fold finished turns');
  await expect(review.getByRole('checkbox')).toHaveCount(1);
  await expect(review.locator('[data-glyph]')).toHaveCount(0);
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
  await expect(running.locator('[data-glyph]')).toHaveCount(0);
  await expect(running).toContainText('进行中');
  const failed = frame('Rerun the relay probe');
  await expect(failed.getByRole('checkbox')).toHaveCount(0);
  await expect(failed.locator('[data-glyph]')).toHaveCount(1);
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
  await page.goto('/app');
  await madeButton(page).click();
  const cards = madePanel(page).getByTestId('made-card');
  await expect(cards).toHaveCount(1);
  await expect(cards.first()).toContainText('Research export formats');
  await expect(cards.first().getByTestId('made-card-meta')).toHaveText(/^待你决定 · /);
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
  await expect(madePanel(page).getByTestId('made-card')).toContainText('Research export formats');
});

test('the scheduled tab opens from the URL, creates and edits schedules in the small editor, and folds ended ones', async ({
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
  await expect(panel(page).getByRole('tab', { name: '定时' })).toHaveAttribute('aria-selected', 'true');
  await expect(panel(page).locator('[data-slot="schedule-row"]')).toHaveCount(1);
  const ended = panel(page).getByTestId('schedules-ended');
  const toggle = ended.getByRole('button', { name: /已结束/ });
  await expect(toggle).toHaveAttribute('aria-expanded', 'false');
  await expect(toggle).toContainText('1');
  await expect(panel(page).getByText('Stop retry storms')).toHaveCount(0);
  await toggle.click();
  await expect(ended.getByText('任务已归档，定时随之停用')).toBeVisible();
  await expect(panel(page).getByText('Task archived')).toHaveCount(0);

  await panel(page).getByTestId('schedule-new').click();
  const editor = page.getByTestId('schedule-popover');
  await expect(editor).toContainText('新建定时');
  await expect(editor.getByRole('combobox', { name: '任务' })).toContainText('Weekly dependency sweep');
  await editor.getByRole('button', { name: '保存' }).click();
  await expect(editor).toHaveCount(0);
  expect(posted[0]).toMatchObject({ todoId: 'todo-2', projectId: 'proj-1', kind: 'daily', enabled: true });

  await panel(page).locator('[data-slot="schedule-row"]').first().click();
  await expect(editor).toContainText('Nightly release checks');
  await editor.getByRole('button', { name: '保存' }).click();
  await expect(editor).toHaveCount(0);
  expect(posted[1]).toMatchObject({ todoId: 'todo-1', kind: 'daily', tz: 'Asia/Shanghai', enabled: true });
});

test('the schedule editor keeps Save off while a custom cron has the wrong number of fields', async ({ page }) => {
  await page.goto(`${HOME}&pane=tasks`);
  await panel(page).getByRole('tab', { name: '定时' }).click();
  await panel(page).locator('[data-slot="schedule-row"]').first().click();
  const editor = page.getByTestId('schedule-popover');
  const save = editor.getByRole('button', { name: '保存' });
  await expect(save).toBeEnabled();
  await editor.getByRole('radio', { name: '自定义' }).click();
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
  await panel(page).locator('[data-slot="schedule-row"]').first().click();
  const editor = page.getByTestId('schedule-popover');
  await expect(editor).toContainText('Nightly release checks');
  await expect(editor.getByRole('button', { name: '保存' })).toBeEnabled();
  rows = [];
  await page.waitForFunction(() => window.__es.some((entry) => entry.url.includes('/api/teams/t1/stream')));
  await page.evaluate((frame) => {
    const stream = window.__es.find((entry) => entry.url.includes('/api/teams/t1/stream'));
    if (stream === undefined) throw new Error('team stream did not connect');
    stream.emit(frame);
  }, todoDocEventSchema.parse({ type: 'todo', v: 2, doc: taskEntry({ ...embed, v: 2 }) }));
  await expect(editor.getByRole('status')).toHaveText('这条定时已被删除');
  await expect(editor.getByRole('button', { name: '保存' })).toHaveCount(0);
  expect(posted).toHaveLength(0);
  await editor.getByRole('button', { name: '关闭' }).click();
  await expect(editor).toHaveCount(0);
  await expect(panel(page).locator('[data-slot="schedule-row"]')).toHaveCount(0);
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

test('the Made skeleton cards sit where the cards land', async ({ page }) => {
  const research = { ...TASK, id: 'todo-research', seqNum: 10, title: 'Research export formats', phase: 'needs_input', output: 'info' };
  let release = () => {};
  const held = new Promise<void>((resolve) => { release = resolve; });
  await mockLive(page, { threads: [THREAD], messages: [], todos: [research] }, (path, _route, json) =>
    path === '/api/todos' ? held.then(() => json([research])) : undefined,
  );
  await page.goto('/app?pane=made');
  const ghost = madePanel(page).locator('[data-slot="made-skeleton-card"]').first();
  await expect(ghost).toBeVisible();
  const [before] = await tops(ghost);
  release();
  await expect(madePanel(page).getByTestId('made-card')).toHaveCount(1);
  expect(await tops(madePanel(page).getByTestId('made-card'))).toEqual([before]);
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

