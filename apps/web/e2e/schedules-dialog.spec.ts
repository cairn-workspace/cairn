import AxeBuilder from '@axe-core/playwright';
import { expect, type Locator, type Page, test } from '@playwright/test';
import { mockLive, PROJECT, taskEntry, THREAD } from './chief-home-mock.js';

// New and edit schedule open as the grouped M dialog (owner pick, 12-11): task, frequency and time in one grey card
// (label left, control right), frequency a grouped list (按时间 / 按事件), dates in the app's own calendar.
test.use({ timezoneId: 'Asia/Shanghai', locale: 'zh-CN' });

const NOW = Date.UTC(2026, 11, 11, 4, 0); // Fri 12:00 in Shanghai
const TOMORROW_9 = Date.UTC(2026, 11, 12, 1, 0); // Sat 09:00 in Shanghai
const WEBHOOK_URL = 'https://cairn.example.com/api/webhook/schedule/cairn-wh-4f2a8e1b0c3d5f7a9b2c4d6e8f0a9c71';
const tasks = [
  taskEntry({ id: 'todo-1', title: 'Nightly release checks', phase: 'todo', seqNum: 1, section: 'up_next' }),
  taskEntry({ id: 'todo-2', title: 'Weekly dependency sweep', phase: 'todo', seqNum: 2, section: 'up_next' }),
  taskEntry({ id: 'todo-3', title: '把部署结果同步到看板', phase: 'todo', seqNum: 3, section: 'up_next' }),
  taskEntry({ id: 'todo-4', title: '整理本周的发布说明', phase: 'todo', seqNum: 4, section: 'up_next' }),
];
const embed = (title: string) => ({ seqNum: 1, title, phase: 'todo', projectName: 'cairn', ownerId: 'u1' });
const base = {
  teamId: 't1', projectId: 'proj-1', prompt: '', enabled: true, tz: 'Asia/Shanghai', lastRunError: null,
  pausedReason: null, createdBy: 'u1', cron: null, lastRunAt: null, lastRunStatus: null,
};
const SCHEDULES = [
  { ...base, id: 's-daily', todoId: 'todo-1', kind: 'daily', at: TOMORROW_9, nextRunAt: TOMORROW_9, prompt: 'Run the release checks.', todo: embed('Nightly release checks') },
  { ...base, id: 's-hook', todoId: 'todo-3', kind: 'webhook', at: null, nextRunAt: null, webhookMasked: 'cairn-wh-4f2a…9c71', todo: embed('把部署结果同步到看板') },
  { ...base, id: 's-once', todoId: 'todo-4', kind: 'once', at: NOW - 3_600_000, nextRunAt: NOW - 3_600_000, todo: embed('整理本周的发布说明') },
];

async function setup(page: Page, { reject = false } = {}) {
  await page.clock.setFixedTime(NOW);
  await page.addInitScript(() => {
    localStorage.setItem('cairn-theme', 'light');
    localStorage.setItem('cairn.locale', 'zh');
  });
  await page.emulateMedia({ reducedMotion: 'reduce' });
  const calls: { method: string; path: string; body: Record<string, unknown> }[] = [];
  await mockLive(page, { threads: [THREAD], messages: [], tasks, todos: tasks, projects: [PROJECT] }, (path, route, json) => {
    if (!path.startsWith('/api/schedules')) return undefined;
    const request = route.request();
    if (path.endsWith('/runs')) return json([]);
    if (request.method() === 'GET') return json(SCHEDULES);
    const body = request.postDataJSON() as Record<string, unknown>;
    calls.push({ method: request.method(), path, body });
    if (reject) return json({ error: 'Schedule update failed' }, 409);
    // The server issues an address when a schedule becomes a webhook or rotates it (routes-resources.ts).
    const existing = SCHEDULES.find((schedule) => path.endsWith(`/${schedule.id}`));
    const webhook = body.kind === 'webhook' && (existing?.kind !== 'webhook' || body.rotateWebhook === true);
    return json({ ...SCHEDULES[0], ...body, id: 's-saved', ...(webhook ? { webhookUrl: WEBHOOK_URL } : {}) });
  });
  return calls;
}

