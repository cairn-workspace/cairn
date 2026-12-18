import { expect, type Locator, type Page, test } from '@playwright/test';
import { AGENT, mockLive, sessionRecordsBody, TASK, teamProvider, THREAD } from './chief-home-mock';

// A task's conversation in the drawer and the Coordinator's conversation share one composer: the same + menu, context
// meter, @ mentions, attachments, Esc to stop and model picker, fed by the task's own stream (its `usage` context) and
// saved through the task's own routes (s110): follow-ups and their attachments go to `POST /api/oar/sessions/:id/input`,
// stop to `POST /api/oar/sessions/:id/stop`, the model to `PUT /api/todos/:id/model`.

const SESSION = TASK.latestBuildId;
const RUNNING_MODEL = { provider: 'anthropic-ultra', modelId: 'claude-sonnet-5-5' };
const OTHER_MODEL = { provider: 'anthropic-ultra', modelId: 'claude-opus-5' };
const SOURCES = [
  {
    runtime: 'pi',
    provider: RUNNING_MODEL.provider,
    providerLabel: 'Anthropic Ultra',
    installed: true,
    models: [
      { id: RUNNING_MODEL.modelId, name: 'Claude Sonnet 5.5' },
      { id: OTHER_MODEL.modelId, name: 'Claude Opus 5' },
    ],
  },
];

const at = Date.now() - 60_000;
const record = (globalSeq: number, kind: string, payload: Record<string, unknown>) => ({
  sessionId: SESSION,
  runEpoch: 1,
  oarSeq: globalSeq,
  globalSeq,
  at: at + globalSeq,
  kind,
  payload: { agentPath: [], ...payload },
});

const RECORDS = [
  record(1, 'lifecycle', { event: 'model', model: `${RUNNING_MODEL.provider}/${RUNNING_MODEL.modelId}` }),
  record(2, 'user', { text: '修复看板拖拽后计数不刷新' }),
  record(3, 'assistant', { text: '在看计数逻辑。', messageId: 'reply-1' }),
  record(4, 'usage', { usage: { context: { tokens: 5408, contextWindow: 128000, percent: 4.2 } } }),
  record(5, 'lifecycle', { event: 'turn_active' }),
];

const PENDING_TASK = {
  ...TASK,
  id: 'todo-pending',
  title: '待派发的构建与回归检查',
  phase: 'todo',
  latestBuildId: null,
  oarSessionId: null,
  lastRunAt: null,
  seqNum: 10,
};

interface TaskServer {
  inputs: { text: string }[];
  stops: number;
  stopReply: { status: number; body: unknown };
  modelPuts: unknown[];
  pendingModelPuts: unknown[];
  sessionModelPuts: unknown[];
}

const taskModelOf = (choice: { provider: string; modelId: string } | null) => ({
  choice: choice === null ? null : { ...choice, thinkingLevel: null },
  next: choice ?? RUNNING_MODEL,
  projectDefault: RUNNING_MODEL,
  fromNextTurn: false,
  out: null,
});

