import { type ArtifactListEntry, artifactKindOf, type TokenUsage } from '@cairn/shared';
import { formatRetryClock, formatRetryWhen } from '../src/board/retry-copy.js';
import type { ChiefContent, FixtureSet, TodoRecord } from '../src/types/records.js';
import { boardDefault } from './board.js';
import { chiefDefault } from './chief.js';
import { at, PROJECT_ID, PROJECT_NAME, probeTodo, r7 } from './core.js';
import { detailBuilding, detailConfirm, detailReview } from './detail.js';
import { signedInRunnerAccounts } from './runner-accounts.js';
import { scheduleOnce } from './schedules.js';

export const HOME_C_CRED = 'home-c-cred';

export const SERVER_SECTION: Record<TodoRecord['phase'], Pick<TodoRecord, 'section' | 'owner'>> = {
  todo: { section: 'up_next', owner: null },
  queued: { section: 'working', owner: null },
  planning: { section: 'working', owner: null },
  building: { section: 'working', owner: null },
  confirm: { section: 'needs_input', owner: 'owner' },
  needs_input: { section: 'needs_input', owner: 'owner' },
  waiting_merge: { section: 'needs_input', owner: 'owner' },
  failed: { section: 'working', owner: 'coordinator' },
  done: { section: 'resolved', owner: null },
  stopped: { section: 'resolved', owner: null },
  closed: { section: 'resolved', owner: null },
};

function homeTodo(
  id: string,
  seqNum: number,
  title: string,
  phase: TodoRecord['phase'],
  projectId: string,
): TodoRecord {
  return {
    ...probeTodo(phase, r7(20, 10)),
    id,
    seqNum,
    title,
    spec: title,
    projectId,
    latestBuildId: phase === 'todo' ? null : `build-${id}`,
    oarSessionId: phase === 'todo' ? null : `build-${id}`,
    ...SERVER_SECTION[phase],
  };
}

function usageRow(
  buildId: string,
  input: number,
  output: number,
  cacheRead: number,
  costTotal: number,
): TokenUsage {
  return {
    buildId,
    model: 'anthropic/claude-sonnet-5-5',
    input,
    output,
    cacheRead,
    cacheWrite: 0,
    costInput: null,
    costOutput: null,
    costCacheRead: null,
    costCacheWrite: null,
    costTotal,
  };
}

function askedIn(todo: TodoRecord, messageId: string, text: string, quoted = false): TodoRecord {
  return {
    ...todo,
    spec: quoted ? `> ${text}` : text,
    ...(quoted ? { sourceKind: 'orchestration', sourceRef: 'chief:global' } : {}),
    request: {
      segments: [
        {
          source: {
            kind: 'chat',
            threadId: 'chief-global',
            messageId,
            span: quoted ? 'quote' : 'whole',
          },
          author: 'owner',
          sourceRef: null,
          text,
        },
      ],
      siblings: [],
      difficulty: null,
      titleSource: 'owner',
      titleSourceRef: null,
    },
  };
}

const conversation: ChiefContent = {
  ...chiefDefault,
  bound: true,
  threadTitle: 'Coordinator',
  threadId: 'chief-global',
  hasEarlier: true,
  stream: [
    {
      kind: 'user',
      id: 'home-c-ask-orb',
      text: 'Run the orb canary until it passes, then send the first real ticket through cairn.',
      projectId: HOME_C_CRED,
    },
    {
      kind: 'robot',
      id: 'home-c-reply-orb',
      seconds: '',
      paragraphs: [[{ text: 'Round 6 found no /work in the orb; fixed, round 7 is running.' }]],
    },
    {
      kind: 'task-card',
      id: 'home-c-card-orb',
      todoId: 'home-c-working-c',
      projectId: HOME_C_CRED,
      seq: 75,
      title: 'Orb canary round 7',
    },
    {
      kind: 'question',
      id: 'home-c-question',
      requestId: 'home-c-q1',
      status: 'pending',
      answers: null,
      questions: [
        {
          header: 'Relay model',
          question: 'relay-186 cannot run glm-5.3-flash. Which model should rerun it?',
          options: [
            { label: 'wokey · deepseek-v4.1-flash', description: 'Metered' },
            {
              label: 'Claude subscription',
              description: 'Verified, uses the subscription',
              recommended: true,
            },
            { label: 'Hold it', description: '' },
          ],
        },
      ],
    },
    {
      kind: 'user',
      id: 'home-c-ask-fold',
      text: 'Fold finished turns before review.',
      projectId: PROJECT_ID,
      createdAt: r7(20, 5),
    },
    {
      kind: 'robot',
      id: 'home-c-reply-fold',
      seconds: '',
      createdAt: r7(20, 5) + 4 * 60_000,
      paragraphs: [[{ text: 'Started it; the PR is up for your review.' }]],
    },
    {
      kind: 'task-card',
      id: 'home-c-card-fold',
      todoId: 'home-c-review',
      projectId: PROJECT_ID,
      seq: 2271,
      title: 'Fold finished turns into purpose and duration',
    },
  ],
  streamAt: [r7(20, 0), r7(20, 1), r7(20, 1), r7(20, 1), r7(20, 5), r7(20, 6), r7(20, 6)],
};

