import type {
  ArtifactNoteAnchor,
  ArtifactNoteRoute,
  DesiredHarnessVersions,
  EvidenceStore,
  Phase,
  ProjectColor,
  ProjectIcon,
  ProjectMergeConfig,
  ProjectModelOverrides,
  ProjectRepoKind,
  ProjectRepository,
  RouteOverride,
  StoredSubscriptionModels,
  TaskApp,
  TaskDecision,
  TaskRequest,
  TodoMode,
  TodoOutputKind,
  TodoSourceKind,
  TurnOrigin,
} from '@cairn/shared';
import type { AgentToolGroupId } from '@cairn/shared/client-api';
import { sql } from 'drizzle-orm';
import {
  check,
  index,
  integer,
  primaryKey,
  real,
  sqliteTable,
  text,
  uniqueIndex,
} from 'drizzle-orm/sqlite-core';
import { bool, type CoordinatorTurn, epochMs, json } from './helpers.js';

export const user = sqliteTable('user', {
  id: text('id').primaryKey(),
  displayName: text('displayName').notNull(),
  displayNameEdited: bool('displayNameEdited'),
  avatarUrl: text('avatarUrl'),
  locale: text('locale').$type<'zh' | 'en'>(),
  lastDesktopActiveAt: epochMs('lastDesktopActiveAt'),
});

export const team = sqliteTable('team', {
  id: text('id').primaryKey(),
  name: text('name').notNull(),
  createdAt: epochMs('createdAt').notNull(),
  plan: text('plan').notNull().default('free'),
  avatarStyle: text('avatarStyle'),
  defaultMachineId: text('defaultMachineId'),
  providerOrder: json<string[]>('providerOrder'),
  subscriptionModels: json<StoredSubscriptionModels>('subscriptionModels'),
  accountSwitchRunningSessions: text('accountSwitchRunningSessions').notNull().default('ask'),
  automaticAccountSwitching: bool('automaticAccountSwitching').notNull().default(false),
  desiredHarnessVersions: json<DesiredHarnessVersions | null>('desiredHarnessVersions'),
  agentToolGroups: json<Partial<Record<AgentToolGroupId, boolean>> | null>('agentToolGroups'),
  gitBranchPrefix: text('gitBranchPrefix').notNull().default('cairn'),
  gitAutoFixNewPrs: bool('gitAutoFixNewPrs').notNull().default(true),
  gitAutoArchiveMerged: bool('gitAutoArchiveMerged').notNull().default(false),
});

export const project = sqliteTable('project', {
  id: text('id').primaryKey(),
  name: text('name').notNull(),
  group: text('group'),
  teamId: text('teamId')
    .notNull()
    .references(() => team.id),
  evidenceStore: text('evidenceStore').$type<EvidenceStore>().notNull().default('attachments'),
  description: text('description'),
  instructions: text('instructions'),
  maxConcurrent: integer('maxConcurrent'),
  repoKind: text('repoKind').$type<ProjectRepoKind>(),
  repoName: text('repoName'),
  githubRepo: text('githubRepo'),
  localPath: text('localPath'),
  localMachineId: text('localMachineId'),
  preferredMachineId: text('preferredMachineId'),
  baseBranch: text('baseBranch'),
  repositories: json<ProjectRepository[] | null>('repositories'),
  shipInstruction: text('shipInstruction'),
  icon: text('icon').$type<ProjectIcon>(),
  color: text('color').$type<ProjectColor>(),
  archivedAt: epochMs('archivedAt'),
  modelOverrides: json<ProjectModelOverrides>('modelOverrides'),
  autonomy: json<Partial<ProjectMergeConfig> | null>('autonomy'),
  personalOwnerId: text('personalOwnerId').references(() => user.id),
});