async function mount(page: Page): Promise<TaskServer> {
  const server: TaskServer = {
    inputs: [],
    stops: 0,
    stopReply: { status: 200, body: { ok: true, aborted: true, status: 'failed', sent: true } },
    modelPuts: [],
    pendingModelPuts: [],
    sessionModelPuts: [],
  };
  let taskModel = taskModelOf(null);
  let pendingTaskModel = taskModelOf(null);
  let sessionModel = taskModelOf(null);
  await mockLive(
    page,
    { threads: [THREAD], messages: [], todos: [TASK, PENDING_TASK] },
    (path, route, json) => {
    const method = route.request().method();
    if (path === `/api/oar/sessions/${SESSION}/records`) return json(sessionRecordsBody(SESSION, RECORDS, route));
    if (path === `/api/oar/sessions/${SESSION}/input` && method === 'POST') {
      server.inputs.push(route.request().postDataJSON() as { text: string });
      return json({ ok: true });
    }
    if (path === `/api/oar/sessions/${SESSION}/stop` && method === 'POST') {
      server.stops += 1;
      return json(server.stopReply.body, server.stopReply.status);
    }
    if (path === `/api/todos/${TASK.id}/model`) {
      if (method === 'PUT') {
        const body = route.request().postDataJSON() as {
          model: { provider: string; modelId: string } | null;
        };
        server.modelPuts.push(body);
        taskModel = taskModelOf(
          body.model === null ? null : { provider: body.model.provider, modelId: body.model.modelId },
        );
      }
      return json(taskModel);
    }
    if (path === `/api/todos/${PENDING_TASK.id}/model`) {
      if (method === 'PUT') {
        const body = route.request().postDataJSON() as {
          model: { provider: string; modelId: string } | null;
        };
        server.pendingModelPuts.push(body);
        pendingTaskModel = taskModelOf(
          body.model === null ? null : { provider: body.model.provider, modelId: body.model.modelId },
        );
      }
      return json(pendingTaskModel);
    }
    if (path === `/api/oar/sessions/${SESSION}/model`) {
      if (method === 'PUT') {
        const body = route.request().postDataJSON() as {
          model: { provider: string; modelId: string } | null;
        };
        server.sessionModelPuts.push(body);
        sessionModel = taskModelOf(
          body.model === null ? null : { provider: body.model.provider, modelId: body.model.modelId },
        );
      }
      return json(sessionModel);
    }
    if (path === `/api/oar/sessions/${SESSION}`) {
      return json({
        session: {
          id: SESSION,
          teamId: 't1',
          kind: 'worker',
          status: 'active',
          runtime: 'pi',
          runtimeSessionId: 'rt-1',
          machineId: 'm-ready',
          runEpoch: 1,
          nextGlobalSeq: 10,
          epochCursors: {},
          checkpointEveryRecords: 50,
          disposeAfterIdleMs: null,
          createdAt: at,
          updatedAt: at,
          closedAt: null,
        },
      });
    }
    if (path === '/api/uploads/grant' && method === 'POST')
      return json({ uploadUrl: '/api/uploads', grant: 'grant-1', key: 't1/att-1.png', attachmentId: 'att-1' });
    if (path === '/api/uploads/upload' && method === 'POST') return json({ id: 'att-1', key: 't1/att-1.png', sizeBytes: 1 });
    if (path === '/api/teams/t1/model-sources') return json({ sources: SOURCES });
    if (path === '/api/teams/t1/providers')
      return json({ presets: [], providers: [teamProvider(RUNNING_MODEL.provider, 'Anthropic Ultra')] });
    if (path === '/api/teams/t1/top-models')
      return json({
        models: [
          { ...RUNNING_MODEL, thinkingLevel: null },
          { ...OTHER_MODEL, thinkingLevel: null },
        ],
        updatedAt: 1,
      });
    if (path === '/api/teams/t1/chief')
      return json({
        chief: {
          id: 'chief-u1-t1',
          userId: 'u1',
          teamId: 't1',
          agent: { agentId: AGENT.id },
          lastTurnAt: null,
          createdAt: 0,
          tz: null,
        },
        agentActor: AGENT,
        context: { tokens: 40_000, contextWindow: 200_000 },
        conversationModel: {
          choice: null,
          next: RUNNING_MODEL,
          projectDefault: RUNNING_MODEL,
          fromNextTurn: false,
          out: null,
        },
        watches: [],
        wakes: [],
      });
    return undefined;
  });
  return server;
}

const taskBlock = (page: Page) =>
  page.getByTestId('task-stream-panel').getByTestId('chief-composer-block');
const coordinatorBlock = (page: Page) =>
  page
    .getByTestId('chief-composer-block')
    .filter({ hasNot: page.getByTestId('task-stream-panel') })
    .first();

interface Controls {
  plus: number;
  meter: number;
  send: number;
  menu: { rows: string[]; disabled: string[]; meter: boolean } | null;
}

/** The composer's visible controls, and the rows of its + menu by test id or leading word, and which are disabled. */
async function controlsOf(page: Page, block: Locator): Promise<Controls> {
  await expect(block.getByTestId('chief-composer-input')).toBeVisible();
  const count = (id: string) => block.locator(`[data-testid="${id}"]:visible`).count();
  const plus = await count('composer-plus');
  let menu: Controls['menu'] = null;
  if (plus > 0) {
    await block.getByTestId('composer-plus').click();
    const opened = page.getByRole('menu', { name: '更多' });
    await expect(opened).toBeVisible();
    const items = await opened.getByRole('menuitem').evaluateAll((nodes) =>
      nodes.map((item) => ({
        name: item.getAttribute('data-testid') ?? (item.textContent ?? '').slice(0, 4),
        disabled: item.hasAttribute('data-disabled'),
      })),
    );
    menu = {
      rows: items.map((item) => item.name),
      disabled: items.filter((item) => item.disabled).map((item) => item.name),
      meter: (await opened.getByTestId('composer-context-meter').count()) === 1,
    };
    await page.keyboard.press('Escape');
    await expect(opened).toHaveCount(0);
  }
  return {
    plus,
    meter: await count('composer-context-meter'),
    send: await count('chief-composer-send'),
    stop: await count('chief-composer-stop'),
    menu,
  };
}