const panel = (page: Page) => page.getByRole('complementary', { name: '定时', exact: true });

async function openNew(page: Page) {
  await page.goto('/app?pane=tasks&tab=scheduled');
  await panel(page).getByTestId('schedule-new').click();
  const dialog = page.getByRole('dialog', { name: '新建定时' });
  await expect(dialog).toBeVisible();
  return dialog;
}

async function openEdit(page: Page, title: string) {
  await page.goto('/app?pane=tasks&tab=scheduled');
  await panel(page).locator('[data-slot="schedule-row"]', { hasText: title }).click();
  const dialog = page.getByRole('dialog', { name: title });
  await expect(dialog).toBeVisible();
  return dialog;
}

async function pickFrequency(page: Page, dialog: Locator, label: string) {
  await dialog.getByRole('combobox', { name: '频率' }).click();
  await page.getByRole('option', { name: label, exact: true }).click();
  await expect(dialog.getByRole('combobox', { name: '频率' })).toContainText(label);
}

const rowLabels = (dialog: Locator) =>
  dialog.locator('[data-slot="card"] [data-settings-label]').evaluateAll((rows) => rows.map((row) => row.getAttribute('data-settings-label')));

test('新建定时 is a 480px M dialog with an 18px title, and task, frequency and time sit in one grey card', async ({ page }) => {
  await setup(page);
  const dialog = await openNew(page);
  expect((await dialog.boundingBox())?.width).toBe(480);
  await expect(dialog.getByRole('heading', { name: '新建定时' })).toHaveCSS('font-size', '18px');
  const card = dialog.locator('[data-slot="card"]');
  await expect(card).toHaveCount(1);
  await expect(card).toHaveCSS('border-radius', '12px');
  expect(await rowLabels(dialog)).toEqual(['任务', '频率', '时间']);
  const row = (label: string) => card.locator(`[data-settings-label="${label}"]`);
  // Label left, control right, as the Settings forms write a row.
  for (const [label, control] of [
    ['任务', row('任务').getByRole('combobox', { name: '任务' })],
    ['频率', row('频率').getByRole('combobox', { name: '频率' })],
    ['时间', row('时间').getByRole('combobox', { name: '分' })],
  ] as const) {
    const labelBox = await row(label).getByText(label, { exact: true }).boundingBox();
    const controlBox = await control.boundingBox();
    expect(labelBox && controlBox && labelBox.x + labelBox.width < controlBox.x, `${label}: label sits left of its control`).toBe(true);
  }
  await expect(row('频率').getByRole('combobox', { name: '频率' })).toContainText('每天');
  await expect(row('任务').getByRole('combobox', { name: '任务' })).toContainText('Weekly dependency sweep');
  await expect(row('时间')).toContainText('中国标准时间');
  await expect(dialog.getByRole('radiogroup')).toHaveCount(0);
});

test('the frequency list groups 按时间 and 按事件, with 自定义 Cron and 任务事件 written out', async ({ page }) => {
  await setup(page);
  const dialog = await openNew(page);
  await dialog.getByRole('combobox', { name: '频率' }).click();
  const list = page.getByRole('listbox');
  await expect(list.getByRole('group', { name: '按时间' }).getByRole('option')).toHaveText(['单次', '每小时', '每天', '工作日', '每周', '自定义 Cron']);
  await expect(list.getByRole('group', { name: '按事件' }).getByRole('option')).toHaveText(['任务事件', 'Webhook']);
  await expect(list.getByRole('option', { name: '每天', exact: true })).toHaveAttribute('aria-selected', 'true');
  await page.keyboard.press('Escape');
  await expect(list).toBeHidden();
  await expect(dialog).toBeVisible();
});