export const todo = sqliteTable(
  'todo',
  {
    id: text('id').primaryKey(),
    teamId: text('teamId')
      .notNull()
      .references(() => team.id),
    projectId: text('projectId').references(() => project.id, { onDelete: 'set null' }),
    title: text('title').notNull(),
    spec: text('spec').notNull().default(''),
    correctionRequired: bool('correctionRequired').notNull().default(false),
    phase: text('phase').$type<Phase>().notNull().default('todo'),
    phaseAt: epochMs('phaseAt').notNull(),
    archivedAt: epochMs('archivedAt'),
    seqNum: integer('seqNum').notNull(),
    orderIndex: real('orderIndex').notNull().default(0),
    routeOverride: json<RouteOverride | null>('routeOverride'),
    latestBuildId: text('latestBuildId'),
    lastRunAt: epochMs('lastRunAt'),
    hasChanges: bool('hasChanges').notNull().default(false),
    hasPlan: bool('hasPlan').notNull().default(false),
    sourceTodo: text('sourceTodo'),
    blockedBy: json<string[]>('blockedBy'),
    v: integer('v').notNull().default(1),
    createdBy: text('createdBy'),
    ownerId: text('ownerId'),
    turnOrigin: text('turnOrigin').$type<TurnOrigin>(),
    sourceBuildId: text('sourceBuildId'),
    sourceKind: text('sourceKind').$type<TodoSourceKind | null>(),
    sourceRef: text('sourceRef'),
    issueState: text('issueState').$type<'open' | 'closed' | null>(),
    supersededBy: text('supersededBy'),
    output: text('output').$type<TodoOutputKind>().notNull().default('code'),
    mode: text('mode').$type<TodoMode>().notNull().default('execute'),
    decisions: json<TaskDecision[]>('decisions').notNull().default(sql`'[]'`),
    lastNotifiedOwner: text('lastNotifiedOwner').default('none'),
    lastNotifiedWork: text('lastNotifiedWork').default(''),
    coordinatorTurn: json<CoordinatorTurn>('coordinatorTurn'),
    userSpecAttachmentIds: json<string[]>('userSpecAttachmentIds').notNull().default(sql`'[]'`),
    userMessageAttachmentIds: json<string[]>('userMessageAttachmentIds')
      .notNull()
      .default(sql`'[]'`),
    request: json<TaskRequest | null>('request'),
    app: json<TaskApp | null>('app'),
    mergeRequestMessageId: text('mergeRequestMessageId'),
  },
  (t) => [
    index('todo_phase_idx').on(t.phase),
    index('todo_teamId_archivedAt_idx').on(t.teamId, t.archivedAt),
    index('todo_latestBuildId_idx').on(t.latestBuildId),
    index('todo_projectId_idx').on(t.projectId),
  ],
);

export const todoTransition = sqliteTable(
  'todo_transition',
  {
    id: text('id').primaryKey(),
    todoId: text('todoId')
      .notNull()
      .references(() => todo.id, { onDelete: 'cascade' }),
    fromPhase: text('fromPhase').$type<Phase>().notNull(),
    toPhase: text('toPhase').$type<Phase>().notNull(),
    cause: text('cause').$type<'stop' | 'manual'>(),
    at: epochMs('at').notNull(),
  },
  (t) => [index('todo_transition_todo_idx').on(t.todoId, t.at)],
);

export const taskIssueClose = sqliteTable('task_issue_close', {
  id: text('id').primaryKey(),
  teamId: text('teamId')
    .notNull()
    .references(() => team.id),
  sourceRef: text('sourceRef').notNull(),
  comment: text('comment').notNull(),
  createdAt: epochMs('createdAt').notNull(),
});

export const githubLabel = sqliteTable('github_label', {
  id: text('id').primaryKey(),
  projectId: text('projectId')
    .notNull()
    .references(() => project.id, { onDelete: 'cascade' }),
  name: text('name').notNull(),
  color: text('color').notNull().default('#6366f1'),
  createdAt: epochMs('createdAt').notNull().default(0),
  v: integer('v').notNull().default(1),
});

export const todoGithubLabel = sqliteTable(
  'todo_github_label',
  {
    todoId: text('todoId')
      .notNull()
      .references(() => todo.id, { onDelete: 'cascade' }),
    labelId: text('labelId')
      .notNull()
      .references(() => githubLabel.id, { onDelete: 'cascade' }),
  },
  (t) => [primaryKey({ columns: [t.todoId, t.labelId] })],
);

