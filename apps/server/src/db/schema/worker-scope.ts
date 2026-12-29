import { index, primaryKey, sqliteTable, text, uniqueIndex } from 'drizzle-orm/sqlite-core';
import { epochMs, json } from './helpers.js';

export const HANDOFF_ROUTING_ACTIONS = ['steer', 'dispatch'] as const;
export type HandoffRoutingAction = (typeof HANDOFF_ROUTING_ACTIONS)[number];

export const HANDOFF_RECEIPT_STATUSES = ['delivered'] as const;
export type HandoffReceiptStatus = (typeof HANDOFF_RECEIPT_STATUSES)[number];

export const workerScopeLease = sqliteTable(
  'worker_scope_lease',
  {
    sessionId: text('sessionId').primaryKey(),
    teamId: text('teamId').notNull(),
    todoId: text('todoId'),
    repo: text('repo').notNull(),
    repoKey: text('repoKey').notNull(),
    issueId: text('issueId'),
    plannedScopes: json<string[]>('plannedScopes').notNull(),
    touchedFiles: json<string[]>('touchedFiles').notNull(),
    alertedOverlaps: json<string[]>('alertedOverlaps').notNull(),
    acquiredAt: epochMs('acquiredAt').notNull(),
    releasedAt: epochMs('releasedAt'),
  },
  (t) => [
    index('worker_scope_lease_team_repo_active_idx').on(t.teamId, t.repoKey, t.releasedAt),
    index('worker_scope_lease_team_active_idx').on(t.teamId, t.releasedAt),
  ],
);

export const workerScopeWait = sqliteTable(
  'worker_scope_wait',
  {
    sessionId: text('sessionId').primaryKey(),
    teamId: text('teamId').notNull(),
    blockerSessionId: text('blockerSessionId').notNull(),
    projectId: text('projectId').notNull(),
    issueId: text('issueId'),
    plannedScopes: json<string[] | null>('plannedScopes'),
    preferredMachineId: text('preferredMachineId'),
    createdAt: epochMs('createdAt').notNull(),
  },
  (t) => [
    index('worker_scope_wait_blocker_idx').on(t.blockerSessionId, t.createdAt, t.sessionId),
    index('worker_scope_wait_team_idx').on(t.teamId, t.createdAt),
  ],
);

export const handoffRoutingReceipt = sqliteTable(
  'handoff_routing_receipt',
  {
    teamId: text('teamId').notNull(),
    handoffRequestId: text('handoffRequestId').notNull(),
    action: text('action').$type<HandoffRoutingAction>().notNull(),
    sourceTodoId: text('sourceTodoId'),
    targetTodoId: text('targetTodoId').notNull(),
    targetSessionId: text('targetSessionId'),
    receiptClientMessageId: text('receiptClientMessageId').notNull(),
    receiptStatus: text('receiptStatus')
      .$type<HandoffReceiptStatus>()
      .notNull()
      .default('delivered'),
    receiptMessageId: text('receiptMessageId'),
    ownerMessageIds: json<string[] | null>('ownerMessageIds'),
    createdAt: epochMs('createdAt').notNull(),
  },
  (t) => [
    primaryKey({ columns: [t.teamId, t.handoffRequestId] }),
    uniqueIndex('handoff_routing_receipt_team_client_idx').on(t.teamId, t.receiptClientMessageId),
    index('handoff_routing_receipt_source_idx').on(t.teamId, t.sourceTodoId),
  ],
);
