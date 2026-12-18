import { expect, type Page, test } from '@playwright/test';
import { mockLive, PROJECT, type SessionRecord, sessionRecordsBody, TASK, taskEntry, THREAD } from './chief-home-mock';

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
const HEAD_MODEL = { provider: 'anthropic-ultra', modelId: 'claude-sonnet-5-5' };

interface ShipServer {
  posts: number;
  reply: { status: number; body: unknown };
  patches: unknown[];
}

async function mount(
  page: Page,
  options: {
    records?: SessionRecord[];
    project?: Record<string, unknown>;
    todo?: Record<string, unknown>;
    model?: boolean;
  } = {},
): Promise<ShipServer> {
  const server: ShipServer = { posts: 0, reply: { status: 202, body: { shipId: 'ship_1' } }, patches: [] };
  const records = options.records ?? FINISHED_RECORDS;
  const project = { ...(options.project ?? GITHUB_PROJECT) };
  await mockLive(page, { threads: [THREAD], messages: [], todos: [options.todo ?? FINISHED], projects: [project] }, (path, route, json) => {
    const method = route.request().method();
    if (path === `/api/oar/sessions/${SESSION}/records`) return json(sessionRecordsBody(SESSION, records, route));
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
    if (options.model === true && path === `/api/todos/${TASK.id}/model`) {
      return json({ choice: null, next: HEAD_MODEL, projectDefault: HEAD_MODEL, fromNextTurn: false, out: null });
    }
    if (options.model === true && path === '/api/teams/t1/model-sources') {
      const models = [{ id: HEAD_MODEL.modelId, name: 'Claude Sonnet 5.5' }];
      return json({ sources: [{ runtime: 'pi', provider: HEAD_MODEL.provider, providerLabel: 'Anthropic Ultra', installed: true, models }] });
    }
    return undefined;
  });
  return server;
}

async function openTask(page: Page) {
  await page.goto(`/app?pane=tasks&task=${TASK.id}`);
  await expect(page.getByTestId('task-stream-panel').getByText('修复看板拖拽后计数不刷新')).toBeVisible();
}

async function emitTodo(page: Page, todo: Record<string, unknown>) {
  await page.evaluate((doc) => {
    const stream = window.__es.find((entry) => entry.url.includes('/api/teams/t1/stream'));
    if (stream === undefined) throw new Error('team stream did not connect');
    stream.emit({ type: 'todo', v: doc.v, doc });
  }, taskEntry(todo) as Record<string, unknown> & { v: number });
}

const changesToggle = (page: Page) => page.getByTestId('task-changes-toggle');
const changesPanel = (page: Page) => page.getByTestId('task-changes-panel');

test('a waiting_merge task shows 待合并 in header, read-only changes in panel, and settles to 已合并到 main', async ({ page }) => {
  await mount(page, { todo: { ...FINISHED, phase: 'waiting_merge' } });
  await openTask(page);
  await expect(page.getByTestId('task-ship')).toHaveCount(0);
  await expect(page.getByTestId('task-stream-status')).toContainText('待合并');
  await expect(page.getByTestId('task-stream-panel').getByText('git_receipt')).toHaveCount(0);
  await changesToggle(page).click();
  await expect(changesPanel(page)).toHaveAttribute('data-state', 'ready');
  await expect(changesPanel(page).getByTestId('task-changes-status')).toHaveText('3 个改动文件 · 待合并');
  await expect(changesPanel(page).getByTestId('task-changes-file-row')).toHaveCount(3);

  await emitTodo(page, { ...FINISHED, phase: 'building', v: 2, ship: { state: 'shipping', target: 'main', at: Date.now() } });
  await expect(changesPanel(page)).toHaveAttribute('data-state', 'shipping');
  await expect(changesPanel(page).getByTestId('task-changes-status')).toHaveText('正在合并到 main');

  await emitTodo(page, {
    ...FINISHED,
    phase: 'done',
    v: 3,
    ship: { state: 'shipped', target: 'main', headSha: SHIPPED_SHA, at: Date.now() },
  });
  await expect(page.getByTestId('task-stream-status')).toContainText('已完成');
  await expect(changesPanel(page)).toHaveAttribute('data-state', 'shipped');
  await expect(changesPanel(page).getByTestId('task-changes-status')).toHaveText('已合并到 main · 8d41c0e');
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
      receiptRecord(10, { headSha: SHIPPED_SHA, ahead: 1 }, 3),
      record(11, 'lifecycle', { event: 'turn_ended' }, 3),
    ],
  });
  await openTask(page);
  await expect(page.getByText('ok', { exact: true })).toBeVisible();
  await changesToggle(page).click();
  await expect(changesPanel(page)).toHaveAttribute('data-state', 'shipped');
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
  await changesToggle(page).click();
  await expect(changesPanel(page)).toHaveAttribute('data-state', 'pull-request');
  await expect(changesPanel(page).getByTestId('task-changes-status')).toHaveText('PR #42');
  const link = changesPanel(page).getByRole('link', { name: '打开 Pull Request' });
  await expect(link).toHaveAttribute('href', 'https://github.com/acme/board/pull/42');
  await expect(changesPanel(page).getByTestId('task-changes-pr')).toContainText('分支 main 开启了分支保护，拒绝直接合并。');
});

