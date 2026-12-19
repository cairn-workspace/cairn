import type { ChatChart, DiffGlance, FsListResult, ProjectRecord } from '@cairn/shared';
import type { ChiefQuestionItem } from '../../src/coordinator/question-item.js';
import type { MentionGroups } from '../../src/overlay/mention-token.js';
import type { FixtureSet, TodoRecord } from '../../src/types/records.js';

export const NOW = Date.parse('2026-10-31T14:00:00+08:00');
const MIN = 60_000;
const HOUR = 60 * MIN;

export const TEAM = 'gallery-team';
export const PROJECT = 'gallery-project';
export const PROJECT_TITLE = 'cairn';

const BUILDER = { id: 'builder', displayName: 'builder' };

let seq = 40;

export function todo(patch: Partial<TodoRecord> & Pick<TodoRecord, 'title' | 'phase'>): TodoRecord {
  seq += 1;
  const started = patch.phase !== 'todo';
  return {
    id: `gallery-${seq}`,
    teamId: TEAM,
    projectId: PROJECT,
    spec: patch.title,
    phaseAt: NOW - 12 * MIN,
    seqNum: seq,
    orderIndex: seq,
    assignment: started ? { agentId: BUILDER.id } : null,
    agent: started ? BUILDER : null,
    latestBuildId: started ? `build-${seq}` : null,
    oarSessionId: started ? `build-${seq}` : null,
    lastRunAt: started ? NOW - 20 * MIN : null,
    hasChanges: patch.phase === 'done',
    hasPlan: patch.phase === 'confirm' || patch.phase === 'done',
    buildHistory: [],
    sourceTodo: null,
    v: 1,
    sourceKind: null,
    sourceRef: null,
    ...patch,
  };
}

export const CARD_FACES: { label: string; todo: TodoRecord }[] = [
  {
    label: 'To start',
    todo: todo({
      title: 'Add a dark mode toggle to settings',
      phase: 'todo',
      phaseAt: NOW - 3 * HOUR,
    }),
  },
  {
    label: 'To start, next in line',
    todo: todo({ title: 'Split the schedules page into tabs', phase: 'todo' }),
  },
  {
    label: 'To start, older',
    todo: todo({ title: 'Rename the API keys page', phase: 'todo' }),
  },
  {
    label: 'Queued',
    todo: todo({ title: 'Upgrade the test runner', phase: 'queued', phaseAt: NOW - 2 * MIN }),
  },
  {
    label: 'Planning',
    todo: todo({
      title: 'Cache the project file tree',
      phase: 'planning',
      phaseAt: NOW - 5 * MIN,
    }),
  },
  {
    label: 'Building',
    todo: todo({
      title: 'Fix the stale branch badge on cards',
      phase: 'building',
      phaseAt: NOW - MIN,
    }),
  },
  {
    label: 'Waiting on quota',
    todo: todo({
      title: 'Translate the onboarding copy',
      phase: 'building',
      quotaWait: {
        kind: 'quota',
        providerId: 'claude',
        label: 'Claude',
        modelId: 'claude-sonnet-5-5',
        retryAfterMs: 30 * MIN,
        probeAt: NOW + 30 * MIN,
      },
    }),
  },
  {
    label: 'Waiting on a machine',
    todo: todo({
      title: 'Rebuild the search index',
      phase: 'queued',
      waitingOn: { on: 'machine', retryAt: null },
    }),
  },
  {
    label: 'Failed',
    todo: todo({
      title: 'Migrate the schedules table',
      phase: 'failed',
      phaseAt: NOW - 40 * MIN,
    }),
  },
  {
    label: 'Waiting on you',
    todo: todo({ title: 'Choose the export format', phase: 'needs_input' }),
  },
  {
    label: 'Confirm plan',
    todo: todo({
      title: 'Add retries to the webhook sender',
      phase: 'confirm',
      chiefCreated: true,
    }),
  },
  {
    label: 'Review',
    todo: todo({
      title: 'Paginate the GitHub issues dialog',
      phase: 'done',
      phaseAt: NOW - 25 * MIN,
    }),
  },
  {
    label: 'Done',
    todo: todo({
      title: 'Remove the legacy token page',
      phase: 'done',
      phaseAt: NOW - 26 * HOUR,
    }),
  },
  {
    label: 'Canceled',
    todo: todo({
      title: 'Prototype a mobile layout',
      phase: 'closed',
      phaseAt: NOW - 3 * 24 * HOUR,
    }),
  },
  {
    label: 'With tag and cost',
    todo: todo({
      title: 'Fix the composer losing the draft on reload',
      phase: 'done',
      usageCost: { input: 0.42, output: 0.81, cacheRead: 0.12, cacheWrite: 0.06, total: 1.41 },
    }),
  },
  {
    label: 'Unpriced cost, long title',
    todo: todo({
      title:
        'Make the board remember which column was scrolled and restore it after a reload, including the done column',
      phase: 'building',
      usageCost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0, priced: false },
    }),
  },
];

