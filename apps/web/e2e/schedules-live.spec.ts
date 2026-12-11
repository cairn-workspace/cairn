import { expect, test } from '@playwright/test';
import { mockLive, taskEntry, THREAD } from './chief-home-mock';

const LONG_TITLE = 'AnUnbreakableScheduleProbeTitle'.repeat(4);

test('live face: saving a new schedule from the panel fires POST /api/schedules with the form state (#1037)', async ({
  page,
}) => {
  const task = taskEntry({ id: 'todo-0', title: LONG_TITLE, phase: 'todo', seqNum: 1, section: 'up_next' });
  const posts: Record<string, unknown>[] = [];
  await mockLive(page, { threads: [THREAD], messages: [], tasks: [task] }, (path, route, json) => {
    if (!path.startsWith('/api/schedules')) return undefined;
    if (route.request().method() !== 'POST') return json([]);
    const body = route.request().postDataJSON() as Record<string, unknown>;
    posts.push(body);
    return json({ id: 'sched-new', ...body });
  });

  await page.goto('/app?pane=tasks&tab=scheduled');
  const panel = page.getByRole('complementary', { name: '定时' });
  await expect(panel.getByTestId('tasks-empty')).toBeVisible();
  await panel.getByTestId('schedule-new').click();
  const popover = page.getByRole('dialog', { name: '新建定时' });
  await expect(popover).toBeVisible();

  const taskValue = popover.getByRole('combobox', { name: '任务' });
  await expect(taskValue).toContainText(LONG_TITLE);
  expect(
    await taskValue.evaluate((el) => el.scrollWidth <= el.clientWidth + 1),
    'long unbreakable title overflows the task select',
  ).toBe(true);
  await expect(popover).toHaveCSS('width', '480px');

  await popover.getByRole('combobox', { name: '频率' }).click();
  await page.getByRole('option', { name: '单次', exact: true }).click();
  await popover.getByRole('combobox', { name: '时' }).click();
  await page.getByRole('listbox').getByRole('option', { name: '10', exact: true }).click();
  await popover.getByRole('button', { name: '保存' }).click();

  await expect.poll(() => posts.length).toBe(1);
  const body = posts[0]!;
  expect(body.kind).toBe('once');
  expect(body.todoId).toBe('todo-0');
  expect(body.projectId).toBe('proj-1');
  expect(typeof body.at).toBe('number');
  const at = new Date(body.at as number);
  expect(at.getHours()).toBe(10);
  expect(at.getMinutes()).toBe(0);
  await expect(popover).toBeHidden();
});

test('a new schedule opened before the task list arrives shows it loading, then picks its first task and saves', async ({
  page,
}) => {
  const task = taskEntry({ id: 'todo-0', title: 'Weekly report', phase: 'todo', seqNum: 1, section: 'up_next' });
  const posts: Record<string, unknown>[] = [];
  let release: () => void = () => undefined;
  const tasksArrive = new Promise<void>((resolve) => {
    release = resolve;
  });
  await mockLive(page, { threads: [THREAD], messages: [], tasks: [task] }, (path, route, json) => {
    if (path === '/api/tasks') return tasksArrive.then(() => json({ entries: [task] }));
    if (!path.startsWith('/api/schedules')) return undefined;
    if (route.request().method() !== 'POST') return json([]);
    const body = route.request().postDataJSON() as Record<string, unknown>;
    posts.push(body);
    return json({ id: 'sched-new', ...body });
  });

  await page.goto('/app');
  await page.getByTestId('drawer-toggle').click();
  await page.getByTestId('drawer-tab-advanced').click();
  await page.getByTestId('advanced-row-schedules').click();
  await page.getByRole('complementary', { name: '定时' }).getByTestId('schedule-new').click();
  const popover = page.getByRole('dialog', { name: '新建定时' });
  await expect(popover.getByTestId('query-loading')).toBeVisible();
  await expect(popover).not.toContainText('这里暂无可以定时的任务');

  release();
  await expect(popover.getByRole('combobox', { name: '任务' })).toContainText('Weekly report');
  await popover.getByRole('button', { name: '保存' }).click();
  await expect.poll(() => posts.length).toBe(1);
  expect(posts[0]).toMatchObject({ todoId: 'todo-0', projectId: 'proj-1' });
});

test.describe('in a zone other than the server', () => {
  test.use({ timezoneId: 'Asia/Shanghai' });

  test('a new daily 09:00 schedule carries the browser zone, so it fires at 09:00 where the user is', async ({ page }) => {
    const task = taskEntry({ id: 'todo-0', title: 'Morning digest', phase: 'todo', seqNum: 1, section: 'up_next' });
    const posts: Record<string, unknown>[] = [];
    await mockLive(page, { threads: [THREAD], messages: [], tasks: [task] }, (path, route, json) => {
      if (!path.startsWith('/api/schedules')) return undefined;
      if (route.request().method() !== 'POST') return json([]);
      const body = route.request().postDataJSON() as Record<string, unknown>;
      posts.push(body);
      return json({ id: 'sched-new', ...body });
    });

    await page.goto('/app?pane=tasks&tab=scheduled');
    await page.getByRole('complementary', { name: '定时' }).getByTestId('schedule-new').click();
    const popover = page.getByRole('dialog', { name: '新建定时' });
    await expect(popover.getByRole('combobox', { name: '频率' })).toContainText('每天');
    await popover.getByRole('button', { name: '保存' }).click();

    await expect.poll(() => posts.length).toBe(1);
    const body = posts[0]!;
    expect(body).toMatchObject({ kind: 'daily', tz: 'Asia/Shanghai' });
    const wallClock = new Intl.DateTimeFormat('en-GB', {
      timeZone: 'Asia/Shanghai',
      hour: '2-digit',
      minute: '2-digit',
      hourCycle: 'h23',
    }).format(body.at as number);
    expect(wallClock).toBe('09:00');
  });
});
