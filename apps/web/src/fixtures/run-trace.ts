import type { RunListRow, RunTrace, RunTraceItem } from '@cairn/shared';
import { chiefThread } from './chief.js';
import type { ChiefContent, FixtureSet } from './records.js';

const settled = chiefThread.chief as ChiefContent;
const HOUR = 3_600_000;
const base = Date.now() - HOUR;

const tool = (
  id: string,
  at: number,
  name: string,
  args: unknown,
  result: unknown,
  isError = false,
  endedAt: number | null = at + 800,
): RunTraceItem => ({
  kind: 'tool',
  id,
  at,
  name,
  arguments: args,
  result,
  isError,
  endedAt,
  truncated: false,
});

const failedItems: RunTraceItem[] = [
  { kind: 'user', id: 'user-turn-b', at: base, text: '再把 CONTRIBUTING.md 的验收部分补全' },
  {
    kind: 'thinking',
    id: 'msg-turn-b-1',
    at: base + 1_000,
    text: '先读现有的 CONTRIBUTING.md，再看验收段落缺什么。',
  },
  tool(
    'call_read',
    base + 2_000,
    'read',
    { path: 'CONTRIBUTING.md' },
    '# Contributing\n\n## 提任务\n…',
  ),
  tool('call_ls', base + 3_000, 'bash', { command: 'ls docs' }, 'acceptance.md\nreview.md'),
  tool(
    'call_grep',
    base + 4_000,
    'bash',
    { command: 'grep -n 验收 docs/*.md' },
    'docs/acceptance.md:3:## 验收',
  ),
  tool(
    'call_cat',
    base + 5_000,
    'read',
    { path: 'docs/acceptance.md' },
    '## 验收\n1. 跑测试\n2. 看截图',
  ),
  tool(
    'call_write',
    base + 6_000,
    'write',
    { path: 'CONTRIBUTING.md', content: '…' },
    'ENOSPC: no space left on device, write',
    true,
  ),
  { kind: 'error', id: 'chief-err-turn-b', at: base + 7_000, text: 'Runner error: ENOSPC' },
];

const failedTrace: RunTrace = {
  kind: 'coordinator',
  id: 'turn-b',
  title: '再把 CONTRIBUTING.md 的验收部分补全',
  threadId: 'thread-run-trace',
  todoId: null,
  status: 'failed',
  startedAt: base,
  finishedAt: base + 7_000,
  models: ['claude-sonnet-5'],
  usage: { input: 18_400, output: 1_250, cacheRead: 12_000, cacheWrite: 0 },
  failure: { text: 'Runner error: ENOSPC', itemId: 'call_write' },
  items: failedItems,
};

const failedTaskTrace: RunTrace = {
  kind: 'task',
  id: 'build-f',
  title: '#13 运行集成回归',
  threadId: null,
  todoId: 'r3-contributing',
  status: 'failed',
  startedAt: base,
  finishedAt: base + 600_000,
  models: ['claude-sonnet-5'],
  usage: { input: 4_200, output: 300, cacheRead: 0, cacheWrite: 0 },
  failure: { text: 'Worker turn timed out after 600s', itemId: 'task-err-build-f' },
  items: [
    {
      kind: 'error',
      id: 'task-err-build-f',
      at: base + 600_000,
      text: 'Worker turn timed out after 600s',
    },
  ],
};

const doneTrace: RunTrace = {
  ...failedTrace,
  id: 'turn-a',
  title: '帮 r3-lifecycle 写一份 CONTRIBUTING.md 贡献指南',
  status: 'done',
  failure: null,
  startedAt: base - HOUR,
  finishedAt: base - HOUR + 4_000,
  items: [
    {
      kind: 'user',
      id: 'user-turn-a',
      at: base - HOUR,
      text: '帮 r3-lifecycle 写一份 CONTRIBUTING.md 贡献指南',
    },
    tool(
      'call_todo',
      base - HOUR + 1_000,
      'create_todo',
      { title: '写 CONTRIBUTING.md' },
      '已创建 #11',
    ),
    {
      kind: 'reply',
      id: 'msg-turn-a-2',
      at: base - HOUR + 3_000,
      text: '已创建并派工 #11，正在编写中。',
    },
  ],
};

