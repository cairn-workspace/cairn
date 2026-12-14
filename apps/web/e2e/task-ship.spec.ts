import { expect, type Page, test } from '@playwright/test';
import { mockLive, PROJECT, TASK, taskEntry, THREAD } from './chief-home-mock';

// 「合并」 on a finished task (s133, Amp's Ship): the task's changes sit above its composer with 「合并」 as their action.
// Pressing it calls `POST /api/oar/sessions/:id/ship`; the task's `ship` arrives on its todo through the team stream and
// the same place shows shipping, shipped (or the PR it fell back to) and failed; a 409 says its reason in plain words.

const SESSION = TASK.latestBuildId;
const BRANCH = `cairn/task-${SESSION}`;
const HEAD = '3f9c2ab71d04e6b5c8a9f0e1d2c3b4a5f6e7d8c9';
const SHIPPED_SHA = '8d41c0e9a2b3c4d5e6f708192a3b4c5d6e7f8091';
const FILES = ['apps/web/src/board/column-count.ts', 'apps/web/src/board/drag-end.ts', 'apps/web/test/column-count.test.ts'];
const at = Date.now() - 600_000;

const record = (globalSeq: number, kind: string, payload: Record<string, unknown>, runEpoch = 1) => ({
  sessionId: SESSION,
  runEpoch,
  oarSeq: globalSeq,
  globalSeq,
  at: at + globalSeq * 1000,
  kind,
  payload: { agentPath: [], ...payload },
});

const receiptRecord = (globalSeq: number, receipt: Record<string, unknown>, runEpoch = 1) =>
  record(
    globalSeq,
    'tool',
    {
      type: 'git_receipt',
      name: 'git_receipt',
      title: 'Git receipt',
      stage: 'ended',
      result: 'ok',
      output: { branch: BRANCH, headSha: HEAD, ahead: 2, files: FILES, pushed: true, reason: null, ...receipt },
      text: `Git receipt: branch=${BRANCH}`,
    },
    runEpoch,
  );

const FINISHED_RECORDS = [
  record(1, 'user', { text: '修复看板拖拽后计数不刷新' }),
  record(2, 'assistant', { text: '已修复：拖拽结束后重新计算两列的计数。', messageId: 'reply-1' }),
  receiptRecord(3, {}),
  record(4, 'lifecycle', { event: 'turn_ended' }),
];

const GITHUB_PROJECT = { ...PROJECT, repoKind: 'github', githubRepo: 'acme/board', repoName: 'acme/board', baseBranch: 'main' };
const FINISHED = { ...TASK, phase: 'done', oarSessionId: SESSION };

interface ShipServer {
  posts: number;
  reply: { status: number; body: unknown };
  patches: unknown[];
}

async function mount(
  page: Page,
  options: { records?: unknown[]; project?: Record<string, unknown>; todo?: Record<string, unknown> } = {},
): Promise<ShipServer> {
  const server: ShipServer = { posts: 0, reply: { status: 202, body: { shipId: 'ship_1' } }, patches: [] };
  const records = options.records ?? FINISHED_RECORDS;
  const project = { ...(options.project ?? GITHUB_PROJECT) };
  await mockLive(page, { threads: [THREAD], messages: [], todos: [options.todo ?? FINISHED], projects: [project] }, (path, route, json) => {
    const method = route.request().method();
    if (path === `/api/oar/sessions/${SESSION}/records`)
      return json({ sessionId: SESSION, records, checkpoint: null, latestGlobalSeq: records.length, nextBeforeSeq: null });
    if (path === `/api/oar/sessions/${SESSION}/ship` && method === 'POST') {
      server.posts += 1;
      return json(server.reply.body, server.reply.status);
    }
    if (path === `/api/projects/${project.id}` && method === 'PATCH') {
      const body = route.request().postDataJSON() as Record<string, unknown>;
      server.patches.push(body);
      Object.assign(project, body);
      return json(project);
    }
    if (path === `/api/projects/${project.id}/branches`) return json({ defaultBranch: 'main', branches: [{ name: 'main' }] });
    return undefined;
  });
  return server;
}

async function openTask(page: Page) {
  await page.goto(`/app?pane=tasks&task=${TASK.id}&changesUi=before`);
  await expect(page.getByTestId('task-stream-panel').getByText('修复看板拖拽后计数不刷新')).toBeVisible();
}

async function emitTodo(page: Page, todo: Record<string, unknown>) {
  await page.evaluate((doc) => {
    const stream = window.__es.find((entry) => entry.url.includes('/api/teams/t1/stream'));
    if (stream === undefined) throw new Error('team stream did not connect');
    stream.emit({ type: 'todo', v: doc.v, doc });
  }, taskEntry(todo) as Record<string, unknown> & { v: number });
}

