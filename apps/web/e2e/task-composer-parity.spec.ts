import { expect, type Locator, type Page, test } from '@playwright/test';
import { AGENT, mockLive, PROJECT, TASK, THREAD } from './chief-home-mock';

// A task's conversation in the drawer and the Coordinator's conversation share one composer: the same + menu, context
// meter, model row, @ mentions and Esc, fed by the task's own stream (its `model` lifecycle record and `usage`
// context). What the server cannot do for a task yet stays on screen, disabled, and says why.

const SESSION = TASK.latestBuildId;
const RUNNING_MODEL = { provider: 'anthropic-ultra', modelId: 'claude-sonnet-5-5' };
const SOURCES = [
  {
    runtime: 'pi',
    provider: RUNNING_MODEL.provider,
    providerLabel: 'Anthropic Ultra',
    installed: true,
    models: [{ id: RUNNING_MODEL.modelId, name: 'Claude Sonnet 5.5' }],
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

async function mount(page: Page) {
  await mockLive(page, { threads: [THREAD], messages: [] }, (path, _route, json) => {
    if (path === `/api/oar/sessions/${SESSION}/records`)
      return json({
        sessionId: SESSION,
        records: RECORDS,
        checkpoint: null,
        latestGlobalSeq: RECORDS.length,
        nextBeforeSeq: null,
      });
    if (path === '/api/teams/t1/model-sources') return json({ sources: SOURCES });
    if (path === '/api/teams/t1/top-models')
      return json({ models: [{ ...RUNNING_MODEL, thinkingLevel: null }], updatedAt: 1 });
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
  menu: { rows: string[]; meter: boolean } | null;
}

/** The composer's visible controls, and the rows of its + menu by test id or leading word. */
async function controlsOf(page: Page, block: Locator): Promise<Controls> {
  await expect(block.getByTestId('chief-composer-input')).toBeVisible();
  const count = (id: string) => block.locator(`[data-testid="${id}"]:visible`).count();
  const plus = await count('composer-plus');
  let menu: Controls['menu'] = null;
  if (plus > 0) {
    await block.getByTestId('composer-plus').click();
    const opened = page.getByRole('menu', { name: '更多' });
    await expect(opened).toBeVisible();
    const rows = await opened
      .getByRole('menuitem')
      .evaluateAll((items) =>
        items.map((item) => item.getAttribute('data-testid') ?? (item.textContent ?? '').slice(0, 4)),
      );
    menu = { rows, meter: (await opened.getByTestId('composer-context-meter').count()) === 1 };
    await page.keyboard.press('Escape');
    await expect(opened).toHaveCount(0);
  }
  return {
    plus,
    meter: await count('composer-context-meter'),
    send: await count('chief-composer-send'),
    menu,
  };
}

test('at desktop width a task composer offers the Coordinator composer controls, fed by the task', async ({
  page,
}) => {
  await mount(page);
  await page.goto(`/app?pane=tasks&task=${TASK.id}`);
  await expect(page.getByText('在看计数逻辑。')).toBeVisible();
  const coordinator = await controlsOf(page, coordinatorBlock(page));
  expect(coordinator).toEqual({
    plus: 1,
    meter: 1,
    send: 1,
    menu: { rows: ['添加附件'], meter: false },
  });
  expect(await controlsOf(page, taskBlock(page))).toEqual(coordinator);

  const task = taskBlock(page);
  await task.getByTestId('composer-context-meter').click();
  await expect(page.getByTestId('context-panel-reading')).toHaveText('5.4K / 128K');
  await page.keyboard.press('Escape');

  await task.getByTestId('composer-plus').click();
  const attach = page
    .getByRole('menu', { name: '更多' })
    .getByRole('menuitem', { name: /添加附件/ });
  await expect(attach).toHaveAttribute('data-disabled', '');
  await expect(attach).toContainText('任务暂不支持附件');
  await page.keyboard.press('Escape');

  const chip = page.getByTestId('task-stream-view').getByTestId('composer-model-chip');
  await expect(chip).toHaveAttribute('aria-label', '这个对话的模型：Claude Sonnet 5.5');
  expect((await page.getByTestId('task-stream-title').boundingBox())?.width ?? 0).toBeGreaterThan(120);
  await expect(page.getByTestId('side-panel-head').getByRole('button', { name: '关闭' })).toBeInViewport();
  await chip.click();
  const picker = page.getByTestId('composer-model-picker');
  await expect(picker.getByTestId('composer-model-footnote')).toHaveText('任务的模型暂不支持更换');
  await expect(picker.getByTestId('composer-model-follow')).toHaveAttribute('aria-disabled', 'true');
  await expect(picker.getByTestId('composer-model-option')).toHaveAttribute('aria-disabled', 'true');
  await page.keyboard.press('Escape');
  await expect(picker).toHaveCount(0);

  const input = task.getByTestId('chief-composer-input');
  await input.click();
  await input.pressSequentially('@');
  await expect(task.locator('.mention-inline-row', { hasText: PROJECT.name })).toBeVisible();
  await page.keyboard.press('Backspace');

  await input.evaluate((node) => {
    const data = new DataTransfer();
    data.items.add(new File(['x'], 'shot.png', { type: 'image/png' }));
    node.dispatchEvent(
      new ClipboardEvent('paste', { clipboardData: data, bubbles: true, cancelable: true }),
    );
  });
  await expect(page.getByText('任务暂不支持附件', { exact: true })).toBeVisible();

  await input.press('Escape');
  await expect(page.getByText('任务暂不支持停止当前回复')).toBeVisible();
  await expect(page.getByTestId('task-stream-view')).toBeVisible();
});

test('at phone width a task composer offers the Coordinator composer controls, its model row naming the task model', async ({
  page,
}) => {
  await page.setViewportSize({ width: 390, height: 844 });
  await mount(page);
  await page.goto('/app');
  const coordinator = await controlsOf(page, coordinatorBlock(page));
  expect(coordinator).toEqual({
    plus: 1,
    meter: 0,
    send: 1,
    menu: { rows: ['添加附件', 'composer-model-row'], meter: true },
  });

  await page.goto(`/app?pane=tasks&task=${TASK.id}`);
  await expect(page.getByText('在看计数逻辑。')).toBeVisible();
  expect(await controlsOf(page, taskBlock(page))).toEqual(coordinator);

  await taskBlock(page).getByTestId('composer-plus').click();
  const row = page.getByTestId('composer-model-row');
  await expect(row).toContainText('Claude Sonnet 5.5');
  await row.click();
  const sheet = page.getByTestId('composer-model-picker');
  await expect(sheet).toBeVisible();
  await expect(sheet.getByTestId('composer-model-footnote')).toHaveText('任务的模型暂不支持更换');
  await expect(sheet.getByTestId('composer-model-follow')).toHaveAttribute('aria-disabled', 'true');
});