const stoppedTrace: RunTrace = {
  ...failedTrace,
  id: 'turn-s',
  title: '顺便检查一下 README',
  status: 'stopped',
  failure: null,
  startedAt: base + HOUR / 2,
  finishedAt: base + HOUR / 2 + 2_000,
  items: [
    { kind: 'user', id: 'user-turn-s', at: base + HOUR / 2, text: '顺便检查一下 README' },
    tool('call_readme', base + HOUR / 2 + 500, 'read', { path: 'README.md' }, null, false, null),
    { kind: 'stopped', id: 'chief-stop-turn-s', at: base + HOUR / 2 + 2_000 },
  ],
};

const wakeTrace: RunTrace = {
  kind: 'coordinator',
  id: 'turn-w',
  title: '',
  threadId: 'thread-run-trace',
  todoId: null,
  status: 'done',
  startedAt: base - HOUR / 4,
  finishedAt: base - HOUR / 4 + 9_000,
  models: ['claude-sonnet-5'],
  usage: { input: 9_800, output: 620, cacheRead: 4_000, cacheWrite: 0 },
  failure: null,
  items: [
    { kind: 'wake', id: 'wake-turn-w', at: base - HOUR / 4, reason: 'failed' },
    {
      kind: 'model',
      id: 'model-turn-w-1',
      at: base - HOUR / 4 + 500,
      model: 'claude-sonnet-5',
      usage: { input: 4_900, output: 310, cacheRead: 2_000, cacheWrite: 0 },
      startedAt: base - HOUR / 4 + 400,
      endedAt: base - HOUR / 4 + 8_000,
    },
    tool(
      'call_notify',
      base - HOUR / 4 + 8_200,
      'notify_user',
      { message: '任务 #11 完成：CONTRIBUTING.md 已写好。' },
      { notified: true },
    ),
    {
      kind: 'reply',
      id: 'msg-turn-w-dup',
      at: base - HOUR / 4 + 8_500,
      text: '任务 #11 完成：CONTRIBUTING.md 已写好。',
    },
    { kind: 'reply', id: 'msg-turn-w-2', at: base - HOUR / 4 + 8_800, text: '已通知。' },
  ],
};

const liveTrace: RunTrace = {
  ...wakeTrace,
  id: 'turn-live',
  status: 'running',
  startedAt: base - HOUR / 3,
  finishedAt: null,
  items: [
    {
      kind: 'user',
      id: 'user-turn-live',
      at: base - HOUR / 3,
      text: '把 README 里的安装步骤按新流程重写',
    },
    tool(
      'call_live_read',
      base - HOUR / 3 + 2_000,
      'read',
      { path: 'README.md' },
      '# Cairn\n\n安装…',
      false,
      base - HOUR / 3 + 3_000,
    ),
  ],
};

const taskTrace: RunTrace = {
  kind: 'task',
  id: 'build-r',
  title: '#12 修复设置页 390 宽度下的横向滚动',
  threadId: null,
  todoId: 'r3-contributing',
  status: 'done',
  startedAt: base - HOUR / 2,
  finishedAt: base - HOUR / 2 + 660_000,
  models: ['claude-sonnet-5'],
  usage: { input: 52_000, output: 4_100, cacheRead: 30_000, cacheWrite: 0 },
  failure: null,
  items: [
    { kind: 'step', id: 'step-build-r', at: base - HOUR / 2, stepKind: 'build', status: 'done' },
    {
      kind: 'prompt',
      id: 'user-build-r',
      at: base - HOUR / 2 + 100,
      text: '修复 settings-list.tsx 的 overflow',
    },
    tool(
      'call_r1',
      base - HOUR / 2 + 1_000,
      'bash',
      { command: 'rg -n overflow-x apps/web/src/settings' },
      'settings-list.tsx:41',
    ),
    {
      kind: 'compaction',
      id: 'compaction-step-build-r-1',
      at: base - HOUR / 2 + 300_000,
      trigger: 'auto',
      preTokens: 120_000,
    },
    {
      kind: 'reply',
      id: 'msg-build-r-1',
      at: base - HOUR / 2 + 660_000,
      text: '去掉了设置列表的固定最小宽度，390 下不再溢出。',
    },
  ],
};