async function openTask(page: Page) {
  await page.goto(`/app?pane=tasks&task=${TASK.id}`);
  await expect(page.getByText('在看计数逻辑。')).toBeVisible();
}

test('at desktop width a task composer offers the Coordinator composer controls and sends attachments to the task', async ({
  page,
}) => {
  const server = await mount(page);
  await openTask(page);
  const coordinator = await controlsOf(page, coordinatorBlock(page));
  expect(coordinator).toEqual({
    plus: 1,
    meter: 1,
    send: 1,
    stop: 0,
    menu: { rows: ['添加附件'], disabled: [], meter: false },
  });
  expect(await controlsOf(page, taskBlock(page))).toEqual({
    ...coordinator,
    send: 0,
    stop: 1,
  });

  const task = taskBlock(page);
  await task.getByTestId('composer-context-meter').click();
  await expect(page.getByTestId('context-panel-reading')).toHaveText('5.4K / 128K');
  await page.keyboard.press('Escape');

  // A pasted image uploads like the Coordinator's and reaches the worker as an attachment token in the follow-up.
  const input = task.getByTestId('chief-composer-input');
  await input.evaluate((node) => {
    const data = new DataTransfer();
    data.items.add(new File(['x'], 'shot.png', { type: 'image/png' }));
    node.dispatchEvent(
      new ClipboardEvent('paste', { clipboardData: data, bubbles: true, cancelable: true }),
    );
  });
  await expect(page.getByText('任务暂不支持附件')).toHaveCount(0);
  await input.click();
  await input.pressSequentially('看这张截图');
  await expect(task.getByTestId('chief-composer-send')).toBeEnabled();
  await input.press('Enter');
  await expect.poll(() => server.inputs.length).toBe(1);
  expect(server.inputs[0]?.text).toContain('](attachment:t1/att-1.png)');
  expect(server.inputs[0]?.text).toContain('看这张截图');
});

test('at desktop width the task head picks the task model through the task route', async ({ page }) => {
  const server = await mount(page);
  await openTask(page);
  const view = page.getByTestId('task-stream-view');
  const chip = view.getByTestId('composer-model-chip');
  await expect(chip).toHaveAccessibleName('这个对话的模型：Claude Sonnet 5.5');
  await expect(chip).toContainText('Claude Sonnet 5.5');
  await expect(chip.locator('svg.lucide-chevrons-up-down')).toHaveCount(1);
  await chip.hover();
  await expect(page.locator('[data-slot="tooltip-content"]')).toHaveText('这个对话的模型：Claude Sonnet 5.5');
  expect((await page.getByTestId('task-stream-title').boundingBox())?.width ?? 0).toBeGreaterThan(120);
  await chip.click();
  const picker = page.getByTestId('composer-model-picker');
  await expect(picker).toBeVisible();
  await picker.getByTestId('model-option').filter({ hasText: 'Claude Opus 5' }).click();
  await expect(picker).toHaveCount(0);
  await expect.poll(() => server.modelPuts.length).toBe(1);
  expect(server.modelPuts[0]).toMatchObject({ model: OTHER_MODEL });
  await expect(chip).toHaveAccessibleName('这个对话的模型：Claude Opus 5');
  await expect(chip).toContainText('Claude Opus 5');
});

test('a pending task without a session allows specifying a model on desktop and mobile', async ({
  page,
}) => {
  const server = await mount(page);
  await page.goto(`/app?pane=tasks&task=${PENDING_TASK.id}`);
  const view = page.getByTestId('task-stream-view');
  const chip = view.getByTestId('composer-model-chip');
  await expect(chip).toBeVisible();
  await expect(chip).toContainText('Claude Sonnet 5.5');
  await chip.click();
  const picker = page.getByTestId('composer-model-picker');
  await expect(picker).toBeVisible();
  await picker.getByTestId('model-option').filter({ hasText: 'Claude Opus 5' }).click();
  await expect.poll(() => server.pendingModelPuts.length).toBe(1);
  expect(server.pendingModelPuts[0]).toMatchObject({ model: OTHER_MODEL });
  await expect(chip).toContainText('Claude Opus 5');

  await page.setViewportSize({ width: 390, height: 844 });
  await expect(chip).toBeVisible();
  await chip.click();
  const sheet = page.getByTestId('composer-model-picker');
  await expect(sheet).toBeVisible();
  await sheet.getByTestId('model-follow').click();
  await expect.poll(() => server.pendingModelPuts.length).toBe(2);
  expect(server.pendingModelPuts[1]).toMatchObject({ model: null });
});

