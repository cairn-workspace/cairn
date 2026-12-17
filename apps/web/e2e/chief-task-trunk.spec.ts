import { expect, type Page, test } from '@playwright/test';
import { createTodoRow, mockLive, type Row, TASK, THREAD } from './chief-home-mock';

const RUNNING = { ...TASK, id: 'todo-1', seqNum: 9, title: '修复看板拖拽后计数不刷新', phase: 'building' };
const WAITING = { ...TASK, id: 'todo-2', seqNum: 10, title: '模型设置删掉任务行', phase: 'confirm' };
const DONE = { ...TASK, id: 'todo-3', seqNum: 11, title: '调研派发卡片的生成式 UI', phase: 'done' };

async function open(page: Page, todos: (typeof RUNNING)[], reply: string) {
  await mockLive(page, {
    threads: [THREAD],
    messages: [
      { id: 'u1', role: 'user', content: '修计数、删任务行、再调研一下派发卡片', createdAt: 10 },
      ...todos.map((todo, n) => createTodoRow(`c${n}`, todo, 11 + n)),
      { id: 'r1', role: 'assistant', content: reply, createdAt: 20 },
    ],
    todos,
    tasks: [],
  });
  await page.goto('/app');
  return page.getByTestId('chief-stream');
}

test('a reply that created one task carries one branch above its bubble, and the branch opens the task', async ({
  page,
}) => {
  const stream = await open(page, [RUNNING], '开好了，它正在跑。');
  const trunk = stream.getByTestId('chief-task-trunk');
  await expect(trunk).toHaveCount(1);
  const refs = trunk.getByTestId('chief-task-ref');
  await expect(refs).toHaveCount(1);
  await expect(refs).toContainText(RUNNING.title);
  await expect(refs.locator('svg[data-glyph]')).toHaveCount(1);
  await expect(refs).toHaveAccessibleName(new RegExp(`${RUNNING.title}.*执行中`));
  await expect(trunk.locator('[data-slot="task-ref-elbow"]')).toHaveCount(1);
  await expect(stream.getByTestId('chief-task-started-said')).toHaveCount(0);
  const bubble = stream.locator('[data-slot="message-bubble"]').filter({ hasText: '开好了' });
  const rowBox = (await refs.boundingBox())!;
  const bubbleBox = (await bubble.boundingBox())!;
  expect(rowBox.y + rowBox.height, 'the branch sits above the reply bubble').toBeLessThanOrEqual(bubbleBox.y);
  expect(Math.abs(rowBox.x - bubbleBox.x), 'rows indent from the bubble edge').toBeLessThanOrEqual(40);
  await refs.click();
  await expect(page).toHaveURL(new RegExp(`[?&]task=${RUNNING.id}`));
  await expect(page).toHaveURL(/[?&]pane=tasks/);
});

test('three tasks hang off one trunk with a branch each, in the order they were created', async ({ page }) => {
  const stream = await open(page, [RUNNING, WAITING, DONE], '开了三个任务：一个在跑，一个等你确认，调研已经做完。');
  const trunk = stream.getByTestId('chief-task-trunk');
  await expect(trunk).toHaveCount(1);
  const refs = trunk.getByTestId('chief-task-ref');
  await expect(refs).toHaveText([RUNNING.title, WAITING.title, DONE.title].map((title) => new RegExp(title)));
  await expect(trunk.locator('[data-slot="task-ref-elbow"]')).toHaveCount(3);
  await expect(trunk.locator('[data-slot="task-ref-trunk"]').first()).toBeVisible();
  for (const [n, glyph] of (['working', 'attention', 'done'] as const).entries()) {
    await expect(refs.nth(n).locator(`svg[data-glyph="${glyph}"]`)).toHaveCount(1);
  }
  await refs.first().hover();
  const card = page.getByTestId('chief-task-ref-hover');
  await expect(card).toBeVisible();
  await expect(card).toContainText(RUNNING.title);
  await expect(card).toContainText('项目');
});