const ship = (page: Page) => page.getByTestId('task-ship');
const shipButton = (page: Page) => ship(page).getByTestId('task-ship-button');

test('a finished task offers 合并 with its changes, and its ship shows shipping, then shipped with the short SHA', async ({ page }) => {
  const server = await mount(page);
  await openTask(page);
  await expect(ship(page)).toHaveAttribute('data-state', 'ready');
  await expect(ship(page).getByTestId('task-ship-summary')).toHaveText('3 个文件 · 合并到 main');
  // The receipt is the changes above the composer now, not a 「调用了 git_receipt」 step in the conversation.
  await expect(page.getByTestId('task-stream-panel').getByText('git_receipt')).toHaveCount(0);
  await ship(page).getByTestId('task-ship-files').click();
  await expect(ship(page).getByTestId('task-ship-file')).toHaveCount(3);

  await shipButton(page).click();
  await expect(shipButton(page)).toHaveText('正在合并');
  await expect(shipButton(page)).toHaveAttribute('aria-disabled', 'true');
  await shipButton(page).click({ force: true });
  await expect.poll(() => server.posts).toBe(1);

  await emitTodo(page, { ...FINISHED, phase: 'building', v: 2, ship: { state: 'shipping', target: 'main', at: Date.now() } });
  await expect(ship(page)).toHaveAttribute('data-state', 'shipping');
  await expect(shipButton(page)).toHaveText('正在合并');
  await shipButton(page).click({ force: true });
  expect(server.posts).toBe(1);

  await emitTodo(page, {
    ...FINISHED,
    v: 3,
    ship: { state: 'shipped', target: 'main', headSha: SHIPPED_SHA, at: Date.now() },
  });
  await expect(ship(page)).toHaveAttribute('data-state', 'shipped');
  await expect(ship(page).getByTestId('task-ship-summary')).toHaveText('已合并到 main · 8d41c0e');
  await expect(shipButton(page)).toHaveCount(0);
});

test('a later turn that adds no commits keeps 已合并, without 合并 again', async ({ page }) => {
  const shipped = { state: 'shipped', target: 'main', headSha: SHIPPED_SHA, at: at + 7_000 };
  await mount(page, {
    todo: { ...FINISHED, ship: shipped },
    records: [
      ...FINISHED_RECORDS,
      record(5, 'user', { text: 'Ship the changes.', clientMessageId: 'ship-ship_1' }, 2),
      receiptRecord(6, { headSha: SHIPPED_SHA, ship: shipped }, 2),
      record(7, 'lifecycle', { event: 'turn_ended' }, 2),
      record(8, 'user', { text: '只回复 ok', clientMessageId: 'cm-2' }, 3),
      record(9, 'assistant', { text: 'ok', messageId: 'reply-3' }, 3),
      // the runner's receipt still counts the commit against the task's original base
      receiptRecord(10, { headSha: SHIPPED_SHA, ahead: 1 }, 3),
      record(11, 'lifecycle', { event: 'turn_ended' }, 3),
    ],
  });
  await openTask(page);
  await expect(page.getByText('ok', { exact: true })).toBeVisible();
  await expect(ship(page)).toHaveAttribute('data-state', 'shipped');
  await expect(ship(page).getByTestId('task-ship-button')).toHaveCount(0);
});

test('a ship that fell back to a pull request links the PR and says why', async ({ page }) => {
  await mount(page, {
    todo: {
      ...FINISHED,
      ship: {
        state: 'shipped',
        target: BRANCH,
        headSha: HEAD,
        prUrl: 'https://github.com/acme/board/pull/42',
        reason: '分支 main 开启了分支保护，拒绝直接合并。',
        at: Date.now(),
      },
    },
  });
  await openTask(page);
  await expect(ship(page)).toHaveAttribute('data-state', 'pull-request');
  const link = ship(page).getByRole('link', { name: 'PR #42' });
  await expect(link).toHaveAttribute('href', 'https://github.com/acme/board/pull/42');
  await expect(ship(page).getByTestId('task-ship-reason')).toHaveText('分支 main 开启了分支保护，拒绝直接合并。');
});

