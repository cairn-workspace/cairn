import { mkdirSync } from 'node:fs';
import { join } from 'node:path';
import { expect, type Page, test } from '@playwright/test';
import { mockLive, PROJECT, TASK, THREAD } from './chief-home-mock';

const SHOT_DIR = process.env.S186_SHOT_DIR ?? '/tmp/s186-shots';
const SESSION = TASK.latestBuildId;
const BRANCH = `cairn/task-${SESSION}`;
const HEAD = '3f9c2ab71d04e6b5c8a9f0e1d2c3b4a5f6e7d8c9';
const SHIPPED_SHA = '8d41c0e9a2b3c4d5e6f708192a3b4c5d6e7f8091';
const FILES = [
  'apps/web/src/board/column-count.ts',
  'apps/web/src/board/drag-end.ts',
  'apps/web/test/column-count.test.ts',
];
const at = Date.now() - 600_000;

const DIFF_FIXTURE = {
  files: [
    {
      path: 'apps/web/src/board/column-count.ts',
      additions: 14,
      deletions: 4,
      hunks: [
        {
          header: '@@ -12,8 +12,18 @@ export function recountColumns(columns, tasks)',
          lines: [
            { kind: 'context', oldLine: 12, newLine: 12, text: 'export function recountColumns(columns: Column[], tasks: Task[]) {' },
            { kind: 'del', oldLine: 13, newLine: null, text: '  return columns.map((col) => ({ ...col, count: col.cachedCount }));' },
            { kind: 'add', oldLine: null, newLine: 13, text: '  const totals = new Map<string, number>();' },
            { kind: 'add', oldLine: null, newLine: 14, text: '  for (const task of tasks) {' },
            { kind: 'add', oldLine: null, newLine: 15, text: '    totals.set(task.columnId, (totals.get(task.columnId) ?? 0) + 1);' },
            { kind: 'add', oldLine: null, newLine: 16, text: '  }' },
            { kind: 'add', oldLine: null, newLine: 17, text: '  return columns.map((col) => ({ ...col, count: totals.get(col.id) ?? 0 }));' },
            { kind: 'context', oldLine: 14, newLine: 18, text: '}' },
          ],
        },
      ],
    },
    {
      path: 'apps/web/src/board/drag-end.ts',
      additions: 6,
      deletions: 2,
      hunks: [
        {
          header: '@@ -40,6 +40,10 @@ export function handleDragEnd(state, event)',
          lines: [
            { kind: 'context', oldLine: 40, newLine: 40, text: '  const nextTasks = moveTask(state.tasks, event.taskId, event.targetColumnId);' },
            { kind: 'del', oldLine: 41, newLine: null, text: '  return { ...state, tasks: nextTasks };' },
            { kind: 'add', oldLine: null, newLine: 41, text: '  return {' },
            { kind: 'add', oldLine: null, newLine: 42, text: '    ...state,' },
            { kind: 'add', oldLine: null, newLine: 43, text: '    tasks: nextTasks,' },
            { kind: 'add', oldLine: null, newLine: 44, text: '    columns: recountColumns(state.columns, nextTasks),' },
            { kind: 'add', oldLine: null, newLine: 45, text: '  };' },
          ],
        },
      ],
    },
    {
      path: 'apps/web/test/column-count.test.ts',
      additions: 21,
      deletions: 0,
      hunks: [
        {
          header: '@@ -1,0 +1,21 @@',
          lines: [
            { kind: 'add', oldLine: null, newLine: 1, text: "test('recounts both source and target columns after drag end', () => {" },
            { kind: 'add', oldLine: null, newLine: 2, text: '  const next = handleDragEnd(initialState, { taskId: "t1", targetColumnId: "done" });' },
            { kind: 'add', oldLine: null, newLine: 3, text: '  expect(next.columns.map((c) => c.count)).toEqual([0, 1]);' },
            { kind: 'add', oldLine: null, newLine: 4, text: '});' },
          ],
        },
      ],
    },
  ],
};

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

const BASE_RECORDS = [
  record(1, 'user', { text: '修复看板拖拽后两列计数不刷新的问题' }),
  record(2, 'assistant', { text: '已修复：拖拽结束后重新计算源列与目标列的任务数量，并补齐了回归单测。', messageId: 'reply-1' }),
];

const GITHUB_PROJECT = { ...PROJECT, repoKind: 'github', githubRepo: 'acme/board', repoName: 'acme/board', baseBranch: 'main' };
const FINISHED = { ...TASK, phase: 'done', oarSessionId: SESSION };

interface ScenarioDef {
  id: string;
  todo: Record<string, unknown>;
  records: unknown[];
  conflictReply?: { status: number; body: unknown };
  hasChanges: boolean;
}