const taskFailedTrace: RunTrace = {
  kind: 'task',
  id: 'build-fail',
  title: '#13 构建失败的任务',
  threadId: null,
  todoId: 'r3-contributing',
  status: 'failed',
  startedAt: base - HOUR / 4,
  finishedAt: base - HOUR / 4 + 120_000,
  models: ['claude-sonnet-5'],
  usage: { input: 12_000, output: 800, cacheRead: 8_000, cacheWrite: 0 },
  failure: { text: 'Runner error: command failed', itemId: 'err-build-fail' },
  items: [
    {
      kind: 'step',
      id: 'step-build-fail',
      at: base - HOUR / 4,
      stepKind: 'build',
      status: 'failed',
    },
    {
      kind: 'prompt',
      id: 'user-build-fail',
      at: base - HOUR / 4 + 100,
      text: '运行测试并修复失败',
    },
    tool(
      'call_build_fail',
      base - HOUR / 4 + 1_000,
      'bash',
      { command: 'pnpm test' },
      'FAIL src/foo.test.ts',
      true,
      base - HOUR / 4 + 60_000,
    ),
    {
      kind: 'error',
      id: 'err-build-fail',
      at: base - HOUR / 4 + 120_000,
      text: 'Runner error: command failed',
    },
  ],
};

const DAY = 24 * HOUR;
const LINES = ['看一下今天的任务', '把测试跑一遍', '整理 issue 列表', '更新依赖', '回顾昨天的改动'];
const THREAD = 'thread-run-trace';

const turn = (row: Partial<RunListRow> & Pick<RunListRow, 'id' | 'at'>): RunListRow => ({
  kind: 'coordinator',
  threadId: THREAD,
  status: 'done',
  firstLine: '',
  woke: false,
  source: null,
  toolCount: 0,
  durationMs: 4_000,
  ...row,
});

const olderTurns: RunListRow[] = Array.from({ length: 22 }, (_, n) =>
  turn({
    id: `turn-old-${n}`,
    at: base - DAY * (n < 4 ? 1 : 2) - n * HOUR,
    status: n % 5 === 2 ? 'failed' : n % 7 === 3 ? 'quota' : 'done',
    firstLine: n % 6 === 4 ? '' : (LINES[n % LINES.length] ?? ''),
    woke: n % 6 === 4,
    toolCount: (n * 3) % 9,
    durationMs: 4_000 + n * 500,
  }),
);

const runs: RunListRow[] = [
  turn({
    id: 'turn-live',
    at: liveTrace.startedAt,
    status: 'running',
    firstLine: '把 README 里的安装步骤按新流程重写',
    toolCount: 1,
    durationMs: null,
  }),
  turn({
    id: 'turn-w',
    at: wakeTrace.startedAt,
    firstLine: '',
    woke: true,
    toolCount: 1,
    durationMs: 9_000,
  }),
  turn({
    id: 'turn-s',
    at: stoppedTrace.startedAt,
    status: 'stopped',
    firstLine: stoppedTrace.title,
    durationMs: 2_000,
  }),
  turn({
    id: 'turn-b',
    at: failedTrace.startedAt,
    status: 'failed',
    firstLine: failedTrace.title,
    toolCount: 5,
    durationMs: 7_000,
  }),
  turn({
    id: 'turn-channel',
    threadId: 'thread-channel',
    at: failedTrace.startedAt - HOUR / 3,
    firstLine: '这个项目的发布说明写到哪了',
    source: 'r3-lifecycle',
    toolCount: 2,
    durationMs: 48_000,
  }),
  {
    id: 'build-fail',
    kind: 'task',
    threadId: null,
    at: taskFailedTrace.startedAt,
    status: 'failed',
    firstLine: '运行测试并修复失败',
    woke: false,
    source: 'r3-lifecycle',
    toolCount: 1,
    durationMs: 120_000,
  },
  {
    id: 'build-r',
    kind: 'task',
    threadId: null,
    at: taskTrace.startedAt,
    status: 'done',
    firstLine: '修复设置页 390 宽度下的横向滚动',
    woke: false,
    source: 'r3-lifecycle',
    toolCount: 1,
    durationMs: 660_000,
  },
  turn({
    id: 'turn-a',
    at: doneTrace.startedAt,
    firstLine: doneTrace.title,
    toolCount: 1,
  }),
  ...olderTurns,
];

