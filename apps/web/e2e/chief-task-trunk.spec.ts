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
  await ref.scrollIntoViewIfNeeded();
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

test('hovering the second task branch never highlights the upper trunk above its elbow', async ({
  page,
}) => {
  const stream = await open(page, [RUNNING, WAITING, DONE], '三个任务。');
  const trunk = stream.getByTestId('chief-task-trunk');
  const refs = trunk.getByTestId('chief-task-ref');
  const lines = trunk.locator('[data-slot="task-ref-line"]');
  await expect(refs).toHaveCount(3);
  await expect(lines).toHaveCount(3);

  const tokens = await page.evaluate(() => {
    const probe = (expr: string) => {
      const el = document.createElement('span');
      el.style.color = expr;
      document.body.append(el);
      const color = getComputedStyle(el).color;
      el.remove();
      return color;
    };
    return {
      hl: probe('var(--tint-working-ink)'),
      base: probe('var(--task-ref-line)'),
    };
  });

  await refs.nth(1).hover();
  await expect(lines.nth(0)).not.toHaveAttribute('data-hl', '');
  await expect(lines.nth(1)).toHaveAttribute('data-hl', '');
  await expect(lines.nth(2)).not.toHaveAttribute('data-hl', '');
  await expect(lines.nth(1).locator('[data-slot="task-ref-trunk"]')).not.toHaveAttribute('data-hl', '');
  await expect(lines.nth(2).locator('[data-slot="task-ref-trunk"]')).toHaveAttribute('data-hl', '');
  await expect(trunk.locator('> [data-slot="task-ref-guide"]')).toHaveAttribute('data-hl', '');

  await expect
    .poll(() =>
      lines.evaluateAll((els) =>
        els.map((el) => ({
          elbow: (() => {
            const node = el.querySelector('[data-slot="task-ref-elbow"]');
            return node ? getComputedStyle(node).stroke : null;
          })(),
          trunk: (() => {
            const node = el.querySelector('[data-slot="task-ref-trunk"]');
            return node ? getComputedStyle(node).stroke : null;
          })(),
        })),
      ),
    )
    .toEqual([
      { elbow: tokens.base, trunk: null },
      { elbow: tokens.hl, trunk: tokens.base },
      { elbow: tokens.base, trunk: tokens.hl },
    ]);

  await expect
    .poll(() =>
      trunk
        .locator('[data-slot="task-ref-stem"]')
        .evaluate((el) => getComputedStyle(el).stroke),
    )
    .toBe(tokens.hl);
});
