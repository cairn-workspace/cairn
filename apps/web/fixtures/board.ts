import type { FixtureSet, TodoRecord } from '../src/types/records.js';
import { localDay } from '../src/usage/usage-model.js';
import {
  at,
  darkFreshProbe,
  legacyDone,
  legacyReview,
  MACHINE_ID,
  MACHINE_NAME,
  PROJECT_ID,
  PROJECT_NAME,
  probeTodo,
  projectContent,
  R3_BUILDER,
  r7,
  TEAM_ID,
} from './core.js';
import { conversationUsageFixture, usageFixture } from './usage.js';

export const boardDefault: FixtureSet = {
  todos: [legacyReview, legacyDone],
  now: r7(13, 14),
  schedules: [],
  project: projectContent,
  dailyUsage: usageFixture(localDay(r7(13, 14), 'UTC')),
  conversationUsage: conversationUsageFixture(r7(13, 14)),
};

export const boardProjectPicker: FixtureSet = {
  ...boardDefault,
  projectNames: {
    [PROJECT_ID]: PROJECT_NAME,
    'r2-inventory': 'r2-inventory',
  },
};

export const boardMachinePicker: FixtureSet = {
  ...boardDefault,
  resources: {
    skills: [],
    mcpServers: [],
    machines: [
      {
        id: MACHINE_ID,
        kind: 'local',
        displayName: MACHINE_NAME,
        registeredName: MACHINE_NAME,
        online: true,
      },
      {
        id: 'mea-wsl-offline',
        kind: 'remote',
        displayName: 'mea-wsl',
        registeredName: 'mea-wsl',
        online: false,
      },
    ],
    providerSources: [],
  },
};

export const boardGithubPicker: FixtureSet = {
  ...boardDefault,
  github: {
    connected: true,
    login: 'octocat',
    scope: 'read:user,repo',
    repos: [
      {
        id: 901,
        owner: 'octocat',
        name: 'hello-world',
        full_name: 'octocat/hello-world',
        private: false,
      },
      {
        id: 902,
        owner: 'octocat',
        name: 'spoon-knife',
        full_name: 'octocat/spoon-knife',
        private: true,
      },
      {
        id: 903,
        owner: 'xiechimon',
        name: 'cairn',
        full_name: 'xiechimon/cairn',
        private: true,
      },
    ],
  },
};

function tagFilterProbe(
  id: string,
  seqNum: number,
  title: string,
  phase: TodoRecord['phase'],
): TodoRecord {
  return { ...probeTodo(phase, r7(13, 40)), id, seqNum, title, spec: title };
}

export const boardTagFilter: FixtureSet = {
  ...boardDefault,
  todos: [
    tagFilterProbe('tagfilter-bug', 41, 'tagfilter 探针（bug）', 'todo'),
    tagFilterProbe('tagfilter-docs', 42, 'tagfilter 探针（docs）', 'building'),
    tagFilterProbe('tagfilter-plain', 43, 'tagfilter 探针（无标签）', 'done'),
  ],
  now: r7(13, 55),
};

function repoFilterProbe(
  id: string,
  seqNum: number,
  title: string,
  phase: TodoRecord['phase'],
  projectId: string,
): TodoRecord {
  return { ...probeTodo(phase, r7(13, 40)), id, seqNum, title, spec: title, projectId };
}

const SIDEBAR_PROJECT_B = 'sidebar-project-b';

export const sidebarThreads: FixtureSet = {
  ...boardDefault,
  projectNames: { [PROJECT_ID]: 'P1', [SIDEBAR_PROJECT_B]: 'P2' },
  todos: [
    repoFilterProbe('sidebar-thread-p1', 61, 'P1 running thread', 'building', PROJECT_ID),
    repoFilterProbe('sidebar-thread-p2', 62, 'P2 running thread', 'building', SIDEBAR_PROJECT_B),
  ],
  now: r7(13, 55),
};

export const sidebarUnread: FixtureSet = {
  ...boardDefault,
  projectNames: { [PROJECT_ID]: 'P1' },
  todos: [
    repoFilterProbe('sidebar-unread-a', 81, 'unread thread A', 'done', PROJECT_ID),
    repoFilterProbe('sidebar-unread-b', 82, 'read thread B', 'done', PROJECT_ID),
  ],
  unreadThreadIds: ['sidebar-unread-a'],
  now: r7(13, 55),
};

export const sidebarGroups: FixtureSet = {
  ...boardDefault,
  projectNames: { [PROJECT_ID]: 'P1' },
  todos: [
    repoFilterProbe('sidebar-groups-a', 101, 'active thread A', 'building', PROJECT_ID),
    repoFilterProbe('sidebar-groups-b', 102, 'active thread B', 'done', PROJECT_ID),
    repoFilterProbe('sidebar-groups-s', 103, 'sleeping thread S', 'done', PROJECT_ID),
    {
      ...repoFilterProbe('sidebar-groups-c', 104, 'archived thread C', 'done', PROJECT_ID),
      archivedAt: r7(13, 0),
    },
    {
      ...repoFilterProbe('sidebar-groups-d', 105, 'archived thread D', 'done', PROJECT_ID),
      archivedAt: r7(13, 10),
    },
  ],
  now: r7(13, 55),
};