const BUSY_THREAD = 'thread-dogfood';
const BUSY_PROJECT = 'dogfood-e1-1128';
const R = base - 20 * 60_000;
const SEC = 1_000;

const model = (
  id: string,
  start: number,
  end: number,
  input: number,
  output: number,
  cacheRead: number,
): RunTraceItem => ({
  kind: 'model',
  id,
  at: R + start,
  model: 'gemini-4-carbon',
  usage: { input, output, cacheRead, cacheWrite: 0 },
  startedAt: R + start,
  endedAt: R + end,
});

const thought = (id: string, at: number, text: string): RunTraceItem => ({
  kind: 'thinking',
  id,
  at: R + at,
  text,
});

const busyTool = (
  id: string,
  start: number,
  end: number,
  name: string,
  args: unknown,
  result: unknown,
  isError = false,
) => tool(id, R + start, name, args, result, isError, R + end);

const TODO_ARGS = {
  machine: 'machine-mini',
  title: '读 README 并概括项目',
  model: '9',
  difficulty: 'easy',
  projectId: 'p-dogfood',
};

const busyItems: RunTraceItem[] = [
  {
    kind: 'user',
    id: 'user-turn-r',
    at: R,
    text: '用 Antigravity 订阅的模型建个任务：读 README 并概括项目',
  },
  model('model-r-1', 0.3 * SEC, 2.6 * SEC, 9_800, 140, 8_200),
  busyTool(
    'call-r-todos',
    2.7 * SEC,
    3.1 * SEC,
    'todos',
    { query: 'README 项目 做 什么', projectId: TODO_ARGS.projectId },
    [],
  ),
  busyTool('call-r-machines', 3.2 * SEC, 3.9 * SEC, 'machines', {}, [
    { id: TODO_ARGS.machine, name: 'mac-mini', models: ['9', 'devin/swe-2-1-medium'] },
  ]),
  model('model-r-2', 4 * SEC, 7.8 * SEC, 10_900, 220, 9_800),
  thought(
    'think-r-1',
    7.8 * SEC,
    'It looks like the model name is truncated in the output. I need to inspect the raw list.',
  ),
  busyTool(
    'call-r-exec-1',
    7.9 * SEC,
    10.6 * SEC,
    'exec',
    { command: "python3 - <<'PY'\nimport json\nprint(json.load(open('models.json')))\nPY" },
    '{"frequent": ["devin/swe-2-1-medium"], "subscribed": ["9", "auto"]}',
  ),
  model('model-r-3', 10.7 * SEC, 16.2 * SEC, 11_600, 310, 10_900),
  thought(
    'think-r-2',
    16.2 * SEC,
    'The tool only accepts models marked as frequent for `create_todo`. I see 9 is subscribed but not frequent.',
  ),
  busyTool(
    'call-r-exec-2',
    16.3 * SEC,
    17.4 * SEC,
    'exec',
    { command: "python3 - <<'PY'\nprint(open('settings.json').read())\nPY" },
    '{"frequentModels": ["devin/swe-2-1-medium"]}',
  ),
  model('model-r-4', 17.5 * SEC, 30.2 * SEC, 12_300, 460, 11_600),
  busyTool(
    'call-r-todo-1',
    30.4 * SEC,
    30.765 * SEC,
    'create_todo',
    TODO_ARGS,
    "MCP tool 'create_todo' returned an error: machine api 400: model 9 is not one of the owner's frequently used models: devin/swe-2-1-medium. Pick one of them or omit model. If it must run on 9, ask the owner to add it.",
    true,
  ),
  model('model-r-5', 30.9 * SEC, 33.1 * SEC, 12_900, 180, 12_300),
  thought(
    'think-r-3',
    33.1 * SEC,
    'The user\'s request "Antigravity 订阅的模型" likely means using the subscription model, so I should ask before changing settings.',
  ),
  busyTool(
    'call-r-ask',
    33.2 * SEC,
    52.3 * SEC,
    'ask_user',
    {
      questions: [
        { header: 'Antigravity 模型', question: '要把 Gemini 4 Carbon 加进常用模型再建任务吗？' },
      ],
    },
    { answer: '先别加，用 Auto 试试' },
  ),
  model('model-r-6', 52.4 * SEC, 55.0 * SEC, 13_400, 150, 12_900),
  busyTool(
    'call-r-todo-2',
    55.1 * SEC,
    55.9 * SEC,
    'create_todo',
    { ...TODO_ARGS, model: 'auto' },
    "MCP tool 'create_todo' returned an error: machine api 400: model auto is not one of the owner's frequently used models.",
    true,
  ),
  model('model-r-7', 56.0 * SEC, 61.4 * SEC, 13_900, 520, 13_400),
  thought(
    'think-r-4',
    61.4 * SEC,
    "The task wasn't created because the model is not in the frequent list. I need to tell the user what to change.",
  ),
  {
    kind: 'reply',
    id: 'msg-r-reply',
    at: R + 61.6 * SEC,
    text: '任务还没建成：服务器拒绝使用 Gemini 4 Carbon，因为它不在你的“常用模型”里；目前常用模型只有 devin/swe-2-1-medium。把 Gemini 4 Carbon 加进设置里的常用模型后，我再建一次。',
  },
];