const SCENARIOS: readonly ScenarioDef[] = [
  {
    id: 'ready',
    todo: FINISHED,
    records: [...BASE_RECORDS, receiptRecord(3, {}), record(4, 'lifecycle', { event: 'turn_ended' })],
    hasChanges: true,
  },
  {
    id: 'shipping',
    todo: { ...FINISHED, phase: 'building', ship: { state: 'shipping', target: 'main', at: Date.now() } },
    records: [...BASE_RECORDS, receiptRecord(3, {}), record(4, 'lifecycle', { event: 'turn_ended' })],
    hasChanges: true,
  },
  {
    id: 'shipped',
    todo: { ...FINISHED, ship: { state: 'shipped', target: 'main', headSha: SHIPPED_SHA, at: Date.now() } },
    records: [...BASE_RECORDS, receiptRecord(3, { headSha: SHIPPED_SHA, ship: { state: 'shipped', target: 'main', headSha: SHIPPED_SHA, at: Date.now() } }), record(4, 'lifecycle', { event: 'turn_ended' })],
    hasChanges: true,
  },
  {
    id: 'failed',
    todo: {
      ...FINISHED,
      ship: {
        state: 'failed',
        target: 'main',
        reason: '自动测试未通过：column-count.test.ts 预期 2 实际 1，请修复后再试。',
        at: Date.now(),
      },
    },
    records: [...BASE_RECORDS, receiptRecord(3, { ship: { state: 'failed', target: 'main', reason: '自动测试未通过：column-count.test.ts 预期 2 实际 1，请修复后再试。', at: Date.now() } }), record(4, 'lifecycle', { event: 'turn_ended' })],
    hasChanges: true,
  },
  {
    id: 'conflict',
    todo: FINISHED,
    records: [...BASE_RECORDS, receiptRecord(3, {}), record(4, 'lifecycle', { event: 'turn_ended' })],
    conflictReply: { status: 409, body: { reason: 'session-running', error: 'Conflict' } },
    hasChanges: true,
  },
  {
    id: 'pull-request',
    todo: {
      ...FINISHED,
      ship: {
        state: 'shipped',
        target: 'main',
        prUrl: 'https://github.com/acme/board/pull/42',
        reason: '主分支受保护，已为你创建 PR #42 等待评审合入。',
        at: Date.now(),
      },
    },
    records: [...BASE_RECORDS, receiptRecord(3, { ship: { state: 'shipped', target: 'main', prUrl: 'https://github.com/acme/board/pull/42', reason: '主分支受保护，已为你创建 PR #42 等待评审合入。', at: Date.now() } }), record(4, 'lifecycle', { event: 'turn_ended' })],
    hasChanges: true,
  },
  {
    id: 'no-changes',
    todo: FINISHED,
    records: [...BASE_RECORDS, record(3, 'lifecycle', { event: 'turn_ended' })],
    hasChanges: false,
  },
];

async function captureScenario(
  page: Page,
  scenario: ScenarioDef,
  mode: 'before' | 'optionA' | 'optionB',
  width: 1440 | 390,
  theme: 'light' | 'dark',
) {
  await page.setViewportSize({ width, height: width === 1440 ? 900 : 844 });
  await page.emulateMedia({ colorScheme: theme });
  await page.addInitScript(
    ({ fixture, selectedTheme }) => {
      window.__cairnChangesDiffFixture = fixture;
      window.localStorage.setItem('cairn.theme', selectedTheme);
      document.documentElement.classList.toggle('dark', selectedTheme === 'dark');
    },
    { fixture: DIFF_FIXTURE, selectedTheme: theme },
  );
  await mockLive(
    page,
    { threads: [THREAD], messages: [], todos: [scenario.todo], projects: [GITHUB_PROJECT] },
    (path, route, json) => {
      const method = route.request().method();
      if (path === `/api/oar/sessions/${SESSION}/records`) {
        return json({
          sessionId: SESSION,
          records: scenario.records,
          checkpoint: null,
          latestGlobalSeq: scenario.records.length,
          nextBeforeSeq: null,
        });
      }
      if (path === `/api/oar/sessions/${SESSION}/ship` && method === 'POST') {
        const reply = scenario.conflictReply ?? { status: 202, body: { shipId: 'ship_1' } };
        return json(reply.body, reply.status);
      }
      return undefined;
    },
  );
  await page.goto(`/app?pane=tasks&task=${TASK.id}&changesUi=${mode}`);
  await page.evaluate((selectedTheme) => {
    document.documentElement.classList.toggle('dark', selectedTheme === 'dark');
  }, theme);
  await expect(page.getByTestId('task-stream-panel').getByText('修复看板拖拽后两列计数不刷新的问题')).toBeVisible();

  if (mode !== 'before') {
    if (scenario.hasChanges) {
      const toggle = page.getByTestId('task-changes-toggle');
      await expect(toggle).toBeVisible();
      await toggle.click();
      await expect(page.getByTestId('task-changes-panel')).toBeVisible();
      if (scenario.id === 'conflict' && mode === 'optionA') {
        await page.getByTestId('task-changes-ship-button').click();
        await expect(page.getByTestId('task-changes-conflict')).toBeVisible();
      }
    } else {
      await expect(page.getByTestId('task-changes-toggle')).toHaveCount(0);
    }
  } else if (scenario.id === 'conflict') {
    await page.getByTestId('task-ship-button').click();
    await expect(page.getByTestId('task-ship-summary')).toContainText('任务运行结束后才能合并');
  }

  mkdirSync(SHOT_DIR, { recursive: true });
  const file = join(SHOT_DIR, `${mode}-${scenario.id}-${width}-${theme}.png`);
  await page.screenshot({ path: file });
}

test('capture all s186 real changes panel screenshots', async ({ page }) => {
  test.setTimeout(180_000);
  const widths: readonly (1440 | 390)[] = [1440, 390];
  const themes: readonly ('light' | 'dark')[] = ['light', 'dark'];

  for (const scenario of SCENARIOS) {
    for (const width of widths) {
      for (const theme of themes) {
        await captureScenario(page, scenario, 'optionA', width, theme);
      }
    }
  }
  await captureScenario(page, SCENARIOS[0], 'before', 1440, 'light');
  await captureScenario(page, SCENARIOS[0], 'before', 1440, 'dark');
  await captureScenario(page, SCENARIOS[0], 'before', 390, 'light');
  await captureScenario(page, SCENARIOS[0], 'optionB', 1440, 'light');
  await captureScenario(page, SCENARIOS[0], 'optionB', 1440, 'dark');
  await captureScenario(page, SCENARIOS[0], 'optionB', 390, 'light');
});
