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
  await expect(tip).toContainText('代码改动已就绪，待合并');
  await expect(tip).not.toContainText('打开任务');
  await expect(tip).toHaveAttribute('data-task-hover-card', '');
  const tipBox = await tip.boundingBox();
  expect(tipBox?.width ?? 0).toBeLessThanOrEqual(270);
  const mentionDecoration = await mentions.nth(1).evaluate((el) => getComputedStyle(el).textDecorationLine);
  expect(mentionDecoration).toBe('none');
});

test('a task already referenced in reply prose is never duplicated outside or inside the bubble', async ({ page }) => {
  const stream = await open(page, [WAITING_MERGE], `代码改好了：[#10](todo:${WAITING_MERGE.id})，确认后即可合并。`);
  await expect(stream.getByTestId('chief-task-trunk')).toHaveCount(0);
  await expect(stream.getByTestId('chief-inline-tasks')).toHaveCount(0);
  const bubble = stream.locator('[data-slot="message-bubble"]').filter({ hasText: '代码改好了' });
  await expect(bubble.getByTestId('task-mention')).toHaveCount(1);
  await expect(bubble.getByTestId('task-mention')).toContainText('待合并');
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
    oarSessionId: 'worker-sess-issue-31',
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

  await page.goto(`/app?pane=tasks&tab=scheduled&thread=${issueTask.id}`);
  await expect(streamView).toBeVisible();
  await expect(streamView).toHaveAttribute('data-session-id', 'worker-sess-issue-31');

  await page.getByTestId('task-stream-back').click();
  await expect(streamView).toHaveCount(0);
  await expect(page).not.toHaveURL(/[?&]thread=/);
});