const busyTrace: RunTrace = {
  kind: 'coordinator',
  id: 'turn-r',
  title: '用 Antigravity 订阅的模型建个任务：读 README 并概括项目',
  threadId: BUSY_THREAD,
  todoId: null,
  status: 'done',
  startedAt: R,
  finishedAt: R + 61.6 * SEC,
  models: ['gemini-4-carbon'],
  usage: { input: 84_800, output: 1_980, cacheRead: 79_100, cacheWrite: 0 },
  failure: null,
  items: busyItems,
};

const busyTurn = (row: Partial<RunListRow> & Pick<RunListRow, 'id' | 'at'>): RunListRow =>
  turn({ threadId: BUSY_THREAD, source: BUSY_PROJECT, ...row });

const task = (
  id: string,
  at: number,
  source: string,
  firstLine: string,
  status: RunListRow['status'] = 'done',
): RunListRow => ({
  id,
  kind: 'task',
  threadId: null,
  at,
  status,
  firstLine,
  woke: false,
  source,
  toolCount: 3,
  durationMs: 90_000,
});

const BUSY_PROJECTS: Record<string, string> = {
  'p-idle-q5': 'Idle Memory Default Q5Z1',
  'p-dogfood': BUSY_PROJECT,
  'p-passage': 'passage-probe-8384',
  'p-idle-p7': 'Idle Memory Check P7A93',
  'p-mx06': 'Delivery proof mx06aor0',
  'p-mx05': 'Delivery proof mx05zzxl',
  'p-cairn': 'Cairn',
  'p-relay': 'Attachment relay smoke 2b2f',
};

const busyRuns: RunListRow[] = [
  busyTurn({
    id: 'turn-r6',
    at: R + 3 * 60_000,
    status: 'failed',
    firstLine: '',
    woke: true,
    toolCount: 1,
    durationMs: 17_600,
  }),
  task('build-busy-2', R + 2.5 * 60_000, BUSY_PROJECT, '读 README 并概括项目', 'failed'),
  busyTurn({
    id: 'turn-r5',
    at: R + 2 * 60_000,
    firstLine: '好了，Gemini 4 Carbon 已加进常用模型，再建一次',
    toolCount: 6,
    durationMs: 52_400,
  }),
  task('build-busy-1', R - 30 * 60_000, BUSY_PROJECT, '更新 package.json 的版本号'),
  busyTurn({ id: 'turn-r', at: R, firstLine: busyTrace.title, toolCount: 8, durationMs: 61_600 }),
  task('build-idle-1', R - 40 * 60_000, 'Idle Memory Default Q5Z1', '检查空闲内存默认值', 'failed'),
  task('build-idle-2', R - 41 * 60_000, 'Idle Memory Default Q5Z1', '复现空闲内存回收', 'failed'),
  task('build-mx05', R - 50 * 60_000, 'Delivery proof mx05zzxl', '交付证明截图', 'quota'),
  task('build-cairn', R - 55 * 60_000, 'Cairn', '修复设置页横向滚动', 'failed'),
  turn({
    id: 'turn-general',
    threadId: THREAD,
    at: R - 60 * 60_000,
    firstLine: '看一下今天的任务',
    toolCount: 2,
  }),
  busyTurn({
    id: 'turn-r3',
    at: R - 2 * HOUR,
    firstLine: '这个项目的 README 在讲什么',
    toolCount: 3,
    durationMs: 21_000,
  }),
  busyTurn({
    id: 'turn-r-q2',
    at: R - 2.4 * HOUR,
    firstLine: '',
    woke: true,
    quiet: true,
    toolCount: 0,
    durationMs: 4_200,
  }),
  busyTurn({
    id: 'turn-r-q1',
    at: R - 2.5 * HOUR,
    firstLine: '',
    woke: true,
    quiet: true,
    toolCount: 0,
    durationMs: 3_800,
  }),
  busyTurn({
    id: 'turn-r2',
    at: R - 3 * HOUR,
    firstLine: '',
    woke: true,
    toolCount: 1,
    durationMs: 6_200,
  }),
  busyTurn({
    id: 'turn-r1',
    at: R - 4 * HOUR,
    firstLine: '把 dogfood 项目接到 mac-mini 上',
    toolCount: 4,
    durationMs: 33_000,
  }),
];

