import { expect, test } from '@playwright/test';
import { mockLive, type Row, TASK, THREAD } from './chief-home-mock';

const NOW = Date.UTC(2026, 10, 28, 10, 0, 0);
const MARKER_ID = 'compaction-chief-home-41';

const rows: Row[] = [
  { id: 'm1', role: 'user', content: '看板拖完卡片计数不对，修一下', createdAt: NOW - 40_000 },
  {
    id: 'm2',
    role: 'assistant',
    content: '已派发任务排查，完成后自动汇报。',
    createdAt: NOW - 30_000,
  },
  {
    id: MARKER_ID,
    role: 'system',
    content: JSON.stringify({ kind: 'compaction' }),
    createdAt: NOW - 20_000,
  },
  { id: 'm3', role: 'assistant', content: '修好了。', createdAt: NOW - 10_000 },
];

const summaryBody = {
  markerId: MARKER_ID,
  empty: false,
  summary: {
    lead: '本段集中排查桌面端交互与对话响应体验，连续派发了三项并行排查任务。',
    decisions: [
      '优先治理热路径首响延迟，先于次要动画微调完成验证。',
      '保留现有双气泡消息布局，发消息闪烁通过稳定节点复用解决。',
      'macOS 桌面端窗口拖动问题先行输出排查方案，确认后再改壳层。',
    ],
    tasks: [
      {
        todoId: TASK.id,
        title: TASK.title,
        phase: 'building',
        statusLabel: null,
        note: '正在定位消息落库与实时推送切换时的短暂重挂闪动。',
      },
      {
        todoId: null,
        title: '探讨 macOS 桌面端窗口无法拖动的问题',
        phase: 'done',
        statusLabel: null,
        note: '已整理窗口顶栏命中区排查结论。',
      },
    ],
    pending: ['确认桌面端顶栏无按钮区域的拖动与双击缩放行为'],
    narrative: [
      {
        label: '问题一',
        text: '针对 macOS 桌面端标题栏无法拖动的问题派发调研，确认局部拦截区覆盖了系统拖拽区域。',
      },
      {
        label: '问题二',
        text: '复现发送瞬间界面闪动现象，问题集中在临时乐观消息替换为正式消息时的列表项重建。',
      },
    ],
    clues: [
      '消息列表稳定锚点：`apps/web/src/chief/chief-message-rows.tsx`',
      '响应热路径耗时链路：`apps/server/src/services/oar-coordinator-supervisor.ts`',
    ],
    memoryCount: 2,
    source: 'model',
    generatedAt: NOW - 20_000,
    startAt: NOW - 75 * 60_000,
    endAt: NOW - 20_000,
    messageCount: 18,
  },
};

const longSummaryBody = {
  ...summaryBody,
  summary: {
    ...summaryBody.summary,
    decisions: [
      ...summaryBody.summary.decisions,
      '压缩弹窗改用结构简报取代原始工具调用 JSON 与对话原文。',
      '移动端 390px 宽度下所有标题允许两行折行，禁止出现页面级横向滚动。',
      '历史未保存摘要的压缩节点按需补生成并写入缓存。',
    ],
    narrative: [
      ...summaryBody.summary.narrative,
      {
        label: '问题三',
        text: '拆解发消息后响应等待过长链路，将串行预热改造成并行准备并消除多余锁等待。',
      },
      {
        label: '交互收敛',
        text: '核对窄屏底栏与安全区边距，保留单行胶囊形态并修正边距。',
      },
      {
        label: '收尾',
        text: '审阅压缩弹窗现状后，决定改用结构化摘要取代原始消息与工具参数记录。',
      },
    ],
    clues: [
      '消息列表稳定锚点：`apps/web/src/chief/chief-message-rows.tsx`',
      '响应热路径耗时链路：`apps/server/src/services/oar-coordinator-supervisor.ts`',
      '摘要提取与缓存：`apps/server/src/services/compaction-summary.ts`',
      '弹窗结构简报：`apps/web/src/chief/compaction-dialog.tsx`',
    ],
    messageCount: 42,
  },
};

async function open(
  page: import('@playwright/test').Page,
  opts: {
    theme?: 'light' | 'dark';
    failOnce?: boolean;
    empty?: boolean;
    long?: boolean;
  } = {},
) {
  if (opts.theme !== undefined) {
    await page.addInitScript((value) => localStorage.setItem('cairn-theme', value), opts.theme);
  }
  let attempts = 0;
  await mockLive(page, { threads: [THREAD], messages: rows, todos: [TASK] }, (path, route, json) => {
    if (!path.includes(`/compactions/${MARKER_ID}`)) return undefined;
    if (route.request().method() !== 'GET') return undefined;
    attempts += 1;
    if (opts.failOnce && attempts === 1) {
      return json({ error: 'compaction read failed' }, 500);
    }
    if (opts.empty) {
      return json({ markerId: MARKER_ID, empty: true, summary: null });
    }
    return json(opts.long ? longSummaryBody : summaryBody);
  });
  await page.goto('/app');
  return page.getByTestId('home-c');
}

