import type {
  ActiveRun,
  ChiefMessageDelivery,
  ChiefWatch,
  TopModel,
  TranscriptUserOrigin,
} from '@cairn/shared';
import { sql } from 'drizzle-orm';
import {
  check,
  index,
  integer,
  primaryKey,
  sqliteTable,
  text,
  uniqueIndex,
} from 'drizzle-orm/sqlite-core';
import { team } from './core.js';
import { epochMs, json, type MessageFileSource } from './helpers.js';

export const chief = sqliteTable('chief', {
  id: text('id').primaryKey(),
  userId: text('userId').notNull(),
  teamId: text('teamId')
    .notNull()
    .references(() => team.id),
  watches: json<ChiefWatch[]>('watches').notNull().default(sql`'[]'`),
  wakes: json<Record<string, unknown>[]>('wakes').notNull().default(sql`'[]'`),
  lastTurnAt: epochMs('lastTurnAt'),
  createdAt: epochMs('createdAt').notNull(),
  tz: text('tz'),
});

export const chiefThread = sqliteTable(
  'chief_thread',
  {
    id: text('id').primaryKey(),
    chiefId: text('chiefId').notNull(),
    userId: text('userId').notNull(),
    teamId: text('teamId').notNull(),
    projectId: text('projectId'),
    title: text('title').notNull(),
    createdAt: epochMs('createdAt').notNull(),
    updatedAt: epochMs('updatedAt').notNull(),
    lastTurnAt: epochMs('lastTurnAt'),
    sessionRuntime: text('sessionRuntime').notNull().default('pi'),
    sessionId: text('sessionId').notNull(),
    sessionOpenedAt: epochMs('sessionOpenedAt').notNull(),
    pendingSessionResumeAt: epochMs('pendingSessionResumeAt'),
    toolDefHashes: json<Record<string, string>>('toolDefHashes').notNull().default(sql`'{}'`),
    toolResultHashes: json<Record<string, string>>('toolResultHashes').notNull().default(sql`'{}'`),
    activeRun: json<ActiveRun>('activeRun'),
    archivedAt: epochMs('archivedAt'),
    memoryFlushedAt: epochMs('memoryFlushedAt'),
    memoryFlushedMessageId: text('memoryFlushedMessageId'),
    modelChoice: json<TopModel>('modelChoice'),
  },
  (t) => [
    uniqueIndex('chief_thread_coordinator_unique')
      .on(t.chiefId)
      .where(
        sql`${t.archivedAt} is null and ${t.projectId} is null and ${t.id} not like 'chief-digest-%' and ${t.id} not like 'chief-memory-%' and ${t.id} not like 'chief-background-%'`,
      ),
    uniqueIndex('chief_thread_channel_unique')
      .on(t.chiefId, t.projectId)
      .where(sql`${t.archivedAt} is null and ${t.projectId} is not null`),
    index('chief_thread_teamId_idx').on(t.teamId),
  ],
);

export const coordinatorInput = sqliteTable(
  'coordinator_input',
  {
    id: text('id').primaryKey(),
    threadId: text('threadId')
      .notNull()
      .references(() => chiefThread.id, { onDelete: 'cascade' }),
    stepId: text('stepId').notNull(),
    kind: text('kind').$type<'initial' | 'steer'>().notNull(),
    ownerMessageIds: json<string[]>('ownerMessageIds').notNull(),
    content: text('content').notNull(),
    conversationId: text('conversationId'),
    state: text('state').$type<'pending' | 'consumed' | 'released'>().notNull().default('pending'),
    attempt: integer('attempt').notNull().default(1),
    entryId: text('entryId'),
    successorStepId: text('successorStepId'),
    createdAt: epochMs('createdAt').notNull(),
  },
  (t) => [
    uniqueIndex('coordinator_input_initial_unique')
      .on(t.stepId, t.conversationId)
      .where(sql`${t.kind} = 'initial'`),
    index('coordinator_input_thread_state_idx').on(t.threadId, t.state, t.stepId),
    index('coordinator_input_thread_createdAt_idx').on(t.threadId, t.createdAt),
    index('coordinator_input_state_kind_idx').on(t.state, t.kind),
    check(
      'coordinator_input_receipt',
      sql`(${t.state} = 'consumed' AND ${t.entryId} IS NOT NULL) OR (${t.state} IN ('pending', 'released') AND ${t.entryId} IS NULL)`,
    ),
  ],
);