const FREQUENCIES: {
  label: string;
  rows: string[];
  note?: string;
  body: Record<string, unknown>;
}[] = [
  { label: '单次', rows: ['频率', '日期', '时间'], body: { kind: 'once', at: TOMORROW_9 } },
  { label: '每小时', rows: ['频率', '分钟'], body: { kind: 'hourly' } },
  { label: '每天', rows: ['频率', '时间'], body: { kind: 'daily', at: TOMORROW_9 } },
  { label: '工作日', rows: ['频率', '时间'], body: { kind: 'cron', cron: '0 9 * * 1-5' } },
  { label: '每周', rows: ['频率', '开始日期', '时间'], body: { kind: 'weekly', at: TOMORROW_9 } },
  { label: '自定义 Cron', rows: ['频率', 'Cron 表达式'], note: '服务器按中国标准时间计算 Cron。', body: { kind: 'cron', cron: '0 9 * * 1-5' } },
  { label: '任务事件', rows: ['频率'], note: '任务上的一次构建完成后运行一次。', body: { kind: 'event', triggerSpec: { topic: 'todo.build.completed' } } },
  { label: 'Webhook', rows: ['频率', 'Webhook 地址'], body: { kind: 'webhook' } },
];

for (const mode of ['new', 'edit'] as const) {
  for (const frequency of FREQUENCIES) {
    test(`${mode === 'new' ? '新建' : '编辑'}定时 · ${frequency.label}: the card holds its rows and Save sends its kind`, async ({ page }) => {
      const calls = await setup(page);
      const dialog = mode === 'new' ? await openNew(page) : await openEdit(page, 'Nightly release checks');
      if (mode === 'edit') await expect(dialog.getByTestId('schedule-dialog-runs')).toContainText('下次运行');
      await pickFrequency(page, dialog, frequency.label);
      expect(await rowLabels(dialog)).toEqual(mode === 'new' ? ['任务', ...frequency.rows] : frequency.rows);
      if (frequency.note !== undefined) await expect(dialog.getByText(frequency.note, { exact: true })).toBeVisible();
      if (frequency.label === 'Webhook') {
        await expect(dialog.locator('[data-settings-label="Webhook 地址"]')).toContainText('保存后生成');
      }
      await expect(dialog.locator('input[type="date"]')).toHaveCount(0);
      await dialog.getByRole('button', { name: '保存', exact: true }).click();
      await expect.poll(() => calls.length).toBe(1);
      expect(calls[0]).toMatchObject({ method: mode === 'new' ? 'POST' : 'PUT', body: frequency.body });
      await expect(dialog).toBeHidden();
      if (frequency.label === 'Webhook') {
        const reveal = page.getByRole('alertdialog', { name: '保存 Webhook 地址' });
        await expect(reveal.getByTestId('schedule-webhook-url')).toHaveValue(WEBHOOK_URL);
        await reveal.getByRole('button', { name: '我已保存' }).click();
        await expect(reveal).toBeVisible();
        await expect(reveal.getByTestId('form-actions-hint')).toHaveText(
          '尚未复制地址，再次点击仍将关闭',
        );
        await expect(reveal.getByRole('button', { name: '仍要关闭' })).toBeVisible();
        await reveal.getByTestId('schedule-webhook-copy').click();
        await reveal.getByRole('button', { name: '我已保存' }).click();
        await expect(reveal).toBeHidden();
      }
    });
  }
}