const planDetail = detailConfirm(false).detail;

interface MadeFileInput {
  fileName: string;
  at: number;
  projectId: string | null;
  task?: { id: string; title: string };
  versions?: number;
  sizeBytes?: number;
  archived?: boolean;
}

function madeFile(input: MadeFileInput): ArtifactListEntry {
  const id = `att-${input.fileName.replace(/[^a-z0-9]+/gi, '-').toLowerCase()}`;
  return {
    scopeKey: input.task?.id ?? 'thread:chief-home-c',
    fileName: input.fileName,
    kind: artifactKindOf(input.fileName),
    attachmentId: id,
    sizeBytes: input.sizeBytes ?? 48_000,
    versionCount: input.versions ?? 1,
    updatedAt: input.at,
    projectId: input.projectId,
    archived: input.archived ?? false,
    source:
      input.task === undefined
        ? { type: 'chat', threadId: 'chief-home-c', title: 'Coordinator' }
        : { type: 'task', todoId: input.task.id, title: input.task.title },
  };
}

export const homeC: FixtureSet = {
  ...boardDefault,
  resources: {
    skills: [],
    mcpServers: [],
    providerSources: [],
    machines: [
      {
        id: 'home-c-mac',
        kind: 'local',
        displayName: 'studioMac',
        registeredName: 'studioMac',
        online: true,
        chiefHost: true,
        runningSteps: 2,
        capabilities: {
          mcpServers: [],
          skills: [],
          accounts: signedInRunnerAccounts('home-c-mac'),
        },
      },
      {
        id: 'home-c-omarchy',
        kind: 'remote',
        displayName: 'omarchy',
        registeredName: 'omarchy',
        online: false,
      },
    ],
  },
  projectNames: { [PROJECT_ID]: 'cairn', [HOME_C_CRED]: 'Credential relay' },
  todos: [
    homeTodo('home-c-confirm', 2301, 'Connect a Claude subscription token', 'confirm', PROJECT_ID),
    homeTodo('home-c-failed', 74, 'Rerun the relay probe', 'failed', HOME_C_CRED),
    askedIn(
      homeTodo(
        'home-c-review',
        2271,
        'Fold finished turns into purpose and duration',
        'needs_input',
        PROJECT_ID,
      ),
      'home-c-ask-fold',
      'Fold finished turns before review.',
    ),
    homeTodo('home-c-working-a', 2302, 'Push for finished threads', 'building', PROJECT_ID),
    homeTodo('home-c-working-b', 2303, 'Serif greeting fix', 'planning', PROJECT_ID),
    askedIn(
      {
        ...homeTodo('home-c-working-c', 75, 'Orb canary round 7', 'building', HOME_C_CRED),
        context: { tokens: 62_000, contextWindow: 200_000 },
      },
      'home-c-ask-orb',
      'Run the orb canary until it passes, then send the first real ticket through cairn.',
      true,
    ),
    homeTodo('home-c-idle', 2240, 'Sidebar status groups', 'todo', PROJECT_ID),
    homeTodo('home-c-done', 2201, 'Unread dot on threads', 'done', PROJECT_ID),
  ],
  artifacts: [
    madeFile({
      fileName: 'unread-dot-acceptance-report.html',
      at: r7(18, 10),
      projectId: PROJECT_ID,
      task: { id: 'home-c-done', title: 'Unread dot on threads' },
      versions: 2,
    }),
  ],
  chief: conversation,
  chiefChannels: {
    [PROJECT_ID]: {
      ...conversation,
      threadTitle: 'cairn',
      threadId: 'chief-cairn',
      hasEarlier: false,
      stream: (conversation.stream ?? []).slice(4),
      streamAt: (conversation.streamAt ?? []).slice(4),
    },
  },
  details: {
    'home-c-confirm': detailConfirm(false).detail ?? { transcript: [] },
    'home-c-review': {
      ...(detailReview({ userMenuOpen: false, changesExpanded: false }).detail ?? {
        transcript: [],
      }),
      doc: planDetail?.doc,
    },
    'home-c-working-a': {
      ...(detailBuilding(true).detail ?? { transcript: [] }),
      usage: {
        rows: [usageRow('build-home-c-working-a', 38_000, 9_400, 310_000, 0.86)],
        machines: ['omarchy'],
      },
    },
    'home-c-working-c': {
      transcript: [{ kind: 'streaming', label: '处理中…' }],
      usage: {
        rows: [usageRow('build-home-c-working-c', 21_000, 6_200, 184_000, 0.47)],
        machines: ['omarchy'],
      },
    },
  },
  schedules: [
    scheduleOnce,
    {
      ...scheduleOnce,
      id: 'home-c-schedule-idle',
      todoId: 'home-c-idle',
      todo: {
        seqNum: 2240,
        title: 'Sidebar status groups',
        phase: 'todo',
        projectName: PROJECT_NAME,
        ownerId: 'u-xmon-dai',
      },
    },
    {
      ...scheduleOnce,
      id: 'home-c-schedule-running',
      projectId: HOME_C_CRED,
      todoId: 'home-c-working-c',
      todo: {
        seqNum: 75,
        title: 'Orb canary round 7',
        phase: 'building',
        projectName: PROJECT_NAME,
        ownerId: 'u-xmon-dai',
      },
    },
  ],
  now: r7(20, 30),
};

