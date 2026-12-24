import type {
  BuildStop,
  DocumentDiffFile,
  EvidenceStore,
  ModelRef,
  Phase,
  PrMergeState,
  PrPanelState,
  RetryFailureClass,
  RetryReasonCode,
  StepActivity,
  StepFailureCode,
  StepFailureDetail,
  TranscriptUserOrigin,
  TriggerSource,
} from '@cairn/shared';
import { sql } from 'drizzle-orm';
import {
  index,
  integer,
  primaryKey,
  real,
  sqliteTable,
  text,
  uniqueIndex,
} from 'drizzle-orm/sqlite-core';
import { chiefThread } from './chief.js';
import { team, todo } from './core.js';
import { bool, epochMs, json, type MessageFileSource } from './helpers.js';

export const build = sqliteTable(
  'build',
  {
    id: text('id').primaryKey(),
    todoId: text('todoId')
      .notNull()
      .references(() => todo.id, { onDelete: 'cascade' }),
    withPlan: bool('withPlan').notNull(),
    prevPhase: text('prevPhase').$type<Phase | null>(),
    afterStopPhase: text('afterStopPhase').$type<'done' | 'keep' | null>(),
    triggerSource: text('triggerSource').$type<TriggerSource>().notNull(),
    scheduledBy: text('scheduledBy'),
    planDocId: text('planDocId'),
    errorMessage: text('errorMessage'),
    failureCode: text('failureCode').$type<StepFailureCode | null>(),
    failureDetail: json<StepFailureDetail>('failureDetail'),
    prUrl: text('prUrl'),
    prNumber: integer('prNumber'),
    changes: json<DocumentDiffFile[] | { files: DocumentDiffFile[]; changed: true }>('changes'),
    diffHash: text('diffHash'),
    baseSha: text('baseSha'),
    harnessHash: text('harnessHash'),
    reportAttachmentId: text('reportAttachmentId'),
    reportLine: text('reportLine'),
    evidenceStore: text('evidenceStore').$type<EvidenceStore>(),
    stop: json<BuildStop | null>('stop'),
    retryAttempt: integer('retryAttempt').notNull().default(0),
    retryClass: text('retryClass').$type<RetryFailureClass | null>(),
    retryNextAt: epochMs('retryNextAt'),
    retryParkReason: text('retryParkReason').$type<RetryReasonCode | null>(),
    quotaResumeArmed: integer('quotaResumeArmed', { mode: 'boolean' }).notNull().default(false),
    createdAt: epochMs('createdAt').notNull(),
  },
  (t) => [index('build_todoId_idx').on(t.todoId), index('build_createdAt_idx').on(t.createdAt)],
);

export interface QuotaWaitRow {
  kind: 'quota' | 'capacity';
  providerId: string;
  label: string | null;
  reason: string;
  retryAfterMs: number | null;
  firstSeenAt: number;
  lastAt: number;
  attempts: number;
  probeAt: number;
  userResumeAt?: number | null;
  source?: 'claude_rate_limit' | 'subscription_policy';
}

export interface StepFallbackRow {
  model: ModelRef | null;
  tried: string[];
  zeroUsageRetried: boolean;
}

export interface StepRanModel extends ModelRef {
  thinkingLevel?: string | null;
}

export type StepStallCause = 'permission_wait' | 'missing_tools' | 'quota' | 'dead_turn';

export interface StepStallActivity {
  phase: string;
  stallSignal?: 'quota' | 'capacity' | 'missing_tools' | 'permission';
  attempt?: number;
  detail?: string;
  firstSeenAt: number;
  at: number;
}

export interface StepStallMeta {
  recoveryCount?: number;
  lastCause?: StepStallCause;
  lastRecoveredAt?: number;
  lastRecoveredFromMachineId?: string | null;
  reportedAt?: number;
  reportedFingerprint?: string;
  activity?: StepStallActivity;
  liveActivity?: StepActivity;
  failureMessage?: string;
}

export const toolResult = sqliteTable(
  'tool_result',
  {
    id: text('id').primaryKey().notNull(),
    threadId: text('threadId').notNull(),
    stepId: text('stepId').notNull(),
    toolName: text('toolName').notNull(),
    body: text('body').notNull(),
    createdAt: integer('createdAt').notNull(),
  },
  (t) => [index('tool_result_thread_idx').on(t.threadId)],
);

export const message = sqliteTable(
  'message',
  {
    id: text('id').primaryKey(),
    conversationId: text('conversationId').notNull(),
    role: text('role').$type<'system' | 'user' | 'assistant'>().notNull(),
    content: json<unknown>('content').notNull(),
    createdAt: epochMs('createdAt').notNull(),
    actor: text('actor'),
    origin: text('origin').$type<TranscriptUserOrigin>(),
    typedAt: epochMs('typedAt'),
    sentByAgent: integer('sentByAgent', { mode: 'boolean' }),
    clientMessageId: text('clientMessageId'),
    fileSource: json<MessageFileSource | null>('fileSource'),
  },
  (t) => [
    index('message_createdAt_idx').on(t.createdAt),
    index('message_conversationId_idx').on(t.conversationId),
    index('message_conversation_created_idx').on(t.conversationId, t.createdAt),
    index('message_conversation_role_created_idx').on(t.conversationId, t.role, t.createdAt),
  ],
);