export const sidebarThreadStatuses: FixtureSet = {
  ...boardDefault,
  projectNames: { [PROJECT_ID]: 'P1' },
  todos: [
    repoFilterProbe('sidebar-status-running', 71, 'status running', 'building', PROJECT_ID),
    repoFilterProbe('sidebar-status-review', 72, 'status review', 'done', PROJECT_ID),
    repoFilterProbe('sidebar-status-failed', 73, 'status failed', 'failed', PROJECT_ID),
    repoFilterProbe('sidebar-status-done', 74, 'status done', 'done', PROJECT_ID),
    repoFilterProbe('sidebar-status-todo', 75, 'status todo', 'todo', PROJECT_ID),
  ],
  now: r7(13, 55),
};

export const sidebarProjectIcons: FixtureSet = {
  ...sidebarThreads,
  projectNames: {
    [PROJECT_ID]: 'P1',
    [SIDEBAR_PROJECT_B]: 'P2',
    'sidebar-project-c': 'P3',
    'sidebar-project-d': 'P4',
  },
  projectAvatars: {
    [PROJECT_ID]: { icon: 'flask-conical', color: 'moss' },
    [SIDEBAR_PROJECT_B]: { icon: 'rocket', color: 'amber' },
    'sidebar-project-c': { icon: 'database', color: 'slate' },
  },
};

export const boardRepoFilter: FixtureSet = {
  ...boardDefault,
  projectNames: {
    [PROJECT_ID]: PROJECT_NAME,
    'r2-inventory': 'r2-inventory',
    'r4-quiet': 'r4-quiet',
  },
  todos: [
    repoFilterProbe('repofilter-a', 46, 'repofilter 探针 A（r3·bug）', 'todo', PROJECT_ID),
    repoFilterProbe('repofilter-b', 47, 'repofilter 探针 B（r2·docs）', 'building', 'r2-inventory'),
    repoFilterProbe('repofilter-c', 48, 'repofilter 探针 C（r3·无标签）', 'done', PROJECT_ID),
  ],
  now: r7(13, 55),
};

export const boardQuotaWait: FixtureSet = {
  ...boardDefault,
  todos: [
    {
      ...probeTodo('building', r7(13, 40)),
      id: 'quota-waiting-1',
      seqNum: 61,
      title: '等额度探针（relay-186 断粮）',
      spec: '等额度探针（relay-186 断粮）。',
      quotaWait: {
        kind: 'quota',
        providerId: 'relay-186',
        label: 'Relay 186',
        modelId: 'glm-5.3',
        retryAfterMs: null,
        probeAt: r7(13, 56),
      },
    },
    {
      ...probeTodo('building', r7(13, 42)),
      id: 'quota-plain-1',
      seqNum: 62,
      title: '普通运行中探针（无配额信号）',
      spec: '普通运行中探针（无配额信号）。',
    },
    legacyReview,
    legacyDone,
  ],
  now: r7(13, 54),
};

export function boardWithProbe(
  phase: TodoRecord['phase'],
  phaseAt: number,
  now: number,
): FixtureSet {
  const probe = probeTodo(phase, phaseAt);
  const todos =
    phase === 'done' ? [legacyReview, probe, legacyDone] : [legacyReview, legacyDone, probe];
  return { todos, now };
}

const CHIEF_DAY = '2026-09-22';
const chief = (h: number, m: number) => at(CHIEF_DAY, h, m);
const CHIEF_NOW = chief(23, 21);
const HOUR_MS = 3_600_000;
const DAY_MS = 86_400_000;

function chiefProbe(
  seqNum: number,
  title: string,
  phase: TodoRecord['phase'],
  phaseAt: number,
): TodoRecord {
  return {
    id: `chief-${seqNum}`,
    teamId: TEAM_ID,
    projectId: PROJECT_ID,
    title,
    spec: title,
    phase,
    phaseAt,
    seqNum,
    orderIndex: 0,
    assignment: { agentId: R3_BUILDER.id },
    agent: R3_BUILDER,
    latestBuildId: `chief-conv-${seqNum}`,
    oarSessionId: `chief-conv-${seqNum}`,
    lastRunAt: phaseAt,
    hasChanges: phase === 'done',
    hasPlan: phase !== 'done',
    buildHistory: [{ buildId: `chief-conv-${seqNum}`, createdAt: phaseAt }],
    sourceTodo: null,
    v: 2,
  };
}