export const homeCEmpty: FixtureSet = {
  ...boardDefault,
  projectNames: { [PROJECT_ID]: 'cairn' },
  todos: [],
  artifacts: [],
  chief: { ...conversation, stream: [], streamAt: [], hasEarlier: false },
  now: r7(9, 0),
};

export const homeCQuiet: FixtureSet = {
  ...homeCEmpty,
  todos: [homeTodo('home-c-quiet-done', 2201, 'Unread dot on threads', 'done', PROJECT_ID)],
};

const MADE_DAY = '2026-09-24';

function madeTodo(
  id: string,
  seqNum: number,
  title: string,
  projectId: string,
  phaseAt: number,
): TodoRecord {
  return { ...homeTodo(id, seqNum, title, 'done', projectId), phaseAt, output: 'code' };
}

const MADE_TASKS = {
  guide: { id: 'made-today', title: 'Contributing guide' },
  overview: { id: 'made-yesterday', title: 'Repository overview' },
  relay: { id: 'made-credential', title: 'Relay probe report' },
  snake: { id: 'made-earlier', title: 'Snake web game' },
  onboarding: { id: 'made-archived', title: 'Retired onboarding checklist' },
};

export const homeCMade: FixtureSet = {
  ...homeC,
  todos: [
    ...(homeC.todos ?? []),
    madeTodo(MADE_TASKS.guide.id, 2310, MADE_TASKS.guide.title, PROJECT_ID, at(MADE_DAY, 19, 40)),
    madeTodo(
      MADE_TASKS.overview.id,
      2309,
      MADE_TASKS.overview.title,
      PROJECT_ID,
      at('2026-09-23', 15, 5),
    ),
    madeTodo(MADE_TASKS.relay.id, 78, MADE_TASKS.relay.title, HOME_C_CRED, at('2026-09-22', 11, 0)),
    madeTodo(
      MADE_TASKS.snake.id,
      2150,
      MADE_TASKS.snake.title,
      HOME_C_CRED,
      at('2026-09-12', 9, 30),
    ),
    {
      ...madeTodo(
        MADE_TASKS.onboarding.id,
        2101,
        MADE_TASKS.onboarding.title,
        PROJECT_ID,
        at('2026-09-02', 10, 0),
      ),
      archivedAt: at('2026-09-10', 10, 0),
    },
  ],
  artifacts: [
    madeFile({
      fileName: 'CONTRIBUTING.md',
      at: at(MADE_DAY, 19, 40),
      projectId: PROJECT_ID,
      task: MADE_TASKS.guide,
    }),
    madeFile({
      fileName: 'contributing-acceptance-report.html',
      at: at(MADE_DAY, 19, 38),
      projectId: PROJECT_ID,
      task: MADE_TASKS.guide,
      versions: 3,
    }),
    madeFile({ fileName: 'speed-explained.html', at: at(MADE_DAY, 16, 5), projectId: null }),
    madeFile({
      fileName: 'repo-map.mmd',
      at: at('2026-09-23', 15, 5),
      projectId: PROJECT_ID,
      task: MADE_TASKS.overview,
    }),
    madeFile({
      fileName: 'relay-probe-report.md',
      at: at('2026-09-22', 11, 0),
      projectId: HOME_C_CRED,
      task: MADE_TASKS.relay,
    }),
    madeFile({
      fileName: 'snake.html',
      at: at('2026-09-12', 9, 30),
      projectId: HOME_C_CRED,
      task: MADE_TASKS.snake,
    }),
    madeFile({
      fileName: 'onboarding-checklist.md',
      at: at('2026-09-02', 10, 0),
      projectId: PROJECT_ID,
      task: MADE_TASKS.onboarding,
      archived: true,
    }),
  ],
  now: at(MADE_DAY, 20, 30),
};

