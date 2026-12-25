import type {
  AutomationRunStatus,
  AutomationTriggerKind,
  EventDeliveryStatus,
  EventTriggerSource,
  NotificationType,
  ScheduleKind,
  ScheduleTriggerSpec,
  ServerNotice,
  UnroutedDeliveryReason,
} from '@cairn/shared';
import { sql } from 'drizzle-orm';
import { check, index, integer, sqliteTable, text, uniqueIndex } from 'drizzle-orm/sqlite-core';
import { team } from './core.js';
import { bool, epochMs, json } from './helpers.js';

export const schedule = sqliteTable(
  'schedule',
  {
    id: text('id').primaryKey(),
    teamId: text('teamId')
      .notNull()
      .references(() => team.id),
    projectId: text('projectId'),
    todoId: text('todoId'),
    chiefThreadId: text('chiefThreadId'),
    kind: text('kind').$type<ScheduleKind>().notNull(),
    cron: text('cron'),
    prompt: text('prompt').notNull().default(''),
    enabled: bool('enabled').notNull().default(true),
    at: epochMs('at'),
    tz: text('tz').notNull(),
    triggerSpec: json<ScheduleTriggerSpec>('triggerSpec'),
    webhookTokenHash: text('webhookTokenHash'),
    webhookMasked: text('webhookMasked'),
    webhookDeliveries: json<string[]>('webhookDeliveries'),
    webhookLastUsedAt: epochMs('webhookLastUsedAt'),
    lastWebhookPayload: text('lastWebhookPayload'),
    missedRunWindowMs: integer('missedRunWindowMs'),
    createdAt: epochMs('createdAt'),
    nextRunAt: epochMs('nextRunAt'),
    lastRunAt: epochMs('lastRunAt'),
    lastRunStatus: text('lastRunStatus'),
    lastRunError: text('lastRunError'),
    lastRunStepId: text('lastRunStepId'),
    retryNotBefore: epochMs('retryNotBefore'),
    pausedReason: text('pausedReason'),
    precheckCommand: text('precheckCommand'),
    precheckTimeoutMs: integer('precheckTimeoutMs').notNull().default(30_000),
    skipIfRunning: bool('skipIfRunning').notNull().default(false),
    consecutiveFailures: integer('consecutiveFailures').notNull().default(0),
    retryCount: integer('retryCount').notNull().default(0),
    lastTriggerKey: text('lastTriggerKey'),
    lastPrecheckAt: epochMs('lastPrecheckAt'),
    lastPrecheckExitCode: integer('lastPrecheckExitCode'),
    lastPrecheckError: text('lastPrecheckError'),
    createdBy: text('createdBy').notNull(),
  },
  (t) => [
    index('schedule_nextRunAt_idx').on(t.nextRunAt),
    uniqueIndex('schedule_todoId_unique').on(t.todoId),
    index('schedule_chiefThreadId_idx').on(t.chiefThreadId),
    uniqueIndex('schedule_webhookTokenHash_unique').on(t.webhookTokenHash),
    check(
      'schedule_target_xor',
      sql`((${t.todoId} IS NOT NULL AND ${t.chiefThreadId} IS NULL) OR (${t.todoId} IS NULL AND ${t.chiefThreadId} IS NOT NULL))`,
    ),
  ],
);

export const automationRun = sqliteTable(
  'automation_run',
  {
    id: text('id').primaryKey(),
    scheduleId: text('scheduleId')
      .notNull()
      .references(() => schedule.id, { onDelete: 'cascade' }),
    teamId: text('teamId')
      .notNull()
      .references(() => team.id, { onDelete: 'cascade' }),
    threadId: text('threadId'),
    triggerKind: text('triggerKind').$type<AutomationTriggerKind>().notNull(),
    triggerKey: text('triggerKey'),
    status: text('status').$type<AutomationRunStatus>().notNull(),
    precheckExitCode: integer('precheckExitCode'),
    precheckOutput: text('precheckOutput'),
    tokensUsed: integer('tokensUsed').notNull().default(0),
    causedByAutomationId: text('causedByAutomationId'),
    error: text('error'),
    sessionId: text('sessionId'),
    createdAt: epochMs('createdAt').notNull(),
    startedAt: epochMs('startedAt'),
    finishedAt: epochMs('finishedAt'),
  },
  (t) => [
    index('automation_run_schedule_created_idx').on(t.scheduleId, t.createdAt),
    uniqueIndex('automation_run_schedule_trigger_unique')
      .on(t.scheduleId, t.triggerKey)
      .where(sql`${t.triggerKey} is not null`),
    check(
      'automation_run_trigger_kind',
      sql`${t.triggerKind} in ('schedule', 'webhook', 'event', 'timeout', 'manual')`,
    ),
    check(
      'automation_run_status',
      sql`${t.status} in ('accepted', 'skipped_precheck', 'skipped_filter', 'skipped_running', 'duplicate', 'started', 'no_update', 'completed', 'failed', 'paused_retry_cap', 'paused_human_takeover', 'timed_out')`,
    ),
  ],
);

