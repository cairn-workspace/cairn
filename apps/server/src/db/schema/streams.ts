import type {
  AgentProfileRole,
  HarnessRuntime,
  HelperReportDeliveryState,
  HelperReportOutcome,
  HelperWorkspaceMode,
  StreamViewCheckpoint,
  TaskAutoShip,
  TaskShip,
} from '@cairn/shared';
import { index, integer, sqliteTable, text, uniqueIndex } from 'drizzle-orm/sqlite-core';
import { project, team } from './core.js';
import { epochMs, json } from './helpers.js';
import { machine } from './machines.js';

export const session = sqliteTable(
  'session',
  {
    id: text('id').primaryKey(),
    teamId: text('teamId')
      .notNull()
      .references(() => team.id),
    kind: text('kind').$type<'coordinator' | 'worker' | 'helper'>().notNull(),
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
    status: text('status')
      .$type<
        | 'opening'
        | 'active'
        | 'stopping'
        | 'warm_idle'
        | 'disposed'
        | 'waiting_approval'
        | 'waiting_question'
        | 'needs_attention'
        | 'rate_limited'
        | 'parked_offline'
        | 'completed'
        | 'failed'
        | 'interrupted'
      >()
      .notNull()
      .default('opening'),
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
    autoShip: json<TaskAutoShip | null>('autoShip'),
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

export const oarSessionFollowup = sqliteTable(
  'oar_session_followup',
  {
    id: text('id').primaryKey(),
    sessionId: text('session_id').notNull(),
    teamId: text('team_id').notNull(),
    machineId: text('machine_id').notNull(),
    clientMessageId: text('client_message_id').notNull(),
    text: text('text').notNull(),
    state: text('state').$type<'queued_offline' | 'relayed' | 'resuming' | 'delivered'>().notNull(),
    targetEpoch: integer('target_epoch'),
    userRecordEmitted: integer('user_record_emitted').notNull().default(0),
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

export const agentProfile = sqliteTable(
  'agent_profile',
  {
    id: text('id').primaryKey(),
    teamId: text('team_id')
      .notNull()
      .references(() => team.id),
    name: text('name').notNull(),
    runtime: text('runtime').$type<HarnessRuntime>().notNull(),
    model: text('model'),
    effort: text('effort'),
    accountId: text('account_id'),
    notes: text('notes').notNull().default(''),
    roles: json<AgentProfileRole[]>('roles').notNull(),
    meteredApproved: integer('metered_approved').notNull().default(0),
    createdAt: epochMs('created_at').notNull(),
    updatedAt: epochMs('updated_at').notNull(),
  },
  (t) => [uniqueIndex('agent_profile_team_name_idx').on(t.teamId, t.name)],
);