const HOUR_MS = 3_600_000;

export const homeCMachines: FixtureSet = {
  ...homeC,
  resources: {
    skills: [],
    mcpServers: [],
    providerSources: [],
    machines: [
      ...(homeC.resources?.machines ?? []),
      {
        id: 'home-c-studio',
        kind: 'remote',
        displayName: 'studio-linux',
        registeredName: 'studio-linux',
        online: true,
        runningSteps: 1,
      },
      {
        id: 'home-c-office',
        kind: 'local',
        displayName: 'Office Mac mini',
        registeredName: 'Office Mac mini',
        online: false,
        lastSeenAt: Date.now() - 2 * HOUR_MS,
      },
    ],
  },
};

// One runner per screen state for the 电脑 tab (plan S7, A17): this computer's browser, a live desktop, an asleep one with
// 唤醒, one connecting, one offline and one with no desktop stream yet. The desktop states are fixture data (P3).
export const homeCComputers: FixtureSet = {
  ...homeC,
  resources: {
    skills: [],
    mcpServers: [],
    providerSources: [],
    machines: [
      ...(homeC.resources?.machines ?? []).filter((machine) => machine.kind === 'local'),
      {
        id: 'cc-live',
        kind: 'remote',
        displayName: 'studio-linux',
        registeredName: 'studio-linux',
        online: true,
        runningSteps: 1,
      },
      {
        id: 'cc-asleep',
        kind: 'remote',
        displayName: 'Office iMac',
        registeredName: 'Office iMac',
        online: true,
      },
      {
        id: 'cc-connecting',
        kind: 'remote',
        displayName: 'build-box',
        registeredName: 'build-box',
        online: true,
      },
      {
        id: 'cc-offline',
        kind: 'remote',
        displayName: 'omarchy',
        registeredName: 'omarchy',
        online: false,
        lastSeenAt: Date.now() - 2 * HOUR_MS,
      },
      {
        id: 'cc-unavailable',
        kind: 'remote',
        displayName: 'tw-dev',
        registeredName: 'tw-dev',
        online: true,
      },
    ],
  },
  screens: {
    'cc-live': { state: 'live', image: '/screenshots/wide.png' },
    'cc-asleep': { state: 'asleep' },
    'cc-connecting': { state: 'connecting' },
  },
};