export const automationDeliveryLog = sqliteTable(
  'automation_delivery_log',
  {
    id: text('id').primaryKey(),
    teamId: text('teamId')
      .notNull()
      .references(() => team.id, { onDelete: 'cascade' }),
    projectId: text('projectId'),
    scheduleId: text('scheduleId'),
    source: text('source').$type<EventTriggerSource>().notNull(),
    topic: text('topic'),
    deliveryId: text('deliveryId').notNull(),
    status: text('status').$type<EventDeliveryStatus>().notNull(),
    reason: text('reason').$type<UnroutedDeliveryReason>(),
    actor: text('actor'),
    repository: text('repository'),
    summary: text('summary'),
    createdAt: epochMs('createdAt').notNull(),
  },
  (t) => [
    index('automation_delivery_log_team_created_idx').on(t.teamId, t.createdAt),
    index('automation_delivery_log_project_created_idx').on(t.projectId, t.createdAt),
    index('automation_delivery_log_status_created_idx').on(t.status, t.createdAt),
    check(
      'automation_delivery_log_source',
      sql`${t.source} in ('github', 'slack', 'wechat', 'linear')`,
    ),
    check(
      'automation_delivery_log_status',
      sql`${t.status} in ('routed', 'unrouted', 'duplicate')`,
    ),
    check(
      'automation_delivery_log_reason',
      sql`${t.reason} is null or ${t.reason} in ('no_project_route', 'no_trigger_for_source', 'trigger_filters_rejected', 'configuration_unavailable')`,
    ),
  ],
);

export const dueEvent = sqliteTable(
  'due_event',
  {
    id: text('id').primaryKey(),
    kind: text('kind').notNull(),
    dueAt: epochMs('dueAt').notNull(),
    intervalMs: integer('intervalMs'),
    attempts: integer('attempts').notNull().default(0),
    lastError: text('lastError'),
  },
  (t) => [index('due_event_dueAt_idx').on(t.dueAt)],
);

export const notification = sqliteTable(
  'notification',
  {
    id: text('id').primaryKey(),
    teamId: text('teamId').notNull(),
    userId: text('userId').notNull(),
    type: text('type').$type<NotificationType>().notNull(),
    entityId: text('entityId').notNull(),
    entityRef: json<{ title: string; projectId: string | null; seqNum: number | null }>(
      'entityRef',
    ).notNull(),
    agentName: text('agentName').notNull(),
    agentAvatarUrl: text('agentAvatarUrl'),
    snippet: text('snippet'),
    notice: json<ServerNotice>('notice'),
    readAt: epochMs('readAt'),
    createdAt: epochMs('createdAt').notNull(),
    channels: json<['in_app']>('channels').notNull().default(['in_app']),
    deliveryId: text('deliveryId'),
    deliveryStatus: text('deliveryStatus')
      .$type<'none' | 'suppressed' | 'desktop' | 'pending_away' | 'away' | 'read'>()
      .notNull()
      .default('none'),
    deliveryTarget: text('deliveryTarget'),
    deliveryDueAt: epochMs('deliveryDueAt'),
  },
  (t) => [
    index('notification_type_readAt_idx').on(t.type, t.readAt),
    index('notification_team_user_readAt_idx').on(t.teamId, t.userId, t.readAt),
  ],
);

export const noticeMark = sqliteTable(
  'notice_mark',
  {
    id: text('id').primaryKey(),
    userId: text('userId').notNull(),
    condition: text('condition').$type<'no_machine' | 'watchdog_flag'>().notNull(),
    subjectId: text('subjectId').notNull(),
    fingerprint: text('fingerprint').notNull(),
    notedAt: epochMs('notedAt').notNull(),
  },
  (t) => [index('notice_mark_userId_condition_idx').on(t.userId, t.condition)],
);

