import type {
  HarnessRuntime,
  HelperReportDeliveryState,
  HelperReportOutcome,
  HelperWorkspaceMode,
  OarSessionKind,
  OarSessionStatus,
  StreamViewCheckpoint,
  TaskShip,
} from '@cairn/shared';
import {
  index,
  integer,
  primaryKey,
  sqliteTable,
  text,
  uniqueIndex,
} from 'drizzle-orm/sqlite-core';
import { project, team } from './core.js';
import { epochMs, json } from './helpers.js';
import { machine } from './machines.js';

export type SessionMergeConflict =
  | { state: 'conflict' | 'handing_back' | 'caught_up'; baseSha: string; files: string[] }
  | { state: 'stuck'; baseSha: string; files: string[]; reason: string };

export const session = sqliteTable(
  'session',
  {
    id: text('id').primaryKey(),
    teamId: text('teamId')
      .notNull()
      .references(() => team.id),
    kind: text('kind').$type<OarSessionKind>().notNull(),
    runtime: text('runtime').$type<HarnessRuntime>().notNull(),
    runtimeSessionId: text('runtimeSessionId'),
    machineId: text('machineId').references(() => machine.id),
    projectId: text('projectId').references(() => project.id, { onDelete: 'set null' }),
    parentChiefThreadId: text('parent_chief_thread_id'),
    parentSessionId: text('parent_session_id'),
    workspaceMode: text('workspace_mode').$type<HelperWorkspaceMode>(),
    sharedWrite: integer('shared_write', { mode: 'boolean' }).notNull().default(false),
    queuedAt: epochMs('queued_at'),
    dispatchClientMessageId: text('dispatchClientMessageId'),
    status: text('status').$type<OarSessionStatus>().notNull().default('opening'),
    runEpoch: integer('runEpoch').notNull().default(1),
    nextGlobalSeq: integer('nextGlobalSeq').notNull().default(1),
    epochCursors: json<Record<string, number>>('epochCursors').notNull(),
    checkpointEveryRecords: integer('checkpointEveryRecords').notNull().default(1000),
    disposeAfterIdleMs: integer('disposeAfterIdleMs'),
    dispatchLossCount: integer('dispatchLossCount').notNull().default(0),
    createdAt: epochMs('createdAt').notNull(),
    updatedAt: epochMs('updatedAt').notNull(),
    closedAt: epochMs('closedAt'),
    ship: json<TaskShip | null>('ship'),
    mergeConflict: json<SessionMergeConflict | null>('mergeConflict'),
  },
  (t) => [
    index('session_team_kind_status_idx').on(t.teamId, t.kind, t.status),
    index('session_runtime_session_idx').on(t.runtime, t.runtimeSessionId),
    index('session_machine_status_idx').on(t.machineId, t.status),
    index('session_parent_chief_thread_idx').on(t.parentChiefThreadId),
    index('session_parent_session_idx').on(t.parentSessionId),
    uniqueIndex('session_team_kind_dispatch_client_idx').on(
      t.teamId,
      t.kind,
      t.dispatchClientMessageId,
    ),
  ],
);

export const streamCheckpoint = sqliteTable(
  'stream_checkpoint',
  {
    id: text('id').primaryKey(),
    teamId: text('teamId')
      .notNull()
      .references(() => team.id),
    sessionId: text('sessionId')
      .notNull()
      .references(() => session.id),
    globalSeq: integer('globalSeq').notNull(),
    viewKind: text('viewKind').$type<StreamViewCheckpoint['viewKind']>().notNull(),
    state: json<unknown>('state').notNull(),
    createdAt: epochMs('createdAt').notNull(),
  },
  (t) => [
    uniqueIndex('stream_checkpoint_session_view_globalSeq_idx').on(
      t.sessionId,
      t.viewKind,
      t.globalSeq,
    ),
    index('stream_checkpoint_team_session_idx').on(t.teamId, t.sessionId),
  ],
);

export const PENDING_FOLLOWUP_STATES = [
  'queued_offline',
  'queued_turn',
  'relayed',
  'resuming',
] as const;
export type FollowupState = (typeof PENDING_FOLLOWUP_STATES)[number] | 'delivered';

export const oarSessionFollowup = sqliteTable(
  'oar_session_followup',
  {
    id: text('id').primaryKey(),
    sessionId: text('session_id').notNull(),
    teamId: text('team_id').notNull(),
    machineId: text('machine_id').notNull(),
    clientMessageId: text('client_message_id').notNull(),
    text: text('text').notNull(),
    origin: text('origin'),
    state: text('state').$type<FollowupState>().notNull(),
    targetEpoch: integer('target_epoch'),
    userRecordEmitted: integer('user_record_emitted').notNull().default(0),
    failureStreak: integer('failure_streak').notNull().default(0),
    failureCause: text('failure_cause'),
    createdAt: epochMs('created_at').notNull(),
    updatedAt: epochMs('updated_at').notNull(),
  },
  (t) => [
    uniqueIndex('oar_session_followup_session_client_idx').on(t.sessionId, t.clientMessageId),
    index('oar_session_followup_machine_state_idx').on(t.machineId, t.state),
    index('oar_session_followup_session_state_idx').on(t.sessionId, t.state),
  ],
);

export const helperReport = sqliteTable(
  'helper_report',
  {
    id: text('id').primaryKey(),
    teamId: text('team_id')
      .notNull()
      .references(() => team.id),
    helperSessionId: text('helper_session_id')
      .notNull()
      .references(() => session.id, { onDelete: 'cascade' }),
    parentSessionId: text('parent_session_id')
      .notNull()
      .references(() => session.id, { onDelete: 'cascade' }),
    turn: integer('turn').notNull(),
    outcome: text('outcome').$type<HelperReportOutcome>().notNull(),
    summary: text('summary').notNull(),
    branch: text('branch'),
    headSha: text('head_sha'),
    diffstat: text('diffstat'),
    sharedWrite: integer('shared_write', { mode: 'boolean' }).notNull().default(false),
    deliveryState: text('delivery_state')
      .$type<HelperReportDeliveryState>()
      .notNull()
      .default('pending'),
    createdAt: epochMs('created_at').notNull(),
    deliveredAt: epochMs('delivered_at'),
  },
  (t) => [
    uniqueIndex('helper_report_helper_turn_idx').on(t.helperSessionId, t.turn),
    index('helper_report_parent_delivery_idx').on(t.parentSessionId, t.deliveryState),
  ],
);

export const workerUsageMinute = sqliteTable(
  'worker_usage_minute',
  {
    sessionId: text('sessionId')
      .notNull()
      .references(() => session.id, { onDelete: 'cascade' }),
    model: text('model').notNull(),
    accountId: text('accountId').notNull(),
    minuteAt: epochMs('minuteAt').notNull(),
    input: integer('input').notNull(),
    output: integer('output').notNull(),
    cacheRead: integer('cacheRead').notNull(),
    cacheWrite: integer('cacheWrite').notNull(),
  },
  (t) => [
    primaryKey({ columns: [t.sessionId, t.model, t.accountId, t.minuteAt] }),
    index('worker_usage_minute_at_idx').on(t.minuteAt),
  ],
);