export const todoRun = sqliteTable(
  'todo_run',
  {
    todoId: text('todoId')
      .notNull()
      .references(() => todo.id, { onDelete: 'cascade' }),
    runId: text('runId').notNull(),
    createdAt: epochMs('createdAt').notNull(),
  },
  (t) => [primaryKey({ columns: [t.todoId, t.runId] }), index('todo_run_runId_idx').on(t.runId)],
);

export const attachment = sqliteTable('attachment', {
  todoId: text('todoId'),
  sha256: text('sha256'),
  id: text('id').primaryKey(),
  teamId: text('teamId')
    .notNull()
    .references(() => team.id),
  createdBy: text('createdBy').notNull(),
  fileName: text('fileName').notNull(),
  mimeType: text('mimeType').notNull(),
  sizeBytes: integer('sizeBytes').notNull(),
  storageKey: text('storageKey').notNull(),
  grantId: text('grantId').notNull(),
  scope: text('scope').$type<'spec' | 'message' | 'deliverable' | 'design'>().notNull(),
  status: text('status')
    .$type<'pending' | 'received' | 'ready' | 'failed' | 'expired'>()
    .notNull()
    .default('pending'),
  createdAt: epochMs('createdAt').notNull(),
});

export const composerDraft = sqliteTable(
  'composer_draft',
  {
    id: text('id').primaryKey(),
    teamId: text('teamId')
      .notNull()
      .references(() => team.id, { onDelete: 'cascade' }),
    userId: text('userId')
      .notNull()
      .references(() => user.id, { onDelete: 'cascade' }),
    scope: text('scope').notNull(),
    content: text('content').notNull(),
    updatedAt: epochMs('updatedAt').notNull(),
  },
  (t) => [uniqueIndex('composer_draft_owner_scope_idx').on(t.teamId, t.userId, t.scope)],
);

export const artifactNote = sqliteTable(
  'artifact_note',
  {
    id: text('id').primaryKey(),
    teamId: text('teamId')
      .notNull()
      .references(() => team.id, { onDelete: 'cascade' }),
    userId: text('userId')
      .notNull()
      .references(() => user.id, { onDelete: 'cascade' }),
    scopeKey: text('scopeKey').notNull(),
    fileName: text('fileName').notNull(),
    versionLabel: text('versionLabel'),
    n: integer('n').notNull(),
    anchor: json<ArtifactNoteAnchor>('anchor').notNull(),
    body: text('body').notNull(),
    token: text('token').notNull(),
    attachmentKey: text('attachmentKey').notNull(),
    route: json<ArtifactNoteRoute>('route').notNull(),
    createdAt: epochMs('createdAt').notNull(),
    sentAt: epochMs('sentAt'),
  },
  (t) => [index('artifact_note_owner_idx').on(t.teamId, t.userId)],
);

export const teamTopModels = sqliteTable('team_top_models', {
  teamId: text('teamId')
    .primaryKey()
    .references(() => team.id, { onDelete: 'cascade' }),
  models: text('models').notNull(),
  updatedAt: epochMs('updatedAt').notNull(),
  autoOrganize: bool('autoOrganize').notNull().default(false),
  autoOrganizeIntervalHours: integer('autoOrganizeIntervalHours').notNull().default(168),
  lastOrganizedAt: epochMs('lastOrganizedAt'),
  lastInputFingerprint: text('lastInputFingerprint'),
});

export const modelFactCache = sqliteTable('model_fact_cache', {
  cacheKey: text('cacheKey').primaryKey(),
  provider: text('provider').notNull(),
  modelId: text('modelId').notNull(),
  source: text('source').$type<'web' | 'unknown'>().notNull(),
  summary: text('summary'),
  sourceUrl: text('sourceUrl'),
  fetchedAt: epochMs('fetchedAt').notNull(),
  expiresAt: epochMs('expiresAt').notNull(),
});

export const dataMigration = sqliteTable('data_migration', {
  id: text('id').primaryKey(),
  doneAt: epochMs('doneAt').notNull(),
  detail: text('detail').notNull(),
});