export const pushSubscription = sqliteTable(
  'push_subscription',
  {
    id: text('id').primaryKey(),
    userId: text('userId').notNull(),
    teamId: text('teamId').notNull(),
    endpoint: text('endpoint').notNull(),
    p256dh: text('p256dh').notNull(),
    auth: text('auth').notNull(),
    pairedDeviceId: text('pairedDeviceId'),
    createdAt: epochMs('createdAt').notNull(),
  },
  (t) => [uniqueIndex('push_subscription_endpoint_unique').on(t.endpoint)],
);

export const pushDelivery = sqliteTable('push_delivery', {
  message: json<{ title: string; body: string; href: string; tag: string }>('message'),
  pushStatus: text('pushStatus').notNull().default('unknown'),
  id: text('id').primaryKey(),
  userId: text('userId').notNull(),
  teamId: text('teamId').notNull(),
  createdAt: epochMs('createdAt').notNull(),
  receivedAt: epochMs('receivedAt'),
  fallbackClaimedAt: epochMs('fallbackClaimedAt'),
  alertStatus: text('alertStatus').$type<
    'pending' | 'sending' | 'received' | 'fallback-accepted' | 'undelivered'
  >(),
});

export const pushDigestItem = sqliteTable('push_digest_item', {
  id: text('id').primaryKey(),
  userId: text('userId').notNull(),
  teamId: text('teamId').notNull(),
  title: text('title').notNull(),
  body: text('body').notNull(),
  href: text('href').notNull(),
  createdAt: epochMs('createdAt').notNull(),
});

export const actionJournal = sqliteTable(
  'action_journal',
  {
    id: text('id').primaryKey(),
    teamId: text('teamId')
      .notNull()
      .references(() => team.id, { onDelete: 'cascade' }),
    actionId: text('actionId').notNull(),
    targetId: text('targetId').notNull(),
    actor: text('actor').$type<'user' | 'coordinator'>().notNull(),
    surface: text('surface').notNull(),
    kind: text('kind').$type<'run' | 'undo' | 'undo-refused' | 'error'>().notNull(),
    inputHash: text('inputHash').notNull(),
    createdAt: epochMs('createdAt').notNull(),
  },
  (t) => [
    index('action_journal_team_idx').on(t.teamId, t.createdAt),
    check('action_journal_actor', sql`${t.actor} in ('user', 'coordinator')`),
    check('action_journal_kind', sql`${t.kind} in ('run', 'undo', 'undo-refused', 'error')`),
  ],
);

export const actionProposal = sqliteTable(
  'action_proposal',
  {
    id: text('id').primaryKey(),
    teamId: text('teamId')
      .notNull()
      .references(() => team.id, { onDelete: 'cascade' }),
    actionId: text('actionId').notNull(),
    targetId: text('targetId').notNull(),
    inputJson: text('inputJson').notNull(),
    inputHash: text('inputHash').notNull(),
    status: text('status')
      .$type<'pending' | 'refused' | 'executed' | 'failed' | 'expired' | 'superseded'>()
      .notNull(),
    decision: text('decision').$type<'refuse' | 'allow-once' | 'always' | null>(),
    expiresAt: epochMs('expiresAt').notNull(),
    createdAt: epochMs('createdAt').notNull(),
    decidedBy: text('decidedBy'),
    decidedAt: epochMs('decidedAt'),
    revokedAt: epochMs('revokedAt'),
  },
  (t) => [
    uniqueIndex('action_proposal_pending_idx')
      .on(t.teamId, t.actionId, t.targetId)
      .where(sql`${t.status} = 'pending'`),
    index('action_proposal_expiry_idx').on(t.status, t.expiresAt),
  ],
);

export const actionSubscriber = sqliteTable(
  'action_subscriber',
  {
    id: text('id').primaryKey(),
    proposalId: text('proposalId')
      .notNull()
      .references(() => actionProposal.id, { onDelete: 'cascade' }),
    threadId: text('threadId').notNull(),
    wakeStepId: text('wakeStepId').notNull(),
    scopeProjectId: text('scopeProjectId'),
  },
  (t) => [uniqueIndex('action_subscriber_proposal_thread_idx').on(t.proposalId, t.threadId)],
);

export const actionWakeOutbox = sqliteTable(
  'action_wake_outbox',
  {
    id: text('id').primaryKey(),
    proposalId: text('proposalId')
      .notNull()
      .references(() => actionProposal.id, { onDelete: 'cascade' }),
    threadId: text('threadId').notNull(),
    outcome: text('outcome').notNull(),
    state: text('state').$type<'pending' | 'delivered' | 'undeliverable'>().notNull(),
  },
  (t) => [uniqueIndex('action_wake_outbox_proposal_thread_idx').on(t.proposalId, t.threadId)],
);