test('full-page worker stream view allows switching model through the session model route', async ({
  page,
}) => {
  const server = await mount(page);
  await page.goto(`/oar/sessions/${SESSION}`);
  await expect(page.getByText('在看计数逻辑。')).toBeVisible();
  const chip = page.getByTestId('composer-model-chip');
  await expect(chip).toBeVisible();
  await expect(chip).toContainText('Claude Sonnet 5.5');
  await chip.click();
  const picker = page.getByTestId('composer-model-picker');
  await expect(picker).toBeVisible();
  await picker.getByTestId('model-option').filter({ hasText: 'Claude Opus 5' }).click();
  await expect.poll(() => server.sessionModelPuts.length).toBe(1);
  expect(server.sessionModelPuts[0]).toMatchObject({ model: OTHER_MODEL });
  await expect(chip).toContainText('Claude Opus 5');
});

test('editing favourite models from the task head picker leaves the picker for Settings', async ({
  page,
}) => {
  await mount(page);
  await openTask(page);
  await page.getByTestId('task-stream-view').getByTestId('composer-model-chip').click();
  const picker = page.getByTestId('composer-model-picker');
  await picker.getByTestId('composer-model-edit-favorites').click();
  await expect(page).toHaveURL(/\/app\/settings\/routing#frequent-models$/);
  await expect(picker).toHaveCount(0);
});

test('Esc stops the task turn through the stop route, and the turn settles on the server record', async ({ page }) => {
  const server = await mount(page);
  await openTask(page);
  const task = taskBlock(page);
  await expect(task).toHaveAttribute('data-turn', 'active');
  await task.getByTestId('chief-composer-input').press('Escape');
  await expect.poll(() => server.stops).toBe(1);
  await expect(page.getByText('任务暂不支持停止当前回复')).toHaveCount(0);

  // The server records the abort on the session; the stream delivers it and the turn ends.
  await page.evaluate(
    ({ session, aborted }) => {
      const source = window.__es.find((entry) => entry.url.includes(`/api/oar/sessions/${session}/events`));
      source?.emit({ type: 'records', sessionId: session, records: [aborted] });
    },
    { session: SESSION, aborted: record(6, 'lifecycle', { event: 'turn_aborted', reason: 'owner_abort' }) },
  );
  await expect(page.getByTestId('task-stream-status')).toHaveAttribute('data-status', 'cancelled');
  await expect(task).toHaveAttribute('data-turn', 'idle');
});

test('a stop that stopped nothing says what the turn is doing, and a failed stop says so', async ({ page }) => {
  const server = await mount(page);
  await openTask(page);
  const input = taskBlock(page).getByTestId('chief-composer-input');

  server.stopReply = { status: 200, body: { ok: true, aborted: false, status: 'completed' } };
  await input.press('Escape');
  await expect(page.getByText('这次运行已结束')).toBeVisible();

  server.stopReply = { status: 200, body: { ok: true, aborted: false, status: 'stopping' } };
  await input.press('Escape');
  await expect(page.getByText('正在停止')).toBeVisible();

  server.stopReply = { status: 500, body: { error: 'boom' } };
  await input.press('Escape');
  await expect(page.getByText('停止失败，请重试。')).toBeVisible();
  expect(server.stops).toBe(3);
});

test('at phone width a task composer offers the Coordinator composer controls, its model row included', async ({
  page,
}) => {
  await page.setViewportSize({ width: 390, height: 844 });
  const server = await mount(page);
  await page.goto('/app');
  const coordinator = await controlsOf(page, coordinatorBlock(page));
  expect(coordinator).toEqual({
    plus: 1,
    meter: 0,
    send: 1,
    stop: 0,
    menu: { rows: ['添加附件', 'composer-model-row'], disabled: [], meter: true },
  });

  await openTask(page);
  const task = taskBlock(page);
  expect(await controlsOf(page, task)).toEqual({
    ...coordinator,
    send: 0,
    stop: 1,
  });

  await task.getByTestId('composer-plus').click();
  await page.getByRole('menu', { name: '更多' }).getByTestId('composer-model-row').click();
  const picker = page.getByTestId('composer-model-picker');
  await expect(picker).toBeVisible();
  await picker.getByTestId('model-option').filter({ hasText: 'Claude Opus 5' }).click();
  await expect.poll(() => server.modelPuts.length).toBe(1);
  expect(server.modelPuts[0]).toMatchObject({ model: OTHER_MODEL });
});
