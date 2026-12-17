import { expect, type Page, test } from '@playwright/test';
import { createTodoRow, mockLive, TASK, THREAD } from './chief-home-mock';

const RUNNING = { ...TASK, id: 'todo-1', seqNum: 9, title: '修复看板拖拽后计数不刷新', phase: 'building' };
const WAITING_MERGE = { ...TASK, id: 'todo-2', seqNum: 10, title: '模型设置删掉任务行', phase: 'waiting_merge' };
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

test('dispatched tasks sit inside the reply bubble with zero outer trunk and open on click', async ({ page }) => {
  const stream = await open(page, [RUNNING], '开好了，它正在跑。');
  await expect(stream.getByTestId('chief-task-trunk')).toHaveCount(0);
  const bubble = stream.locator('[data-slot="message-bubble"]').filter({ hasText: '开好了' });
  const mention = bubble.getByTestId('task-mention');
  await expect(mention).toHaveCount(1);
  await expect(mention).toContainText(RUNNING.title);
  await expect(mention).toContainText('执行中');
  await mention.click();
  await expect(page).toHaveURL(new RegExp(`[?&]task=${RUNNING.id}`));
  await expect(page).toHaveURL(/[?&]pane=tasks/);
});

test('three dispatched tasks render inline inside one reply bubble with live status labels', async ({ page }) => {
  const stream = await open(
    page,
    [RUNNING, WAITING_MERGE, DONE],
    '开了三个任务：一个在跑，一个待合并，调研已经做完。',
  );
  await expect(stream.getByTestId('chief-task-trunk')).toHaveCount(0);
  const bubble = stream.locator('[data-slot="message-bubble"]').filter({ hasText: '开了三个任务' });
  const mentions = bubble.getByTestId('task-mention');
  await expect(mentions).toHaveCount(3);
  await expect(mentions.nth(0)).toContainText('执行中');
  await expect(mentions.nth(1)).toContainText('待合并');
  await expect(mentions.nth(2)).toContainText(DONE.title);
  await mentions.nth(1).hover();
  const tip = page.getByTestId('task-mention-tip');
  await expect(tip).toBeVisible();
  await expect(tip).toContainText('待合并');
});

test('a task already referenced in reply prose is never duplicated outside or inside the bubble', async ({ page }) => {
  const stream = await open(page, [WAITING_MERGE], `代码改好了：[#10](todo:${WAITING_MERGE.id})，确认后即可合并。`);
  await expect(stream.getByTestId('chief-task-trunk')).toHaveCount(0);
  await expect(stream.getByTestId('chief-inline-tasks')).toHaveCount(0);
  const bubble = stream.locator('[data-slot="message-bubble"]').filter({ hasText: '代码改好了' });
  await expect(bubble.getByTestId('task-mention')).toHaveCount(1);
  await expect(bubble.getByTestId('task-mention')).toContainText('待合并');
});