export const RUN_TRACE_SCENARIOS: Record<string, FixtureSet> = {
  'run-trace-busy': {
    ...chiefThread,
    projectNames: BUSY_PROJECTS,
    chief: {
      ...settled,
      threadId: BUSY_THREAD,
      stream: [
        ...(settled.stream ?? []),
        { kind: 'user', text: busyTrace.title, id: 'user-turn-r' },
      ],
    },
    runs: busyRuns,
    runTraces: {
      'turn-r': busyTrace,
      'turn-r-q1': {
        ...busyTrace,
        id: 'turn-r-q1',
        title: '',
        status: 'done',
        startedAt: R - 2.5 * HOUR,
        finishedAt: R - 2.5 * HOUR + 3_800,
        models: ['gemini-4-carbon'],
        usage: { input: 2_400, output: 40, cacheRead: 2_000, cacheWrite: 0 },
        failure: null,
        items: [{ kind: 'wake', id: 'wake-r-q1', at: R - 2.5 * HOUR, reason: 'wake' }],
      },
      'turn-r6': {
        ...busyTrace,
        id: 'turn-r6',
        title: '',
        status: 'failed',
        startedAt: R + 3 * 60_000,
        finishedAt: R + 3 * 60_000 + 17_600,
        failure: { text: 'Runner error: task failed', itemId: 'call-r6-notify' },
        items: [
          { kind: 'wake', id: 'wake-r6', at: R + 3 * 60_000, reason: 'failed' },
          model('model-r6-1', 3 * 60 * SEC + 200, 3 * 60 * SEC + 9_000, 14_200, 260, 13_900),
          busyTool(
            'call-r6-notify',
            3 * 60 * SEC + 9_100,
            3 * 60 * SEC + 17_600,
            'notify_user',
            { message: '任务「读 README 并概括项目」失败了：runner 没有回应。' },
            'runner offline',
            true,
          ),
        ],
      },
    },
  },
  'run-trace': {
    ...chiefThread,
    chief: {
      ...settled,
      threadId: THREAD,
      stream: [
        ...(settled.stream ?? []),
        { kind: 'user', text: '再把 CONTRIBUTING.md 的验收部分补全', id: 'user-turn-b' },
        { kind: 'error', text: 'Runner error: ENOSPC', id: 'chief-err-turn-b' },
        { kind: 'user', text: '顺便检查一下 README', id: 'user-turn-s' },
        { kind: 'stopped', todos: [], id: 'chief-stop-turn-s' },
      ],
    },
    runs,
    runTraces: {
      'turn-a': doneTrace,
      'turn-b': failedTrace,
      'turn-s': stoppedTrace,
      'turn-w': wakeTrace,
      'turn-live': liveTrace,
      'build-r': taskTrace,
      'build-f': failedTaskTrace,
      'build-fail': taskFailedTrace,
    },
  },
  'run-trace-empty': {
    ...chiefThread,
    chief: { ...settled, threadId: THREAD, stream: settled.stream ?? [] },
    runs: [],
    runTraces: {},
  },
};