export const boardChiefProbes: FixtureSet = {
  todos: [
    chiefProbe(
      12,
      'README 文档目录 + 新建 CHANGELOG.md + scripts/hello.js',
      'failed',
      CHIEF_NOW - 5 * HOUR_MS - 2 * 60_000,
    ),
    { ...legacyReview, phaseAt: CHIEF_NOW - 5 * HOUR_MS - 2 * 60_000 },
    chiefProbe(
      13,
      '给 README.md 增加「项目结构」一节并链接贡献指南',
      'done',
      CHIEF_NOW - 5 * HOUR_MS - 2 * 60_000,
    ),
    chiefProbe(14, '给 index.html 的页面标题加上项目名后缀', 'done', CHIEF_NOW - 5 * HOUR_MS),
    chiefProbe(11, '编写 CONTRIBUTING.md 贡献指南', 'done', CHIEF_NOW - 5 * HOUR_MS),
    { ...legacyDone, phaseAt: CHIEF_NOW - 3 * DAY_MS - 2 * 60_000 },
  ],
  now: CHIEF_NOW,
};

export const boardDarkFresh: FixtureSet = {
  todos: [legacyReview, legacyDone, probeTodo('done', r7(13, 52)), darkFreshProbe],
  now: r7(13, 55),
};

const INBOX_NOW = r7(13, 55);
const INBOX_DAY_MS = 24 * 60 * 60 * 1000;

function inboxProbe(
  id: string,
  seqNum: number,
  title: string,
  phase: TodoRecord['phase'],
  ageMs: number,
  over?: Partial<TodoRecord>,
): TodoRecord {
  return {
    ...probeTodo(phase, INBOX_NOW - ageMs),
    id,
    seqNum,
    title,
    spec: title,
    ...over,
  };
}

export const boardInbox: FixtureSet = {
  ...boardDefault,
  projectNames: { [PROJECT_ID]: 'pacman', 'inbox-probe': 'pacman-gh-probe' },
  todos: [
    inboxProbe(
      'inbox-reply',
      101,
      'bug 票自动复现：要不要把复现脚本放进 e2e？',
      'needs_input',
      40 * 60_000,
    ),
    inboxProbe(
      'inbox-confirm',
      102,
      '段超时杀已交付 plan 的残留流：停闸后的 build 被覆写为 failed',
      'confirm',
      2 * 60 * 60_000,
    ),
    inboxProbe(
      'inbox-review',
      103,
      '上下文顶格时压缩请求自身 400 且不可恢复：整步无恢复路径',
      'done',
      5 * 60 * 60_000,
      {
        hasChanges: true,
      },
    ),
    inboxProbe(
      'inbox-failed-fresh',
      104,
      '自治合并试点：纯文档与纯测试 PR 闸全绿即由 cairn 自己合并',
      'failed',
      26 * 60 * 60_000,
    ),
    inboxProbe(
      'inbox-stale-1',
      22,
      '调慢 spinner 至 1.8s 同步呼吸律：补全 PR1119 证据段',
      'failed',
      16 * INBOX_DAY_MS,
    ),
    inboxProbe(
      'inbox-stale-2',
      77,
      '规划 #1301 模型下拉宽度修复：消费端组合/零皮 adapter 方案',
      'confirm',
      13 * INBOX_DAY_MS,
    ),
    inboxProbe(
      'inbox-stale-3',
      26,
      '实现 issue #1138：claim 闸加 agent 级 maxConcurrentTasks',
      'failed',
      14 * INBOX_DAY_MS,
    ),
    inboxProbe(
      'inbox-stale-4',
      48,
      '实现 #1186 skills 注入面三前置条件的机器断言',
      'failed',
      14 * INBOX_DAY_MS,
      {
        projectId: 'inbox-probe',
      },
    ),
    inboxProbe(
      'inbox-stale-5',
      50,
      '#1242 冲突解除收尾轮：PR1283 已合并，落地态核验全绿',
      'failed',
      14 * INBOX_DAY_MS,
      {
        projectId: 'inbox-probe',
      },
    ),
    inboxProbe(
      'inbox-running',
      105,
      'bug 票自动复现：新 bug 票先由 agent 用 verify-cairn 跑一遍并贴证据',
      'building',
      60 * 60_000,
    ),
    inboxProbe('inbox-todo', 106, '给工作台加上按项目分组的开关', 'todo', 10 * 60 * 60_000),
    inboxProbe(
      'inbox-done',
      107,
      'chief: split_todo 拆解方案过检查器即自动开跑',
      'done',
      5 * 60 * 60_000,
    ),
    inboxProbe('inbox-done-2', 108, '修复看板拖拽列的直角与圆角不一致', 'done', 20 * 60 * 60_000),
    inboxProbe('inbox-done-3', 109, '模型下拉在窄屏下被截断', 'closed', 2 * INBOX_DAY_MS),
    inboxProbe('inbox-done-4', 110, '记忆候选流程接上评测', 'done', 3 * INBOX_DAY_MS),
  ],
  now: INBOX_NOW,
};