test('the ship turn reads as 开始合并, not as a message the owner wrote', async ({ page }) => {
  const prompt = 'Ship the changes on branch cairn/task-x into main: commit, rebase onto origin/main, rerun the tests.';
  await mount(page, {
    todo: { ...FINISHED, ship: { state: 'shipped', target: BRANCH, headSha: HEAD, at: Date.now() } },
    records: [
      ...FINISHED_RECORDS,
      record(5, 'user', { text: prompt, clientMessageId: 'ship-ship_1' }, 1),
      // the resumed runtime records its own prompt of the instruction, then echoes it
      record(6, 'user', { requestId: 'r-ship', control: 'prompt', input: prompt }, 2),
      record(7, 'user', { event: 'user_message', frameType: 'message_start', input: prompt, evidence: 'acknowledged' }, 2),
      record(8, 'assistant', { text: '已推送到 main。', messageId: 'reply-2' }, 2),
      record(9, 'lifecycle', { event: 'turn_ended' }, 2),
    ],
  });
  await openTask(page);
  await expect(page.getByText('已推送到 main。')).toBeVisible();
  await expect(page.getByText(prompt)).toHaveCount(0);
  await expect(page.getByTestId('chief-note').filter({ hasText: '开始合并' })).toBeVisible();
});

test('a failed ship says why in plain words and 重试 ships again', async ({ page }) => {
  const server = await mount(page, {
    todo: {
      ...FINISHED,
      ship: { state: 'failed', target: 'main', reason: '本地仓库工作区存在未提交改动，已拒绝合并以保护当前工作区。', at: Date.now() },
    },
  });
  await openTask(page);
  await expect(ship(page)).toHaveAttribute('data-state', 'failed');
  await expect(ship(page).getByTestId('task-ship-summary')).toHaveText('未能合并到 main');
  await expect(ship(page).getByTestId('task-ship-reason')).toHaveText('本地仓库工作区存在未提交改动，已拒绝合并以保护当前工作区。');
  await expect(shipButton(page)).toHaveText('重试');
  await shipButton(page).click();
  await expect.poll(() => server.posts).toBe(1);
});

const REASONS: [string, string][] = [
  ['not-a-project-task', '这个任务不属于带仓库的项目，无法合并'],
  ['no-git-workspace', '这个任务的 Git 工作区已不存在，无法合并'],
  ['nothing-to-ship', '暂无需要合并的改动'],
  ['already-shipping', '这个任务已在合并中'],
  ['session-running', '任务运行结束后才能合并'],
];

for (const [reason, words] of REASONS)
  test(`a refused ship (${reason}) says why in plain words`, async ({ page }) => {
    const server = await mount(page);
    server.reply = { status: 409, body: { error: 'conflict', reason } };
    await openTask(page);
    await shipButton(page).click();
    await expect(ship(page).getByTestId('task-ship-summary')).toHaveText(words);
    expect(server.posts).toBe(1);
  });

test('合并 waits, with the reason on hover, while the task runs again', async ({ page }) => {
  const server = await mount(page, {
    records: [...FINISHED_RECORDS, record(5, 'user', { text: '空列提示也改一下' }, 2), record(6, 'lifecycle', { event: 'control_accepted' }, 2)],
  });
  await openTask(page);
  await expect(shipButton(page)).toHaveAttribute('aria-disabled', 'true');
  await shipButton(page).hover();
  await expect(page.locator('[data-slot="tooltip-content"]')).toHaveText('任务运行结束后才能合并');
  await shipButton(page).click({ force: true });
  expect(server.posts).toBe(0);
});

test('合并 is absent when the task left nothing to ship', async ({ page }) => {
  await mount(page, {
    records: [
      FINISHED_RECORDS[0],
      FINISHED_RECORDS[1],
      receiptRecord(3, { ahead: 0, files: [], pushed: false, reason: 'no_changes' }),
      FINISHED_RECORDS[3],
    ],
  });
  await openTask(page);
  await expect(page.getByText('已修复：拖拽结束后重新计算两列的计数。')).toBeVisible();
  await expect(ship(page)).toHaveCount(0);
});

test('合并 is absent on a task whose project has no repository', async ({ page }) => {
  await mount(page, { project: PROJECT });
  await openTask(page);
  await expect(page.getByText('已修复：拖拽结束后重新计算两列的计数。')).toBeVisible();
  await expect(ship(page)).toHaveCount(0);
});

test('a project sets its 合并方式, sent as written, and clearing it returns to the default', async ({ page }) => {
  const server = await mount(page);
  await page.goto(`/app/project/${GITHUB_PROJECT.id}/settings`);
  const field = page.getByTestId('project-ship-instruction');
  await expect(field).toHaveAttribute('placeholder', /^留空时按默认方式：提交改动/);
  await field.fill('推送到 shipped/<任务分支>，不要合并到 main。');
  await field.blur();
  await expect.poll(() => server.patches).toEqual([{ shipInstruction: '推送到 shipped/<任务分支>，不要合并到 main。' }]);
  await field.fill('');
  await field.blur();
  await expect.poll(() => server.patches.length).toBe(2);
  expect(server.patches[1]).toEqual({ shipInstruction: null });
});