test('a task the reply names in prose still hangs on the trunk; no 已建任务 line repeats it', async ({ page }) => {
  const stream = await open(page, [RUNNING], `已建任务 [#9](todo:${RUNNING.id})，正在跑。`);
  await expect(stream.getByTestId('chief-task-trunk').getByTestId('chief-task-ref')).toHaveCount(1);
  await expect(stream.getByTestId('chief-task-started-said')).toHaveCount(0);
});

test('a task created in a turn that then asks a question hangs inside the question card, not as a bare row', async ({
  page,
}) => {
  await mockLive(page, {
    threads: [THREAD],
    messages: [
      { id: 'u1', role: 'user', content: '修计数，再问我在哪复现', createdAt: 10 },
      createTodoRow('c1', RUNNING, 11),
      {
        id: 'row-ask',
        role: 'assistant',
        createdAt: 12,
        content: JSON.stringify({
          kind: 'ask_user_question',
          requestId: 'ask-0000001a',
          status: 'pending',
          questions: [
            {
              header: '复现',
              question: '按 Cmd+, 时你是在桌面 Cairn.app 里吗？',
              options: [{ label: '桌面 Cairn.app' }, { label: '浏览器里' }],
            },
          ],
          answers: null,
          provenance: 'watch:todo-1',
        }),
      },
    ],
    todos: [RUNNING],
    tasks: [],
  });
  await page.goto('/app');
  const stream = page.getByTestId('chief-stream');
  await expect(stream.getByTestId('chief-question')).toBeVisible();
  await expect(stream.getByTestId('chief-task-started')).toHaveCount(0);
  const trunk = stream.getByTestId('chief-task-trunk');
  await expect(trunk).toHaveCount(1);
  await expect(trunk.getByTestId('chief-task-ref')).toContainText(RUNNING.title);
  const questionCard = stream.getByTestId('chief-question');
  const taskRow = (await trunk.boundingBox())!;
  const card = (await questionCard.boundingBox())!;
  expect(taskRow.y + taskRow.height, 'the task line sits above the question card').toBeLessThanOrEqual(
    card.y,
  );
});