test('a once date comes from the app calendar: past days are off, keys move by day and week, Enter picks', async ({ page }) => {
  const calls = await setup(page);
  const dialog = await openNew(page);
  await pickFrequency(page, dialog, '单次');
  const date = dialog.getByRole('button', { name: /^日期/ });
  await expect(date).toHaveText('12月12日 周六');
  await date.click();
  const calendar = page.getByTestId('date-picker');
  await expect(calendar).toContainText('2026年12月');
  await expect(calendar.getByRole('button', { name: '2026年12月12日星期六' })).toBeFocused();
  await expect(calendar.getByRole('button', { name: '2026年12月12日星期六' })).toHaveAttribute('aria-pressed', 'true');
  await expect(calendar.getByRole('button', { name: '2026年12月10日星期四' })).toHaveAttribute('aria-disabled', 'true');
  const { violations } = await new AxeBuilder({ page }).include('[data-testid="date-picker"]').withTags(['wcag2a', 'wcag2aa', 'wcag21aa', 'wcag22aa']).analyze();
  expect(violations.map(({ id, nodes }) => ({ id, targets: nodes.map((node) => node.target) }))).toEqual([]);
  await calendar.getByRole('button', { name: '2026年12月10日星期四' }).click({ force: true });
  await expect(calendar).toBeVisible();
  // The past day takes focus but not the pick; End goes to that week's Sunday, arrows move by week and day.
  await expect(calendar.getByRole('button', { name: '2026年12月10日星期四' })).toBeFocused();
  for (const key of ['End', 'ArrowDown', 'ArrowLeft', 'ArrowRight']) await page.keyboard.press(key);
  await expect(calendar.getByRole('button', { name: '2026年12月20日星期日' })).toBeFocused();
  await page.keyboard.press('PageDown');
  await expect(calendar).toContainText('2027年1月');
  await page.keyboard.press('PageUp');
  await page.keyboard.press('Enter');
  await expect(calendar).toBeHidden();
  await expect(dialog).toBeVisible();
  await expect(date).toHaveText('12月20日 周日');
  await dialog.getByRole('button', { name: '保存', exact: true }).click();
  await expect.poll(() => calls.length).toBe(1);
  expect(calls[0]?.body).toMatchObject({ kind: 'once', at: Date.UTC(2026, 11, 20, 1, 0) });
});

test('an invalid cron says so in place, keeps Save off and says why beside it', async ({ page }) => {
  const calls = await setup(page);
  const dialog = await openNew(page);
  await pickFrequency(page, dialog, '自定义 Cron');
  const cron = dialog.getByRole('textbox', { name: 'Cron 表达式' });
  await cron.fill('0 9 * *');
  await expect(cron).toHaveAttribute('aria-invalid', 'true');
  await expect(dialog.getByRole('alert')).toHaveText('Cron 需要 5 段：分 时 日 月 周。');
  await expect(dialog.getByRole('alert')).toHaveAttribute('id', (await cron.getAttribute('aria-describedby')) ?? '');
  await expect(dialog.getByText('服务器按中国标准时间计算 Cron。')).toHaveCount(0);
  const save = dialog.getByRole('button', { name: '保存', exact: true });
  await expect(save).toBeDisabled();
  await expect(dialog.getByTestId('dialog-foot')).toContainText('Cron 表达式有误');
  await cron.fill('*/20 8-17 * * 1-5');
  await expect(cron).toHaveAttribute('aria-invalid', 'false');
  await expect(dialog.getByText('服务器按中国标准时间计算 Cron。')).toBeVisible();
  await expect(dialog.getByTestId('dialog-foot')).not.toContainText('Cron 表达式有误');
  await save.click();
  await expect.poll(() => calls.length).toBe(1);
  expect(calls[0]?.body).toMatchObject({ kind: 'cron', cron: '*/20 8-17 * * 1-5' });
});

test('a once time already past is refused in the foot and nothing is sent', async ({ page }) => {
  const calls = await setup(page);
  const dialog = await openEdit(page, '整理本周的发布说明');
  await expect(dialog.getByRole('button', { name: /^日期/ })).toHaveText('12月11日 周五');
  await dialog.getByRole('button', { name: '保存', exact: true }).click();
  await expect(dialog.getByTestId('dialog-foot').getByRole('alert')).toHaveText('单次定时要选一个将来的时间。');
  expect(calls).toHaveLength(0);
  await expect(dialog).toBeVisible();
});

test('a rejected save keeps the dialog and its draft, and says what to do in the foot', async ({ page }) => {
  const calls = await setup(page, { reject: true });
  const dialog = await openEdit(page, 'Nightly release checks');
  await dialog.getByRole('textbox', { name: '提示词' }).fill('Keep this draft');
  await dialog.getByRole('button', { name: '保存', exact: true }).click();
  const alert = dialog.getByTestId('dialog-foot').getByRole('alert');
  await expect(alert).toHaveText('当前状态已变化，请刷新后重试。');
  await expect(alert).toHaveAttribute('title', /Schedule update failed/);
  await expect(dialog.getByRole('textbox', { name: '提示词' })).toHaveValue('Keep this draft');
  expect(calls).toHaveLength(1);
});

