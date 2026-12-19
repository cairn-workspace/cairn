import type { FixtureSet, TodoRecord } from '../src/types/records.js';
import { legacyReview, PROJECT_ID, probeTodo, r7 } from './core.js';
import { RESOURCES } from './resources.js';

const CAIRN_PROJECT = 'chief-draft-cairn';
const READ_REPO_ID = 'chief-draft-read-repo';

const readRepo: TodoRecord = {
  ...probeTodo('building', r7(11, 22)),
  id: READ_REPO_ID,
  seqNum: 12,
  title: '查看 cairn 仓库（测试）',
  spec: '查看 cairn 仓库（测试）',
  projectId: CAIRN_PROJECT,
  latestBuildId: `build-${READ_REPO_ID}`,
  oarSessionId: `build-${READ_REPO_ID}`,
  section: 'working',
  owner: null,
};

export const chiefDraft: FixtureSet = {
  todos: [readRepo, legacyReview],
  now: r7(11, 22) + 42_000,
  projectNames: { [CAIRN_PROJECT]: 'cairn', [PROJECT_ID]: 'r3-lifecycle' },
  chief: {
    bound: true,
    modelSlot: 'claude-sonnet-5 · 默认',
    threadTitle: 'Coordinator',
    threadId: 'chief-global',
    running: true,
    noRunningTurn: true,
    runningTool: 'bash',
    stream: [
      {
        kind: 'robot',
        id: 'chief-draft-ask-name',
        markdown: 'cairn 的完整名字是什么，比如 用户名/cairn？',
        seconds: '',
        createdAt: r7(11, 10),
      },
      {
        kind: 'user',
        id: 'chief-draft-name',
        text: 'xiechimon/cairn，加吧',
        createdAt: r7(11, 11),
      },
      {
        kind: 'user',
        id: 'chief-draft-ask-read',
        text: '帮我看一遍这个仓库，建一个测试任务',
        createdAt: r7(11, 22),
      },
      {
        kind: 'robot',
        id: 'chief-draft-reply',
        markdown: `已把 xiechimon/cairn 加进来，测试任务 [查看 cairn 仓库（测试）](todo:${READ_REPO_ID}) 也建好了，正在读仓库。\n\n读完后我会汇报技术栈和最近的提交，你确认后再标记完成。`,
        seconds: '',
        createdAt: r7(11, 22) + 20_000,
      },
      {
        kind: 'task-card',
        id: 'chief-draft-card',
        todoId: READ_REPO_ID,
        projectId: null,
        seq: null,
        title: '查看 cairn 仓库（测试）',
      },
      { kind: 'streaming', seconds: 42, label: '处理中…' },
    ],
    quickReplies: ['好，等你汇报', '先只看 README'],
    context: {
      tokens: 24_000,
      contextWindow: 200_000,
      compactAt: 70_000,
      cache: { read: 21_600, write: 1_200, input: 1_200 },
    },
  },
};

const ACME_WEB = 'sidebar-ref-acme-web';
const ACME_API = 'sidebar-ref-acme-api';

const acmeReview: TodoRecord = {
  ...legacyReview,
  id: 'sidebar-ref-acme-review',
  seqNum: 14,
  title: '给 acme-api 的限流加一组回归测试',
  spec: '给 acme-api 的限流加一组回归测试',
  projectId: ACME_API,
  phase: 'needs_input',
  section: 'needs_input',
};

export const sidebarRef: FixtureSet = {
  ...chiefDraft,
  todos: [readRepo, acmeReview],
  projectNames: {
    [CAIRN_PROJECT]: 'cairn',
    [PROJECT_ID]: 'r3-lifecycle',
    [ACME_WEB]: 'acme-web',
    [ACME_API]: 'acme-api',
  },
  projectGroups: { [ACME_WEB]: '客户', [ACME_API]: '客户' },
  resources: RESOURCES,
};

// Fixture for the sidebar's direction A (owner pick 2026-12-11): the prototype's list, one project running, two tasks
// waiting on the owner (the Coordinator's count), a long name that truncates, and a glyph per project.
const A_PIPELINE = 'sidebar-a-pipeline';
const A_LEDGER = 'sidebar-a-ledger';
const A_DOTFILES = 'sidebar-a-dotfiles';
const A_PAPERS = 'sidebar-a-papers';
const A_OPS = 'sidebar-a-ops';

const aRunning: TodoRecord = {
  ...readRepo,
  id: 'sidebar-a-r3-run',
  seqNum: 21,
  title: '跑一遍 r3 生命周期探针',
  spec: '跑一遍 r3 生命周期探针',
  projectId: PROJECT_ID,
  latestBuildId: 'build-sidebar-a-r3-run',
  oarSessionId: 'build-sidebar-a-r3-run',
};

const aLedgerAsk: TodoRecord = {
  ...acmeReview,
  id: 'sidebar-a-ledger-ask',
  seqNum: 3,
  title: '确认十二月的记账分类',
  spec: '确认十二月的记账分类',
  projectId: A_LEDGER,
};

const aPapersAsk: TodoRecord = {
  ...acmeReview,
  id: 'sidebar-a-papers-ask',
  seqNum: 7,
  title: '选下周要读的两篇论文',
  spec: '选下周要读的两篇论文',
  projectId: A_PAPERS,
};

export const sidebarA: FixtureSet = {
  ...chiefDraft,
  todos: [aRunning, aLedgerAsk, aPapersAsk],
  projectNames: {
    [PROJECT_ID]: 'r3-lifecycle',
    [CAIRN_PROJECT]: 'cairn',
    [A_PIPELINE]: '后端开发与端到端验收流水线整理',
    [A_LEDGER]: '家庭账本',
    [A_DOTFILES]: 'dotfiles',
    [A_PAPERS]: '论文阅读笔记',
    [A_OPS]: 'gcloud-tw ops',
  },
  projectAvatars: {
    [PROJECT_ID]: { icon: 'activity' },
    [CAIRN_PROJECT]: { icon: 'mountain' },
    [A_PIPELINE]: { icon: 'server' },
    [A_LEDGER]: { icon: 'book-open' },
    [A_DOTFILES]: { icon: 'terminal' },
    [A_PAPERS]: { icon: 'graduation-cap' },
    [A_OPS]: { icon: 'cloud' },
  },
  resources: RESOURCES,
};