export const clientMessage = sqliteTable(
  'client_message',
  {
    scopeId: text('scopeId').notNull(),
    clientMessageId: text('clientMessageId').notNull(),
    response: json<unknown>('response'),
    createdAt: epochMs('createdAt').notNull(),
  },
  (t) => [primaryKey({ columns: [t.scopeId, t.clientMessageId] })],
);

export const deployLease = sqliteTable(
  'deploy_lease',
  {
    id: text('id').primaryKey(),
    owner: text('owner').notNull(),
    status: text('status').$type<'accepting' | 'draining'>().notNull(),
    expiresAt: epochMs('expiresAt').notNull(),
  },
  (t) => [check('deploy_lease_status', sql`${t.status} in ('accepting', 'draining')`)],
);

export const hostedCleanupOutbox = sqliteTable(
  'hosted_cleanup_outbox',
  {
    id: text('id').primaryKey(),
    teamId: text('teamId')
      .notNull()
      .references(() => team.id, { onDelete: 'cascade' }),
    projectId: text('projectId').notNull(),
    repoName: text('repoName').notNull(),
    state: text('state').$type<'pending' | 'retrying' | 'conflict' | 'done'>().notNull(),
    attempts: integer('attempts').notNull().default(0),
    nextAttemptAt: epochMs('nextAttemptAt').notNull(),
    lastError: text('lastError'),
  },
  (t) => [
    uniqueIndex('hosted_cleanup_unresolved_idx')
      .on(t.teamId, t.repoName)
      .where(sql`${t.state} != 'done'`),
  ],
);

export const externalEffect = sqliteTable(
  'external_effect',
  {
    id: text('id').primaryKey(),
    teamId: text('teamId')
      .notNull()
      .references(() => team.id, { onDelete: 'cascade' }),
    scopeKind: text('scopeKind')
      .$type<'todo' | 'build' | 'step' | 'chiefThread' | 'imConnection' | 'team'>()
      .notNull(),
    scopeId: text('scopeId').notNull(),
    stepId: text('stepId'),
    claimGeneration: epochMs('claimGeneration'),
    kind: text('kind').notNull(),
    dedupeKey: text('dedupeKey').notNull(),
    payload: json<unknown>('payload').notNull(),
    state: text('state')
      .$type<'pending' | 'sending' | 'delivered' | 'failed' | 'interrupted' | 'cancelled'>()
      .notNull(),
    dueAt: epochMs('dueAt').notNull(),
    claimedAt: epochMs('claimedAt'),
    claimFence: epochMs('claimFence'),
    attempts: integer('attempts').notNull().default(0),
    lastError: text('lastError'),
    receipt: json<unknown>('receipt'),
    createdAt: epochMs('createdAt').notNull(),
    updatedAt: epochMs('updatedAt').notNull(),
  },
  (t) => [
    uniqueIndex('external_effect_dedupe_idx').on(t.dedupeKey),
    index('external_effect_state_due_idx').on(t.state, t.dueAt),
    index('external_effect_scope_idx').on(t.scopeKind, t.scopeId),
    check(
      'external_effect_state',
      sql`${t.state} in ('pending', 'sending', 'delivered', 'failed', 'interrupted', 'cancelled')`,
    ),
  ],
);

export const conversationWorkspaceSnapshot = sqliteTable(
  'conversation_workspace_snapshot',
  {
    conversationId: text('conversationId').primaryKey(),
    teamId: text('teamId')
      .notNull()
      .references(() => team.id, { onDelete: 'cascade' }),
    version: integer('version').notNull().default(0),
    manifestJson: text('manifestJson').notNull(),
    totalBytes: integer('totalBytes').notNull().default(0),
    fileCount: integer('fileCount').notNull().default(0),
    updatedByMachineId: text('updatedByMachineId'),
    updatedAt: epochMs('updatedAt').notNull(),
  },
  (t) => [
    index('conversation_workspace_snapshot_team_idx').on(t.teamId),
    check('conversation_workspace_snapshot_version', sql`${t.version} >= 0`),
    check('conversation_workspace_snapshot_bytes', sql`${t.totalBytes} >= 0`),
    check('conversation_workspace_snapshot_count', sql`${t.fileCount} >= 0`),
  ],
);