export const plan = sqliteTable('plan', {
  id: text('id').primaryKey(),
  buildId: text('buildId')
    .notNull()
    .references(() => build.id, { onDelete: 'cascade' }),
  version: integer('version').notNull().default(1),
  content: text('content').notNull().default(''),
  stepId: text('stepId'),
  createdAt: epochMs('createdAt').notNull(),
});

export const autonomousMergeAdmission = sqliteTable(
  'autonomous_merge_admission',
  {
    buildId: text('buildId').primaryKey(),
    teamId: text('teamId').notNull(),
    state: text('state').$type<'pending' | 'merged'>().notNull(),
    createdAt: epochMs('createdAt').notNull(),
    landedAt: epochMs('landedAt'),
  },
  (t) => [
    index('autonomous_merge_team_state_landed_idx').on(t.teamId, t.state, t.landedAt),
    index('autonomous_merge_pending_age_idx').on(t.state, t.createdAt),
  ],
);

export const threadPr = sqliteTable(
  'thread_pr',
  {
    id: text('id').primaryKey(),
    teamId: text('teamId')
      .notNull()
      .references(() => team.id),
    threadId: text('threadId')
      .notNull()
      .references(() => todo.id, { onDelete: 'cascade' }),
    buildId: text('buildId')
      .notNull()
      .references(() => build.id, { onDelete: 'cascade' }),
    repo: text('repo').notNull(),
    number: integer('number').notNull(),
    title: text('title').notNull().default(''),
    url: text('url').notNull(),
    state: text('state').$type<PrPanelState>().notNull().default('open'),
    mergeState: text('mergeState').$type<PrMergeState>().notNull().default('unknown'),
    additions: integer('additions').notNull().default(0),
    deletions: integer('deletions').notNull().default(0),
    checksPassed: integer('checksPassed').notNull().default(0),
    checksFailed: integer('checksFailed').notNull().default(0),
    checksRunning: integer('checksRunning').notNull().default(0),
    checksTotal: integer('checksTotal').notNull().default(0),
    checksFailedNames: text('checksFailedNames').notNull().default('[]'),
    head: text('head').notNull().default(''),
    checksReadFor: text('checksReadFor').notNull().default(''),
    headRef: text('headRef').notNull().default(''),
    baseRef: text('baseRef').notNull().default(''),
    verdictResult: text('verdictResult').$type<'pass' | 'block'>(),
    verdictHead: text('verdictHead'),
    autoFix: bool('autoFix').notNull().default(true),
    mergeWhenReady: bool('mergeWhenReady').notNull().default(false),
    autoArchive: bool('autoArchive').notNull().default(true),
    dismissed: bool('dismissed').notNull().default(false),
    blockedSince: epochMs('blockedSince'),
    wakeRounds: integer('wakeRounds').notNull().default(0),
    lastReadAt: epochMs('lastReadAt').notNull().default(0),
    createdAt: epochMs('createdAt').notNull(),
    updatedAt: epochMs('updatedAt').notNull(),
  },
  (t) => [
    uniqueIndex('thread_pr_build_unique').on(t.buildId),
    uniqueIndex('thread_pr_team_repo_number_unique').on(t.teamId, t.repo, t.number),
    index('thread_pr_threadId_idx').on(t.threadId),
  ],
);

type GateVerdictKind = 'review' | 'verify' | 'decision';
type GateVerdictOutcome =
  | 'pass'
  | 'block'
  | 'extraction_failed'
  | 'step_failed'
  | 'tampered'
  | 'unbound'
  | 'evidence_invalid';
interface GateBlockerRow {
  code: string;
  class: 'policy' | 'transient' | 'human';
  label: string;
  detail: string[];
}
type GateRoundState = 'open' | 'fixing' | 'fix_no_change' | 'closed';
interface GateRoundDispatch {
  count: number;
  lastAt: number;
}

export const gateDigest = sqliteTable(
  'gate_digest',
  {
    buildId: text('buildId')
      .notNull()
      .references(() => build.id, { onDelete: 'cascade' }),
    headSha: text('headSha').notNull(),
    patchDigest: text('patchDigest').notNull(),
    countedFiles: integer('countedFiles').notNull(),
    countedLines: integer('countedLines').notNull(),
    keptFiles: integer('keptFiles').notNull(),
    keptLines: integer('keptLines').notNull(),
    createdAt: epochMs('createdAt').notNull(),
  },
  (t) => [primaryKey({ columns: [t.buildId, t.headSha] })],
);