export const BOARD_FIXTURE: FixtureSet = {
  now: NOW,
  todos: [
    todo({ title: 'Add a dark mode toggle to settings', phase: 'todo', orderIndex: 1 }),
    todo({
      title: 'Document the release checklist',
      phase: 'todo',
      orderIndex: 2,
    }),
    todo({ title: 'Fix the stale branch badge on cards', phase: 'building', phaseAt: NOW - MIN }),
    todo({ title: 'Upgrade the test runner', phase: 'queued', phaseAt: NOW - 2 * MIN }),
    todo({ title: 'Migrate the schedules table', phase: 'failed', phaseAt: NOW - 4 * MIN }),
    todo({
      title: 'Add retries to the webhook sender',
      phase: 'confirm',
      phaseAt: NOW - 6 * MIN,
    }),
    todo({
      title: 'Paginate the GitHub issues dialog',
      phase: 'done',
      phaseAt: NOW - 8 * MIN,
    }),
    todo({ title: 'Remove the legacy token page', phase: 'done', phaseAt: NOW - HOUR }),
  ],
  projectNames: { [PROJECT]: PROJECT_TITLE },
};

export const MENTION_GROUPS: MentionGroups = {
  todo: [],
  skill: [
    { id: 'frontend-design', label: 'frontend-design', subtitle: 'Distinctive UI direction' },
    { id: 'verify', label: 'verify', subtitle: 'Prove a change works' },
  ],
  agent: [
    { id: 'builder', label: 'builder', subtitle: 'claude-sonnet-5-5' },
    { id: 'reviewer', label: 'reviewer', subtitle: 'gpt-6.1-sol' },
  ],
  project: [
    { id: PROJECT, label: PROJECT_TITLE },
    { id: 'docs-site', label: 'docs-site' },
  ],
  machine: [{ id: 'studio-mac', label: 'studio-mac', subtitle: 'Online' }],
};

export const QUESTION_PENDING: ChiefQuestionItem = {
  kind: 'question',
  requestId: 'req-1',
  status: 'pending',
  questions: [
    {
      header: 'Scope',
      question: 'Should the export include archived tasks?',
      options: [
        { label: 'Only active tasks', description: 'Smaller file, matches the board' },
        { label: 'Everything', description: 'Includes archived and canceled tasks' },
      ],
    },
    {
      header: 'Format',
      question: 'Which formats do you need?',
      multiSelect: true,
      options: [{ label: 'CSV' }, { label: 'JSON' }, { label: 'Markdown' }],
    },
  ],
  answers: null,
};

export const QUESTION_ANSWERED: ChiefQuestionItem = {
  ...QUESTION_PENDING,
  requestId: 'req-2',
  status: 'answered',
  answers: [
    { header: 'Scope', choices: ['Only active tasks'] },
    { header: 'Format', choices: ['CSV', 'JSON'] },
  ],
};

export const QUESTION_CANCELLED: ChiefQuestionItem = {
  ...QUESTION_PENDING,
  requestId: 'req-3',
  status: 'cancelled',
};

export const BRANCHES = {
  defaultBranch: 'main',
  branches: [
    { name: 'main', isDefault: true },
    { name: 'release', isDefault: false },
    { name: 'next', isDefault: false },
  ],
};

export const GALLERY_PROJECT: ProjectRecord = {
  id: PROJECT,
  name: PROJECT_TITLE,
  teamId: TEAM,
  evidenceStore: 'repository',
  repoKind: 'github',
  githubRepo: 'xiechimon/cairn',
  baseBranch: 'release',
  landingMode: 'branch',
};

export const FS_ROOT = '/Users/you/code';

export function fsListing(path: string): FsListResult {
  const depth = path.split('/').filter(Boolean).length;
  return {
    path,
    truncated: false,
    entries:
      depth > 4
        ? []
        : [
            { name: 'cairn', git: true },
            { name: 'docs-site', git: true },
            { name: 'scratch', git: false },
            { name: '.config', git: false },
          ],
  };
}

export const REPLY_GLANCE: DiffGlance = {
  path: 'apps/server/src/services/coupon-split.ts',
  lines: [
    { kind: 'context', old: 15, new: 15, text: 'export function splitCoupon(lines, coupon) {' },
    {
      kind: 'del',
      old: 16,
      text: '  return lines.map((line) => roundCents(line.total * coupon.rate))',
    },
    {
      kind: 'add',
      new: 16,
      text: '  const orderTotal = lines.reduce((sum, line) => sum + line.total, 0)',
    },
    {
      kind: 'add',
      new: 17,
      text: '  return settleRemainder(lines, roundCents(orderTotal * coupon.rate))',
    },
    {
      kind: 'note',
      text: 'The discount is now taken once per order, then split across the lines.',
    },
    { kind: 'context', old: 17, new: 18, text: '}' },
  ],
};

export const REPLY_CHART: ChatChart = {
  type: 'bar',
  title: 'p95 latency, before and after',
  unit: 'ms',
  categories: ['Task list', 'Build detail', 'Search'],
  series: [
    { name: 'Before', values: [820, 1240, 960], role: 'before' },
    { name: 'After', values: [210, 380, 450], role: 'after' },
  ],
  summary: 'The three endpoints dropped 64% on average.',
};