test('hovering and clicking a chief-task-ref near Virtuoso reverse overscan never oscillates or detaches the DOM', async ({
  page,
}) => {
  const messages: Row[] = [];
  for (let i = 0; i < 15; i += 1) {
    messages.push(
      { id: `u-${i}`, role: 'user', content: `历史消息 ${i}`, createdAt: 100 + i * 10 },
      { id: `r-${i}`, role: 'assistant', content: `收到历史消息 ${i}，继续推进。`, createdAt: 105 + i * 10 },
    );
  }
  messages.push(
    { id: 'u-target', role: 'user', content: '修计数、删任务行', createdAt: 400 },
    createTodoRow('c-target', RUNNING, 401),
    { id: 'r-target', role: 'assistant', content: '已经派发任务。', createdAt: 405 },
  );
  for (let i = 0; i < 2; i += 1) {
    messages.push(
      {
        id: `u-after-${i}`,
        role: 'user',
        content: `后续对话 ${i}：\n第一行内容\n第二行内容\n第三行内容`,
        createdAt: 500 + i * 10,
      },
      {
        id: `r-after-${i}`,
        role: 'assistant',
        content: `后续回复 ${i}：\n这是比较长的一段回复内容，用来撑开视口高度让上面的任务链接落入 Virtuoso 逆向 overscan 区域。\n再加一行。\n再加一行。\n再加一行。`,
        createdAt: 505 + i * 10,
      },
    );
  }

  await mockLive(page, {
    threads: [THREAD],
    messages,
    todos: [RUNNING, WAITING, DONE],
    tasks: [],
  });
  await page.goto('/app');
  await expect(page.getByTestId('chief-stream')).toBeVisible();
  await page.waitForTimeout(500);

  await page.evaluate(() => {
    const ds = document.documentElement.dataset;
    ds.s254Scrolls = '0';
    ds.s254Removals = '0';
    ds.s254Adds = '0';
    const bump = (key: 's254Scrolls' | 's254Removals' | 's254Adds') => {
      ds[key] = String(Number(ds[key] ?? '0') + 1);
    };
    const vp = document.querySelector('[data-testid="chief-body"]');
    vp?.addEventListener('scroll', () => {
      bump('s254Scrolls');
    });
    const stream = document.querySelector('[data-testid="chief-stream"]') ?? document.body;
    const obs = new MutationObserver((records) => {
      for (const r of records) {
        for (const n of r.removedNodes) {
          if (
            n instanceof Element &&
            (n.matches('[data-testid="chief-task-ref"]') ||
              n.querySelector('[data-testid="chief-task-ref"]'))
          ) {
            bump('s254Removals');
          }
        }
        for (const n of r.addedNodes) {
          if (
            n instanceof Element &&
            (n.matches('[data-testid="chief-task-ref"]') ||
              n.querySelector('[data-testid="chief-task-ref"]'))
          ) {
            bump('s254Adds');
          }
        }
      }
    });
    obs.observe(stream, { childList: true, subtree: true });
  });

  const ref = page.getByTestId('chief-task-ref').first();
  const initialId = await ref.getAttribute('id');
  await page.getByTestId('chief-body').evaluate((vp) => {
    vp.dispatchEvent(new WheelEvent('wheel', { deltaY: -300, bubbles: true }));
  });
  await ref.evaluate((el) => el.scrollIntoView({ block: 'center' }));
  await page.waitForTimeout(200);
  await ref.hover({ timeout: 5000 });
  await expect(page.getByTestId('chief-task-ref-hover')).toBeVisible();
  await page.evaluate(() => {
    document.documentElement.dataset.s254Scrolls = '0';
  });
  await page.waitForTimeout(800);

  const afterHoverId = await ref.getAttribute('id');
  const stats = await page.evaluate(() => ({
    scrollEvents: Number(document.documentElement.dataset.s254Scrolls ?? '0'),
    refRemovals: Number(document.documentElement.dataset.s254Removals ?? '0'),
    refAdds: Number(document.documentElement.dataset.s254Adds ?? '0'),
  }));
  expect(afterHoverId).toBe(initialId);
  expect(stats.refRemovals).toBe(0);
  expect(stats.refAdds).toBe(0);
  expect(stats.scrollEvents).toBeLessThanOrEqual(1);

  await ref.click({ timeout: 5000 });
  await expect(page).toHaveURL(new RegExp(`[?&]task=${RUNNING.id}`));
  await expect(page).toHaveURL(/[?&]pane=tasks/);
});