const MADE_MANY: [title: string, fileName: string][] = [
  ['Contributing guide', 'CONTRIBUTING.md'],
  ['Repository overview', 'repository-overview.md'],
  ['Release notes for 0.9', 'release-notes-0.9.md'],
  ['Relay probe report', 'relay-probe-report.html'],
  ['Retry budget table', 'retry-budget.csv'],
  ['Snake web game', 'snake.html'],
  ['Onboarding checklist', 'onboarding-checklist.md'],
  ['Queue latency chart', 'queue-latency.svg'],
  ['Settings search index', 'settings-search-index.csv'],
  ['Archive toast copy', 'archive-toast-copy.md'],
  ['Thread unread dot', 'thread-unread-dot.excalidraw'],
  ['Model routing table', 'model-routing-flow.mmd'],
  ['Machine offline banner', 'machine-offline-banner.svg'],
  ['changelog-generator.ts', 'changelog-generator.ts'],
  ['Export review notes', 'export-review-notes.md'],
];

export const homeCMadeMany: FixtureSet = {
  ...homeC,
  todos: [
    ...(homeC.todos ?? []),
    ...MADE_MANY.map(([title], index) =>
      madeTodo(
        `made-many-${index}`,
        2400 + index,
        title,
        index % 3 === 0 ? HOME_C_CRED : PROJECT_ID,
        at(MADE_DAY, 19, 40) - index * 14 * HOUR_MS,
      ),
    ),
  ],
  artifacts: MADE_MANY.map(([title, fileName], index) =>
    madeFile({
      fileName,
      at: at(MADE_DAY, 19, 40) - index * 14 * HOUR_MS,
      projectId: index % 3 === 0 ? HOME_C_CRED : PROJECT_ID,
      task: { id: `made-many-${index}`, title },
    }),
  ),
  now: at(MADE_DAY, 20, 30),
};

const MINUTE_MS = 60_000;

export const sessionsRef: FixtureSet = {
  ...homeC,
  resources: {
    skills: [],
    mcpServers: [],
    providerSources: [],
    machines: [
      {
        id: 'ref-macbook',
        kind: 'local',
        displayName: '工作室的 MacBook Air',
        registeredName: '工作室的 MacBook Air',
        online: true,
        runningSteps: 2,
      },
      {
        id: 'ref-huihui',
        kind: 'local',
        displayName: '办公室 Mac mini',
        registeredName: '办公室 Mac mini',
        online: false,
        lastSeenAt: Date.now() - 114 * MINUTE_MS,
      },
    ],
  },
};

const REF_DOCS: [title: string, fileName: string][] = [
  ['发布会演讲稿（15 分钟）与时长分配', '发布会演讲稿.md'],
  ['产品路线图梳理（负责人速读版）', 'roadmap-brief.md'],
  ['cairn 贡献指南', 'CONTRIBUTING.md'],
  ['仓库结构总览', 'repo-overview.md'],
  ['0.9 版本发布说明', 'release-notes-0.9.md'],
  ['中继探针复盘报告', 'relay-probe-postmortem.pdf'],
];

const REF_DESIGNS: [title: string, fileName: string][] = [
  ['卡片质感原型 + 自动更新', 'card-texture.svg'],
  ['Design System', 'design-system.svg'],
  ['设置页搜索草图', 'settings-search-sketch.svg'],
];