test('the ship turn reads as 开始合并, not as a message the owner wrote', async ({ page }) => {
  const prompt = 'Ship the changes on branch cairn/task-x into main: commit, rebase onto origin/main, rerun the tests.';
  await mount(page, {
    todo: { ...FINISHED, ship: { state: 'shipped', target: BRANCH, headSha: HEAD, at: Date.now() } },
    records: [
      ...FINISHED_RECORDS,
      record(5, 'user', { text: prompt, clientMessageId: 'ship-ship_1' }, 1),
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

test('a failed ship stays waiting_merge and explains why inside the changes panel', async ({ page }) => {
  await mount(page, {
    todo: {
      ...FINISHED,
      phase: 'waiting_merge',
      ship: { state: 'failed', target: 'main', reason: '本地仓库工作区存在未提交改动，已拒绝合并以保护当前工作区。', at: Date.now() },
    },
  });
  await openTask(page);
  await expect(page.getByTestId('task-stream-status')).toContainText('待合并');
  await changesToggle(page).click();
  await expect(changesPanel(page)).toHaveAttribute('data-state', 'failed');
  await expect(changesPanel(page).getByTestId('task-changes-status')).toHaveText('未能合并');
  await expect(changesPanel(page).getByTestId('task-changes-reason')).toContainText('本地仓库工作区存在未提交改动，已拒绝合并以保护当前工作区。');
});

test('a long task opens with an earlier turn’s changes and subagents, however much history came after them', async ({ page }) => {
  const later = Array.from({ length: 300 }, (_, n) =>
    n % 2 === 0
      ? record(n + 7, 'assistant', { text: `第 ${n} 步`, messageId: `step-${n}` }, 2)
      : record(n + 7, 'tool', { name: 'bash', callId: `bash-${n}`, stage: 'ended', result: 'ok' }, 2),
  );
  await mount(page, {
    todo: { ...FINISHED, phase: 'building' },
    records: [
      ...FINISHED_RECORDS,
      record(5, 'user', { text: '再把测试补上', clientMessageId: 'cm-2' }, 2),
      record(6, 'tool', { name: 'grep', callId: 'explore-1', stage: 'ended', agentPath: ['Explore'] }, 2),
      ...later,
    ],
  });
  await page.goto(`/app?pane=tasks&task=${TASK.id}`);
  await expect(page.getByTestId('task-stream-panel').getByText('第 298 步')).toBeVisible();

  await expect(changesToggle(page)).toHaveText('改动3');
  await expect(page.getByTestId('worker-helpers-pill')).toHaveText('内置子智能体 1');

  await page.evaluate(
    ({ session, receipt }) => {
      const source = window.__es.find((entry) => entry.url.includes(`/api/oar/sessions/${session}/events`));
      source?.emit({ type: 'records', sessionId: session, records: [receipt] });
    },
    { session: SESSION, receipt: receiptRecord(307, { files: [...FILES, 'apps/web/test/drag-end.test.ts'] }, 2) },
  );
  await expect(changesToggle(page)).toHaveText('改动4');
});

test('change toggle is absent when the task left nothing to ship', async ({ page }) => {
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
  await expect(changesToggle(page)).toHaveCount(0);
});

test('change toggle is absent on a task whose project has no repository', async ({ page }) => {
  await mount(page, { project: PROJECT });
  await openTask(page);
  await expect(page.getByText('已修复：拖拽结束后重新计算两列的计数。')).toBeVisible();
  await expect(changesToggle(page)).toHaveCount(0);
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

for (const locale of ['en', 'zh'] as const) {
  for (const size of [
    { name: '1440 desktop', width: 1440, height: 900, drawer: null, docked: true },
    { name: '390 phone', width: 390, height: 844, drawer: null, docked: false },
    { name: '1920 desktop, 350 px drawer', width: 1920, height: 1080, drawer: 350, docked: true },
    { name: '1024 tablet, 350 px drawer', width: 1024, height: 900, drawer: 350, docked: false },
  ]) {
    test(`the task drawer shows single-row head, whole status, composer typing room (${locale}, ${size.name})`, async ({
      page,
    }) => {
      await page.addInitScript(
        ([value, drawer]) => {
          localStorage.setItem('cairn-locale', value);
          if (drawer !== null) localStorage.setItem('cairn.side-panel-width', String(drawer));
        },
        [locale, size.drawer] as const,
      );
      await page.setViewportSize({ width: size.width, height: size.height });
      await mount(page, {
        todo: { ...FINISHED, phase: 'waiting_merge', title: 'tiny: math.js 新增 sub(a,b) 及测试' },
        model: true,
      });
      await openTask(page);
      await expect(changesToggle(page)).toBeVisible();
      const view = page.getByTestId('task-stream-view');
      const phone = size.width < 640;
      if (!phone) await expect(view.getByTestId('composer-model-chip')).toBeVisible();
      const status = view.getByTestId('task-stream-status');
      await expect(status).toHaveText(locale === 'en' ? 'To merge' : '待合并');
      const measured = await view.evaluate((root) => {
        const outside = (scope: Element | null, items: Iterable<Element>) => {
          if (scope === null) return ['scope missing'];
          const frame = scope.getBoundingClientRect();
          return [...items]
            .filter((el) => {
              const box = el.getBoundingClientRect();
              return box.width > 0 && (box.left < frame.left - 0.5 || box.right > frame.right + 0.5);
            })
            .map((el) => el.getAttribute('data-testid') ?? el.tagName.toLowerCase());
        };
        const head = root.querySelector('[data-testid="side-panel-head"]');
        const composer = root.querySelector('.chief-composer');
        const title = root.querySelector('[data-testid="task-stream-title"]');
        const status = root.querySelector('[data-testid="task-stream-status"]');
        const editor = root.querySelector('[data-testid="chief-composer-input"]');
        const chip = head?.querySelector('[data-testid="composer-model-chip"]') ?? null;
        return {
          viewWidth: root.getBoundingClientRect().width,
          headHeight: head?.getBoundingClientRect().height ?? 0,
          titleWidth: title?.getBoundingClientRect().width ?? 0,
          titleMidY: title ? title.getBoundingClientRect().top + title.getBoundingClientRect().height / 2 : 0,
          statusMidY: status ? status.getBoundingClientRect().top + status.getBoundingClientRect().height / 2 : 0,
          editorWidth: editor?.getBoundingClientRect().width ?? 0,
          clippedStatus: [status, ...(status?.querySelectorAll('*') ?? [])]
            .filter((el): el is Element => el !== null && el.scrollWidth > el.clientWidth + 0.5)
            .map((el) => el.tagName.toLowerCase()),
          chip: chip === null ? null : { width: chip.getBoundingClientRect().width, height: chip.getBoundingClientRect().height },
          head: outside(head, head?.children ?? []),
          composer: outside(composer, composer?.querySelectorAll('button, [data-testid]') ?? []),
        };
      });
      expect(measured.head).toEqual([]);
      expect(measured.composer).toEqual([]);
      expect(measured.clippedStatus).toEqual([]);
      expect(measured.headHeight).toBeLessThanOrEqual(38);
      expect(Math.abs(measured.titleMidY - measured.statusMidY)).toBeLessThanOrEqual(4);
      expect(measured.titleWidth).toBeGreaterThanOrEqual(40);
      expect(measured.editorWidth).toBeGreaterThanOrEqual(140);
      if (size.drawer !== null && size.docked) expect(measured.viewWidth).toBeGreaterThanOrEqual(440);
      if (size.drawer !== null && !size.docked) expect(measured.viewWidth).toBeLessThanOrEqual(420);
      if (!phone) {
        expect(measured.chip).not.toBeNull();
        expect(Math.round(measured.chip?.width ?? 0)).toBe(Math.round(measured.chip?.height ?? -1));
      }
    });
  }
}