test('inline task hover card displays structured execution details without pill underline', async ({ page }) => {
  const runTask = {
    ...RUNNING,
    phaseAt: Date.now() - 4 * 60_000,
    execution: {
      runtime: 'antigravity',
      modelId: 'gemini-4-neon',
      provider: 'antigravity',
      machineId: 'm-mac',
    },
  };
  const failTask = {
    ...TASK,
    id: 'todo-fail',
    seqNum: 22,
    title: '验证失败态 Hover 原因提示',
    phase: 'failed',
    phaseAt: Date.now() - 15 * 60_000,
    failureCode: 'model_unavailable',
    execution: {
      runtime: 'pi',
      modelId: 'deepseek-reasoner',
      provider: 'deepseek',
      machineId: 'm-dev',
    },
  };
  await mockLive(
    page,
    {
      threads: [THREAD],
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
      messages: [
        { id: 'u1', role: 'user', content: '派发两个任务', createdAt: 10 },
        createTodoRow('c1', runTask, 11),
        createTodoRow('c2', failTask, 12),
        { id: 'r1', role: 'assistant', content: '已派发。', createdAt: 20 },
      ],
      todos: [runTask, failTask],
      tasks: [],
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
              models: [{ id: 'gemini-4-neon', name: 'Gemini 4 Neon' }],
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
  await page.goto('/app');
  const mentions = page.getByTestId('chief-stream').getByTestId('task-mention');
  await expect(mentions).toHaveCount(2);

  await mentions.nth(0).hover();
  const card = page.getByTestId('task-mention-tip');
  await expect(card).toBeVisible();
  await expect(card).toHaveAttribute('data-task-hover-card', '');
  const runningBadge = card.locator('[data-slot="task-ref-status"]');
  await expect(runningBadge).toContainText('执行中');
  await expect(runningBadge.locator('.i2-running-arc')).toHaveCount(1);
  const badgeColors = await runningBadge.evaluate((el) => {
    const labelSpan = el.querySelector('span');
    const iconSvg = el.querySelector('svg');
    return {
      text: labelSpan ? getComputedStyle(labelSpan).color : getComputedStyle(el).color,
      glyph: iconSvg ? getComputedStyle(iconSvg).color : '',
    };
  });
  expect(badgeColors.text).toBe(badgeColors.glyph);
  await expect(card.locator('[data-slot="task-ref-age"]')).toBeVisible();
  await expect(card.locator('[data-slot="task-ref-model"]')).toContainText('Gemini 4 Neon');
  await expect(card.locator('[data-slot="task-ref-harness"]')).toContainText('环境');
  await expect(card.locator('[data-slot="task-ref-harness"]')).toContainText('Antigravity');
  await expect(card.locator('[data-slot="task-ref-machine"]')).toContainText('执行机');
  await expect(card.locator('[data-slot="task-ref-machine"]')).toContainText('Ian’s Mac mini');
  await expect(card.locator('[data-slot="task-ref-project"]')).toContainText('cairn');
  await expect(card.locator('[data-slot="separator"]')).toHaveCount(0);
  await expect(card).not.toContainText('打开任务');
  const cardBox = await card.boundingBox();
  expect(cardBox?.width ?? 0).toBeLessThanOrEqual(270);
  expect(await mentions.nth(0).evaluate((el) => getComputedStyle(el).textDecorationLine)).toBe('none');

  await mentions.nth(1).hover();
  await expect(card).toHaveCount(1);
  await expect(card.locator('[data-slot="task-ref-failure"]')).toContainText('所选模型不可用，请更换模型后重试');
  await expect(card.locator('[data-slot="task-ref-harness"]')).toContainText('Pi');
  await expect(card.locator('[data-slot="task-ref-machine"]')).toContainText('tw-dev · 离线');

  await mentions.nth(0).hover();
  await expect(card.locator('[data-slot="task-ref-status"]')).toContainText('执行中');
  await mentions.nth(0).click();
  await page.waitForTimeout(400);
  await expect(page.getByTestId('task-mention-tip')).toHaveCount(0);
});

test('inline task hover card respects dark theme and reduced-motion rules', async ({ page }) => {
  await page.emulateMedia({ reducedMotion: 'reduce' });
  await page.addInitScript(() => localStorage.setItem('cairn-theme', 'dark'));
  const runTask = {
    ...RUNNING,
    phaseAt: Date.now() - 4 * 60_000,
    execution: {
      runtime: 'antigravity',
      modelId: 'gemini-4-neon',
      provider: 'antigravity',
      machineId: 'm-mac',
    },
  };
  await open(page, [runTask], '深色减动效任务卡片。');
  const mention = page.getByTestId('chief-stream').getByTestId('task-mention').first();
  await mention.hover();
  const card = page.getByTestId('task-mention-tip');
  await expect(card).toBeVisible();
  await expect(card).toHaveAttribute('data-task-hover-card', '');
  const animDur = await card.evaluate((el) => parseFloat(getComputedStyle(el).animationDuration) || 0);
  expect(animDur).toBeLessThanOrEqual(0.001);
});

test('coordinator reply bubble renders borderless without shadow and composer drops inert env pill', async ({
  page,
}) => {
  await page.addInitScript(() => localStorage.setItem('cairn-theme', 'light'));
  await mockLive(
    page,
    {
      threads: [THREAD],
      machines: [
        { id: 'm1', name: 'Ian’s Mac mini', online: true, capabilities: { computerName: 'Ian’s Mac mini' } },
        { id: 'm2', name: 'MacBook Air', online: true, capabilities: { computerName: 'MacBook Air' } },
        { id: 'm3', name: 'tw-dev', online: true, capabilities: { computerName: 'tw-dev' } },
      ],
      messages: [
        { id: 'u1', role: 'user', content: '检查气泡和输入栏', createdAt: 10 },
        { id: 'r1', role: 'assistant', content: '回复气泡不应带边框衬线，输入栏也不应有多余主机标签。', createdAt: 20 },
      ],
      todos: [],
      tasks: [],
    },
    (path, _route, json) => {
      if (path === '/api/teams/t1/model-routing') {
        return json({ connections: [{ id: 'conn-1', available: true }] });
      }
      if (path === '/api/teams/t1/model-sources') {
        return json({
          sources: [
            {
              runtime: 'antigravity',
              provider: 'antigravity',
              providerLabel: 'Antigravity',
              installed: true,
              models: [{ id: 'gemini-4-hydrogen', name: 'Gemini 4 Hydrogen' }],
            },
          ],
        });
      }
      if (path === '/api/teams/t1/chief') {
        return json({
          chief: {
            id: 'chief-u1-t1',
            userId: 'u1',
            teamId: 't1',
            agent: { agentId: 'agent-1' },
            lastTurnAt: null,
            createdAt: 0,
            tz: null,
          },
          agentActor: {
            id: 'agent-1',
            displayName: 'r5-scribe',
            description: null,
            status: 'active',
            avatarUrl: null,
            provider: 'antigravity',
            modelId: 'gemini-4-hydrogen',
            thinkingLevel: null,
            tools: [],
            secrets: [],
            defaultSkill: null,
            skillsAllowlist: null,
            mcpServers: [],
          },
          context: { tokens: 24_000, contextWindow: 200_000, compactAt: 170_000 },
          watches: [],
          wakes: [],
          conversationModel: {
            choice: { provider: 'antigravity', modelId: 'gemini-4-hydrogen', thinkingLevel: null },
            next: { provider: 'antigravity', modelId: 'gemini-4-hydrogen' },
            projectDefault: { provider: 'antigravity', modelId: 'gemini-4-hydrogen' },
            fromNextTurn: false,
            out: null,
          },
        });
      }
      return undefined;
    },
  );
  await page.goto('/app');
  const replyBubble = page.locator('[data-slot="message-bubble"][data-side="coordinator"]').first();
  await expect(replyBubble).toBeVisible();
  const styles = await replyBubble.evaluate((el) => {
    const cs = getComputedStyle(el);
    const sheet = document.querySelector('.sheet') ?? document.body;
    return {
      boxShadow: cs.boxShadow,
      borderTopWidth: cs.borderTopWidth,
      backgroundColor: cs.backgroundColor,
      sheetBg: getComputedStyle(sheet).backgroundColor,
    };
  });
  expect(styles.boxShadow).toBe('none');
  expect(styles.borderTopWidth).toBe('0px');
  expect(styles.backgroundColor).not.toBe(styles.sheetBg);

  const bar = page.getByTestId('home-c').locator('.chief-composer');
  await expect(bar).toBeVisible();
  await expect(bar.getByTestId('composer-env-pill')).toHaveCount(0);
  await expect(bar.getByTestId('composer-status-pill')).toBeVisible();
  const box = await bar.boundingBox();
  expect(Math.round(box?.height ?? 0)).toBeGreaterThanOrEqual(44);
  expect(Math.round(box?.height ?? 0)).toBeLessThanOrEqual(48);
});