export const makeRef: FixtureSet = {
  ...homeC,
  todos: [
    ...(homeC.todos ?? []).filter((todo) => todo.phase !== 'done'),
    ...REF_DOCS.map(([title], index) =>
      madeTodo(
        `ref-doc-${index}`,
        2500 + index,
        title,
        PROJECT_ID,
        at(MADE_DAY, 2, 30) - index * 3 * HOUR_MS,
      ),
    ),
    ...REF_DESIGNS.map(([title], index) =>
      madeTodo(
        `ref-design-${index}`,
        2520 + index,
        title,
        PROJECT_ID,
        at('2026-09-18', 15, 0) - index * HOUR_MS,
      ),
    ),
    madeTodo('ref-other', 2530, '手帐模板', PROJECT_ID, at('2026-09-20', 10, 0)),
    madeTodo('ref-earlier-page', 2531, '0.8 版本发布落地页', PROJECT_ID, at('2026-09-08', 11, 0)),
  ],
  artifacts: [
    ...REF_DOCS.map(([title, fileName], index) =>
      madeFile({
        fileName,
        at: at(MADE_DAY, 2, 30) - index * 3 * HOUR_MS,
        projectId: PROJECT_ID,
        task: { id: `ref-doc-${index}`, title },
      }),
    ),
    ...REF_DESIGNS.map(([title, fileName], index) =>
      madeFile({
        fileName,
        at: at('2026-09-18', 15, 0) - index * HOUR_MS,
        projectId: PROJECT_ID,
        task: { id: `ref-design-${index}`, title },
      }),
    ),
    madeFile({
      fileName: 'journal-template.csv',
      at: at('2026-09-20', 10, 0),
      projectId: PROJECT_ID,
      task: { id: 'ref-other', title: '手帐模板' },
    }),
    madeFile({
      fileName: 'launch-0.8.html',
      at: at('2026-09-08', 11, 0),
      projectId: PROJECT_ID,
      task: { id: 'ref-earlier-page', title: '0.8 版本发布落地页' },
    }),
  ],
  now: at(MADE_DAY, 20, 30),
};

const RETRY_NOW = r7(20, 30);
const RETRY_AT = r7(20, 33);
const QUOTA_AT = r7(21, 38);

const retryWaiting: TodoRecord = {
  ...homeTodo('home-c-retry-waiting', 2321, '修复上游接口超时重试', 'failed', PROJECT_ID),
  section: 'working',
  retry: {
    state: 'scheduled',
    failureClass: 'transient',
    reasonCode: 'network',
    attempt: 2,
    nextRetryAt: RETRY_AT,
  },
};

const retryParked: TodoRecord = {
  ...homeTodo('home-c-retry-parked', 2322, '初始化工作区依赖', 'failed', PROJECT_ID),
  section: 'needs_input',
  retry: {
    state: 'parked',
    failureClass: 'permanent',
    reasonCode: 'setup_hook',
    attemptsMade: 0,
    detail: null,
  },
};

const quotaWaiting: TodoRecord = {
  ...homeTodo('home-c-quota-wait', 2323, '生成每周变更摘要', 'building', PROJECT_ID),
  quotaWait: {
    kind: 'quota',
    providerId: 'claude',
    label: 'Claude Pro',
    modelId: 'claude-sonnet-5-5',
    retryAfterMs: null,
    probeAt: QUOTA_AT,
  },
};

export const homeCRetry: FixtureSet = {
  ...homeCEmpty,
  todos: [retryParked, retryWaiting, quotaWaiting],
  details: {
    [retryWaiting.id]: {
      transcript: [
        { kind: 'user', text: '检查网关连接并重试失败的请求', at: '20:12' },
        {
          kind: 'fail',
          label: '自动重试中',
          labelVars: {},
          schedule: {
            key: '第 {attempt} 次 · 下次 {time}',
            vars: { time: formatRetryClock(RETRY_AT), attempt: 2 },
          },
          body: '',
          raw: 'fetch failed: ECONNRESET (upstream gateway closed the connection)',
        },
      ],
    },
    [retryParked.id]: {
      transcript: [
        { kind: 'user', text: '安装依赖并跑一遍测试', at: '20:05' },
        {
          kind: 'fail',
          label: '环境初始化失败，已停止自动重试',
          labelVars: {},
          body: '请修复项目的环境初始化脚本后重试。',
          raw: 'setup hook failed (exit 1): corepack: command not found',
        },
      ],
    },
    [quotaWaiting.id]: {
      transcript: [
        { kind: 'user', text: '汇总本周合并的改动', at: '20:20' },
        {
          kind: 'streaming',
          startedAt: RETRY_NOW - 304_000,
          quotaHeld: true,
          label: '{lane}：额度用完 · {probe} 恢复',
          labelVars: { lane: 'Claude Pro', probe: formatRetryWhen(QUOTA_AT) },
        },
      ],
    },
  },
  now: RETRY_NOW,
};