test('task branches surface model and harness inline and show structured execution details on hover', async ({
  page,
}) => {
  const neoTask = {
    ...TASK,
    id: 'todo-neo',
    seqNum: 21,
    title: '重新设计任务派发样式与 Hover 卡片',
    phase: 'building',
    phaseAt: Date.now() - 4 * 60_000,
    execution: {
      runtime: 'antigravity',
      modelId: 'gemini-4-neon',
      provider: 'antigravity',
      machineId: 'm-mac',
    },
  };
  const failedTask = {
    ...TASK,
    id: 'todo-fail',
    seqNum: 22,
    title: '验证失败态 Hover 原因提示',
    phase: 'failed',
    phaseAt: Date.now() - 15 * 60_000,
    failureReason: '上游模型连接超时，已停止自动重试。',
    execution: {
      runtime: 'pi',
      modelId: 'deepseek-reasoner',
      provider: 'deepseek',
      machineId: 'm-dev',
    },
  };
  await mockLive(page, {
    threads: [THREAD],
    machines: [
      { id: 'm-mac', name: 'Mac mini', online: true, capabilities: { osPlatform: 'darwin', arch: 'arm64' } },
      { id: 'm-dev', name: 'tw-dev', online: false, capabilities: { osPlatform: 'linux', osDistribution: 'ubuntu', arch: 'x64' } },
    ],
    messages: [
      { id: 'u1', role: 'user', content: '派发两个任务', createdAt: 10 },
      createTodoRow('c1', neoTask, 11),
      createTodoRow('c2', failedTask, 12),
      { id: 'r1', role: 'assistant', content: '已派发。', createdAt: 20 },
    ],
    todos: [neoTask, failedTask],
    tasks: [],
  });
  await page.goto('/app');
  const refs = page.getByTestId('chief-task-trunk').getByTestId('chief-task-ref');
  await expect(refs).toHaveCount(2);
  await expect(refs.nth(0).locator('[data-slot="task-ref-exec"]')).toContainText('Gemini 4 Neon');
  await expect(refs.nth(0).locator('[data-slot="task-ref-exec"]')).toContainText('Antigravity');
  await expect(refs.nth(1).locator('[data-slot="task-ref-exec"]')).toContainText('DeepSeek Reasoner');

  await refs.nth(0).hover();
  const card = page.getByTestId('chief-task-ref-hover');
  await expect(card).toBeVisible();
  await expect(card.locator('[data-slot="task-ref-model"]')).toContainText('Gemini 4 Neon');
  await expect(card.locator('[data-slot="task-ref-harness"]')).toContainText('Antigravity');
  await expect(card.locator('[data-slot="task-ref-machine"]')).toContainText('Mac mini');
  await expect(card.locator('[data-slot="task-ref-project"]')).toContainText('cairn');
  await expect(card.locator('[data-slot="task-ref-age"]')).toBeVisible();

  await refs.nth(1).hover();
  await expect(card.locator('[data-slot="task-ref-failure"]')).toContainText('上游模型连接超时');
  await expect(card.locator('[data-slot="task-ref-harness"]')).toContainText('Pi');
  await expect(card.locator('[data-slot="task-ref-machine"]')).toContainText('tw-dev · 离线');
});

test('quoted task title in a reply and ?thread= deep link both open that Worker directly', async ({
  page,
}) => {
  const issueTask = {
    ...TASK,
    id: 'todo-issue-fix',
    seqNum: 31,
    title: '排查并修复登录弹窗闪烁',
    phase: 'building',
    latestBuildId: 'worker-sess-issue-31',
  };
  await mockLive(page, {
    threads: [THREAD],
    messages: [
      { id: 'u1', role: 'user', content: '看看那个登录弹窗 issue 的进度', createdAt: 10 },
      {
        id: 'r1',
        role: 'assistant',
        content: '已经在跑「排查并修复登录弹窗闪烁」，你可以直接点进去跟它对话。',
        createdAt: 20,
      },
    ],
    todos: [issueTask],
    tasks: [],
  });
  await page.goto('/app');
  const mention = page.getByTestId('chief-stream').getByTestId('task-mention');
  await expect(mention).toHaveCount(1);
  await expect(mention).toContainText('排查并修复登录弹窗闪烁');
  await mention.click();

  const streamView = page.getByTestId('task-stream-view');
  await expect(streamView).toBeVisible();
  await expect(streamView).toHaveAttribute('data-session-id', 'worker-sess-issue-31');
  await expect(page.getByTestId('task-stream-title')).toContainText('排查并修复登录弹窗闪烁');

  await page.goto(`/app?thread=${issueTask.id}`);
  await expect(streamView).toBeVisible();
  await expect(streamView).toHaveAttribute('data-session-id', 'worker-sess-issue-31');

  await page.goto(`/app?pane=tasks&task=todo-stale&thread=${issueTask.id}`);
  await expect(streamView).toBeVisible();
  await expect(streamView).toHaveAttribute('data-session-id', 'worker-sess-issue-31');

  await page.goto(`/app?pane=memory&tab=scheduled&thread=${issueTask.id}`);
  await expect(streamView).toBeVisible();
  await expect(streamView).toHaveAttribute('data-session-id', 'worker-sess-issue-31');

  await page.getByTestId('task-stream-back').click();
  await expect(streamView).toHaveCount(0);
  await expect(page).not.toHaveURL(/[?&]thread=/);
});