export const chiefMessage = sqliteTable(
  'chief_message',
  {
    id: text('id').primaryKey(),
    threadId: text('threadId')
      .notNull()
      .references(() => chiefThread.id, { onDelete: 'cascade' }),
    role: text('role').$type<'system' | 'user' | 'assistant'>().notNull(),
    content: json<unknown>('content').notNull(),
    projectId: text('projectId'),
    delivery: text('delivery').$type<ChiefMessageDelivery>(),
    origin: text('origin').$type<TranscriptUserOrigin>(),
    typedAt: epochMs('typedAt'),
    sentByAgent: integer('sentByAgent', { mode: 'boolean' }),
    clientMessageId: text('clientMessageId'),
    fileSource: json<MessageFileSource | null>('fileSource'),
    createdAt: epochMs('createdAt').notNull(),
  },
  (t) => [
    index('chief_message_thread_created_idx').on(t.threadId, t.createdAt),
    index('chief_message_thread_insert_idx').on(t.threadId),
    index('chief_message_createdAt_idx').on(t.createdAt),
  ],
);

export const chiefTurnUsage = sqliteTable(
  'chief_turn_usage',
  {
    stepId: text('stepId').notNull(),
    threadId: text('threadId').notNull(),
    model: text('model').notNull(),
    accountId: text('accountId').notNull().default(''),
    input: integer('input').notNull().default(0),
    output: integer('output').notNull().default(0),
    cacheRead: integer('cacheRead').notNull().default(0),
    cacheWrite: integer('cacheWrite').notNull().default(0),
    cacheWrite1h: integer('cacheWrite1h').notNull().default(0),
    ttftMs: integer('ttftMs'),
    contextTokens: integer('contextTokens'),
    contextWindow: integer('contextWindow'),
    compactAt: integer('compactAt'),
    createdAt: epochMs('createdAt').notNull(),
    firstReportAt: epochMs('firstReportAt').notNull().default(0),
  },
  (t) => [
    primaryKey({ columns: [t.stepId, t.model, t.accountId] }),
    index('chief_turn_usage_thread_idx').on(t.threadId, t.createdAt),
    index('chief_turn_usage_firstReportAt_idx').on(t.firstReportAt),
    index('chief_turn_usage_account_firstReportAt_idx').on(t.accountId, t.firstReportAt),
  ],
);

export const coordinatorTurnSnapshot = sqliteTable(
  'coordinator_turn_snapshot',
  {
    turnId: text('turnId').primaryKey(),
    teamId: text('teamId')
      .notNull()
      .references(() => team.id, { onDelete: 'cascade' }),
    sourceTraceId: text('sourceTraceId').notNull(),
    schemaVersion: integer('schemaVersion').notNull(),
    outcome: text('outcome').$type<'success' | 'failed' | 'stopped'>().notNull(),
    capturedAt: epochMs('capturedAt').notNull(),
    expiresAt: epochMs('expiresAt').notNull(),
    status: text('status').$type<'sealed' | 'unusable'>().notNull(),
    reason: text('reason'),
    redactionCount: integer('redactionCount').notNull(),
    payloadBytes: integer('payloadBytes').notNull(),
    digest: text('digest'),
    payload: text('payload'),
  },
  (t) => [
    uniqueIndex('coordinator_turn_snapshot_trace_idx').on(t.sourceTraceId),
    index('coordinator_turn_snapshot_expiry_idx').on(t.expiresAt),
    index('coordinator_turn_snapshot_team_age_idx').on(t.teamId, t.capturedAt, t.turnId),
    check('coordinator_turn_snapshot_version', sql`${t.schemaVersion} > 0`),
    check(
      'coordinator_turn_snapshot_outcome',
      sql`${t.outcome} in ('success', 'failed', 'stopped')`,
    ),
    check('coordinator_turn_snapshot_expiry', sql`${t.expiresAt} = ${t.capturedAt} + 2592000000`),
    check('coordinator_turn_snapshot_redactions', sql`${t.redactionCount} >= 0`),
    check(
      'coordinator_turn_snapshot_payload',
      sql`
      (${t.status} = 'sealed' AND ${t.reason} IS NULL AND ${t.redactionCount} = 0
       AND ${t.payload} IS NOT NULL AND json_valid(${t.payload})
       AND ${t.payloadBytes} = length(cast(${t.payload} AS blob))
       AND ${t.payloadBytes} <= 2097152
       AND ${t.digest} IS NOT NULL AND length(${t.digest}) = 64
       AND ${t.digest} NOT GLOB '*[^0-9a-f]*')
      OR (${t.status} = 'unusable' AND ${t.payload} IS NULL AND ${t.payloadBytes} = 0
       AND ${t.digest} IS NULL AND ${t.reason} IS NOT NULL
       AND length(${t.reason}) BETWEEN 1 AND 128)`,
    ),
  ],
);