test('the divider marks where compaction happened and opens the structured brief without toolcall JSON', async ({
  page,
}) => {
  const home = await open(page);
  const divider = home.getByTestId('chief-compaction-divider');
  await expect(divider).toBeVisible();
  await expect(divider).toContainText('较早的对话已压缩');
  await expect(divider).toContainText('查看摘要');
  await expect(divider).not.toContainText('查看原文');

  await home.getByTestId('chief-compaction-open').click();
  const dialog = page.getByRole('dialog');
  await expect(dialog).toBeVisible();
  await expect(dialog).toContainText('对话摘要');
  await expect(dialog).toContainText('压缩 18 条对话');

  const body = page.getByTestId('compaction-dialog-summary');
  await expect(body).toBeVisible();
  await expect(body).toContainText('已定结论');
  await expect(body).toContainText('关联任务与待办');
  await expect(body).toContainText(TASK.title);
  await expect(body).toContainText('待你确认');
  await expect(body).toContainText('过程脉络');
  await expect(body).toContainText('已同步 2 条长期记忆');
  await expect(body).not.toContainText('[toolcall:');
  await expect(body).not.toContainText('workerSessionId');

  const copyBtn = dialog.getByTestId('compaction-dialog-copy');
  await copyBtn.click();
  await expect(copyBtn).toHaveAttribute('data-copied', '');

  await page.keyboard.press('Escape');
  await expect(dialog).toBeHidden();
});

test('toggling technical clues expands smoothly without resetting dialog scroll position', async ({
  page,
}) => {
  await page.setViewportSize({ width: 1280, height: 640 });
  const home = await open(page, { long: true });
  await home.getByTestId('chief-compaction-open').click();

  const summary = page.getByTestId('compaction-dialog-summary');
  await expect(summary).toBeVisible();

  const dialogBody = page.getByTestId('dialog-body');
  const toggle = page.getByTestId('compaction-dialog-clues-toggle');
  await toggle.scrollIntoViewIfNeeded();
  const beforeTop = await dialogBody.evaluate((el) => el.scrollTop);
  expect(beforeTop).toBeGreaterThan(80);

  await toggle.click();
  await expect(page.getByTestId('compaction-dialog-clues')).toBeVisible();
  await expect(page.getByTestId('compaction-dialog-clues')).toContainText(
    'apps/server/src/services/compaction-summary.ts',
  );
  await page.waitForTimeout(250);
  const afterOpenTop = await dialogBody.evaluate((el) => el.scrollTop);
  expect(Math.abs(afterOpenTop - beforeTop)).toBeLessThanOrEqual(1);

  await toggle.click();
  await page.waitForTimeout(250);
  const afterCloseTop = await dialogBody.evaluate((el) => el.scrollTop);
  expect(Math.abs(afterCloseTop - beforeTop)).toBeLessThanOrEqual(1);
});

test('the divider and summary dialog read in dark mode', async ({ page }) => {
  const home = await open(page, { theme: 'dark' });
  await expect(page.locator('html')).toHaveAttribute('data-theme', 'dark');
  await expect(home.getByTestId('chief-compaction-divider')).toBeVisible();
  await home.getByTestId('chief-compaction-open').click();
  await expect(page.getByTestId('compaction-dialog-summary')).toBeVisible();
});

test('at 390px the divider and summary dialog fit without horizontal overflow', async ({ page }) => {
  await page.setViewportSize({ width: 390, height: 844 });
  const home = await open(page);
  const divider = home.getByTestId('chief-compaction-divider');
  await expect(divider).toBeVisible();
  const box = await divider.boundingBox();
  expect(box?.width ?? 0).toBeLessThanOrEqual(390);

  await home.getByTestId('chief-compaction-open').click();
  await expect(page.getByTestId('compaction-dialog-summary')).toBeVisible();
  const dialogBox = await page.getByRole('dialog').boundingBox();
  expect(dialogBox?.width ?? 0).toBeLessThanOrEqual(390);
  const overflows = await page.evaluate(() => document.documentElement.scrollWidth > window.innerWidth);
  expect(overflows).toBe(false);
});

test('failed summary reads show retry and empty summary renders the empty state', async ({
  page,
}) => {
  const home = await open(page, { failOnce: true });
  await home.getByTestId('chief-compaction-open').click();
  await expect(page.getByTestId('compaction-dialog-error')).toBeVisible();
  await page.getByTestId('compaction-dialog-retry').click();
  await expect(page.getByTestId('compaction-dialog-summary')).toBeVisible();
  await page.keyboard.press('Escape');

  const emptyHome = await open(page, { empty: true });
  await emptyHome.getByTestId('chief-compaction-open').click();
  await expect(page.getByTestId('compaction-dialog-empty')).toBeVisible();
});