export const gateRound = sqliteTable(
  'gate_round',
  {
    id: text('id').primaryKey(),
    buildId: text('buildId')
      .notNull()
      .references(() => build.id, { onDelete: 'cascade' }),
    patchDigest: text('patchDigest').notNull(),
    round: integer('round').notNull(),
    fixRound: integer('fixRound').notNull().default(0),
    state: text('state').$type<GateRoundState>().notNull().default('open'),
    perspectives: json<string[]>('perspectives').notNull(),
    timedOut: json<string[]>('timedOut').notNull().default(sql`'[]'`),
    dispatches: json<Record<string, GateRoundDispatch>>('dispatches').notNull().default(sql`'{}'`),
    startedAt: epochMs('startedAt').notNull(),
  },
  (t) => [
    uniqueIndex('gate_round_build_digest_unique').on(t.buildId, t.patchDigest),
    uniqueIndex('gate_round_build_round_unique').on(t.buildId, t.round),
  ],
);

export const gateVerdict = sqliteTable(
  'gate_verdict',
  {
    stepId: text('stepId').primaryKey(),
    buildId: text('buildId')
      .notNull()
      .references(() => build.id, { onDelete: 'cascade' }),
    kind: text('kind').$type<GateVerdictKind>().notNull(),
    perspective: text('perspective'),
    outcome: text('outcome').$type<GateVerdictOutcome>().notNull(),
    patchDigest: text('patchDigest'),
    headSha: text('headSha'),
    expectedHeadSha: text('expectedHeadSha').notNull(),
    ranModel: json<StepRanModel>('ranModel'),
    createdAt: epochMs('createdAt').notNull(),
  },
  (t) => [index('gate_verdict_buildId_idx').on(t.buildId)],
);

export const gateState = sqliteTable('gate_state', {
  buildId: text('buildId')
    .primaryKey()
    .references(() => build.id, { onDelete: 'cascade' }),
  ready: bool('ready').notNull(),
  headSha: text('headSha'),
  patchDigest: text('patchDigest'),
  blockers: json<GateBlockerRow[]>('blockers').notNull(),
  evaluatedAt: epochMs('evaluatedAt').notNull(),
});

export const buildFeedback = sqliteTable(
  'build_feedback',
  {
    id: text('id').primaryKey(),
    buildId: text('buildId')
      .notNull()
      .references(() => build.id, { onDelete: 'cascade' }),
    kind: text('kind').$type<'revision' | 'restart'>().notNull(),
    side: text('side').$type<'plan' | 'build'>().notNull(),
    feedback: text('feedback').notNull(),
    actor: text('actor').notNull(),
    stepId: text('stepId'),
    createdAt: epochMs('createdAt').notNull(),
  },
  (t) => [index('build_feedback_buildId_idx').on(t.buildId)],
);

export const buildOutcomeBackfill = sqliteTable('build_outcome_backfill', {
  buildId: text('buildId')
    .primaryKey()
    .references(() => build.id, { onDelete: 'cascade' }),
  revertedWithin7d: bool('revertedWithin7d').notNull(),
  fixedByLaterPr: bool('fixedByLaterPr').notNull(),
  mergeCommit: text('mergeCommit').notNull(),
  checkedAt: epochMs('checkedAt').notNull(),
});

export const designVersion = sqliteTable(
  'design_version',
  {
    id: text('id').primaryKey(),
    teamId: text('teamId')
      .notNull()
      .references(() => team.id),
    todoId: text('todoId').references(() => todo.id, { onDelete: 'cascade' }),
    threadId: text('threadId').references(() => chiefThread.id, { onDelete: 'cascade' }),
    /** `todoId` for task artifacts, `thread:<threadId>` for Coordinator-thread artifacts. */
    scopeKey: text('scopeKey').notNull(),
    fileName: text('fileName').notNull(),
    seq: integer('seq').notNull(),
    attachmentId: text('attachmentId').notNull(),
    sha256: text('sha256'),
    source: text('source').$type<'agent' | 'restore' | 'user'>().notNull(),
    restoredFromVersionId: text('restoredFromVersionId'),
    createdBy: text('createdBy').notNull(),
    createdAt: epochMs('createdAt').notNull(),
  },
  (t) => [uniqueIndex('design_version_scope_seq_idx').on(t.scopeKey, t.fileName, t.seq)],
);

export const tokenUsage = sqliteTable(
  'token_usage',
  {
    buildId: text('buildId').notNull(),
    model: text('model').notNull(),
    accountId: text('accountId').notNull().default(''),
    input: integer('input').notNull().default(0),
    output: integer('output').notNull().default(0),
    cacheRead: integer('cacheRead').notNull().default(0),
    cacheWrite: integer('cacheWrite').notNull().default(0),
    costInput: real('costInput'),
    costOutput: real('costOutput'),
    costCacheRead: real('costCacheRead'),
    costCacheWrite: real('costCacheWrite'),
    costTotal: real('costTotal'),
  },
  (t) => [
    primaryKey({ columns: [t.buildId, t.model, t.accountId] }),
    index('token_usage_account_idx').on(t.accountId),
  ],
);