test('a saved webhook shows its masked address under the label and rotates through a confirmation', async ({ page }) => {
  const calls = await setup(page);
  const dialog = await openEdit(page, '把部署结果同步到看板');
  const row = dialog.locator('[data-settings-label="Webhook 地址"]');
  await expect(row.getByTestId('schedule-webhook-masked')).toHaveText('cairn-wh-4f2a…9c71');
  await expect(row.getByTestId('schedule-webhook-masked')).toHaveAttribute('title', '/api/webhook/schedule/cairn-wh-4f2a…9c71');
  await row.getByRole('button', { name: '轮换地址' }).click();
  const confirm = page.getByRole('alertdialog', { name: '轮换 Webhook 地址' });
  await confirm.getByRole('button', { name: '轮换地址' }).click();
  await expect.poll(() => calls.length).toBe(1);
  expect(calls[0]?.body).toMatchObject({ kind: 'webhook', rotateWebhook: true });
  await expect(page.getByRole('alertdialog', { name: '保存 Webhook 地址' }).getByTestId('schedule-webhook-url')).toHaveValue(WEBHOOK_URL);
});

test('the rotate confirmation dims the edit dialog it opens over', async ({ page }) => {
  await setup(page);
  const dialog = await openEdit(page, '把部署结果同步到看板');
  const title = dialog.getByTestId('dialog-head').getByText('把部署结果同步到看板', { exact: true });
  const box = (await title.boundingBox())!;
  await dialog.locator('[data-settings-label="Webhook 地址"]').getByRole('button', { name: '轮换地址' }).click();
  await expect(page.getByRole('alertdialog', { name: '轮换 Webhook 地址' })).toBeVisible();
  const hit = await page.evaluate(
    ({ x, y }) => document.elementFromPoint(x, y)?.getAttribute('data-slot') ?? null,
    { x: box.x + 4, y: box.y + box.height / 2 },
  );
  expect(hit).toBe('alert-dialog-overlay');
});

test('the long notes sit behind info tips: precheck, on-the-hour lateness and the webhook address', async ({ page }) => {
  await setup(page);
  const dialog = await openNew(page);
  await expect(dialog.getByText('退出码为 0 才会唤醒模型；失败会记录为跳过，不消耗模型额度。')).toHaveCount(0);
  await expect(dialog.getByRole('button', { name: '退出码为 0 才会唤醒模型；失败会记录为跳过，不消耗模型额度。' })).toBeVisible();
  await expect(dialog.locator('[data-settings-label="时间"]').getByRole('button', { name: '整点运行可能会晚几分钟开始。' })).toBeVisible();
  await pickFrequency(page, dialog, 'Webhook');
  await expect(dialog.locator('[data-settings-label="Webhook 地址"]').getByRole('button', { name: '外部请求打到这个地址就运行一次。' })).toBeVisible();
});

test.describe('on a 390px phone', () => {
  test.use({ viewport: { width: 390, height: 844 }, hasTouch: true, isMobile: true });

  for (const label of ['每天', '单次', '自定义 Cron', 'Webhook']) {
    test(`${label}: the dialog fits the screen and every row label keeps one line`, async ({ page }) => {
      await setup(page);
      const dialog = await openNew(page);
      if (label !== '每天') await pickFrequency(page, dialog, label);
      expect((await dialog.boundingBox())?.width).toBe(358);
      expect(await page.evaluate(() => document.documentElement.scrollWidth - document.documentElement.clientWidth)).toBe(0);
      const labels = dialog.locator('[data-slot="card"] [data-settings-label] > span:first-child > span:first-child > span:first-child');
      for (const box of await labels.evaluateAll((nodes) => nodes.map((node) => node.getBoundingClientRect().height))) {
        expect(box).toBeLessThanOrEqual(24);
      }
      await expect(dialog.getByRole('button', { name: '保存', exact: true })).toBeInViewport();
    });
  }
});
