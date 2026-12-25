import type { MemoryLayer } from '@cairn/shared';
import { sql } from 'drizzle-orm';
import { index, integer, sqliteTable, text, uniqueIndex } from 'drizzle-orm/sqlite-core';
import { bool, epochMs, json } from './helpers.js';

export const agentMemory = sqliteTable('agent_memory', {
  id: text('id').primaryKey(),
  agentId: text('agentId').notNull(),
  teamId: text('teamId').notNull(),
  title: text('title').notNull(),
  content: text('content').notNull(),
  projectId: text('projectId'),
  sourceTodoId: text('sourceTodoId'),
  sourceBuildId: text('sourceBuildId'),
  source: text('source'),
  layer: text('layer').$type<MemoryLayer>().notNull().default('core'),
  threadId: text('threadId'),
  adoptedFrom: text('adoptedFrom'),
  independent: bool('independent').notNull().default(false),
  history: json<{ title: string; content: string; updatedAt: number }[]>('history')
    .notNull()
    .default(sql`'[]'`),
  invalidAt: epochMs('invalidAt'),
  supersededBy: text('supersededBy'),
  lastInjectedAt: epochMs('lastInjectedAt'),
  createdAt: epochMs('createdAt').notNull(),
  updatedAt: epochMs('updatedAt').notNull(),
});

export const teamMemoryEntry = sqliteTable(
  'team_memory_entry',
  {
    id: text('id').primaryKey(),
    teamId: text('teamId').notNull(),
    line: text('line').notNull(),
    source: text('source'),
    sourceMessageId: text('sourceMessageId'),
    writtenAt: epochMs('writtenAt').notNull(),
    lastUsedAt: epochMs('lastUsedAt').notNull(),
  },
  (t) => [uniqueIndex('team_memory_entry_line_idx').on(t.teamId, t.line)],
);

export const memoryCorrection = sqliteTable(
  'memory_correction',
  {
    id: text('id').primaryKey(),
    teamId: text('teamId').notNull(),
    projectId: text('projectId'),
    pointedFile: text('pointedFile'),
    pointedRule: text('pointedRule'),
    inTurnIndex: bool('inTurnIndex'),
    buildId: text('buildId').notNull(),
    stepId: text('stepId').notNull(),
    ownerMessageId: text('ownerMessageId').notNull(),
    ownerWords: text('ownerWords').notNull(),
    createdAt: epochMs('createdAt').notNull(),
  },
  (t) => [
    index('memory_correction_exchange_idx').on(t.teamId, t.ownerMessageId),
    index('memory_correction_team_created_idx').on(t.teamId, t.createdAt),
  ],
);

export type MemoryEditStatus =
  'working' | 'awaiting_input' | 'done' | 'failed' | 'stopped' | 'partial';

export const memoryEdit = sqliteTable(
  'memory_edit',
  {
    id: text('id').primaryKey(),
    teamId: text('teamId').notNull(),
    userId: text('userId').notNull(),
    chiefId: text('chiefId').notNull(),
    threadId: text('threadId').notNull(),
    stepId: text('stepId'),
    instruction: text('instruction').notNull(),
    file: text('file'),
    projectId: text('projectId'),
    status: text('status').$type<MemoryEditStatus>().notNull().default('working'),
    attempt: integer('attempt').notNull().default(1),
    reply: text('reply'),
    failureReason: text('failureReason'),
    createdAt: epochMs('createdAt').notNull(),
    updatedAt: epochMs('updatedAt').notNull(),
  },
  (t) => [index('memory_edit_team_idx').on(t.teamId, t.createdAt)],
);

export const memoryEditReceipt = sqliteTable(
  'memory_edit_receipt',
  {
    id: text('id').primaryKey(),
    editId: text('editId')
      .notNull()
      .references(() => memoryEdit.id, { onDelete: 'cascade' }),
    callId: text('callId').notNull(),
    tool: text('tool').notNull(),
    scope: text('scope'),
    file: text('file'),
    beforeVersion: text('beforeVersion'),
    afterVersion: text('afterVersion'),
    summary: text('summary').notNull(),
    result: text('result').notNull(),
    createdAt: epochMs('createdAt').notNull(),
  },
  (t) => [
    uniqueIndex('memory_edit_receipt_call_unique').on(t.editId, t.callId),
    index('memory_edit_receipt_edit_idx').on(t.editId, t.createdAt),
  ],
);

export const memoryFtsMeta = sqliteTable(
  'memory_fts_meta',
  {
    docKey: text('docKey').primaryKey(),
    teamId: text('teamId').notNull(),
    projectId: text('projectId'),
    scope: text('scope').notNull(),
    relPath: text('relPath').notNull(),
    sha256: text('sha256').notNull(),
    mtimeMs: integer('mtimeMs').notNull(),
    size: integer('size').notNull(),
    updatedAt: epochMs('updatedAt').notNull(),
  },
  (t) => [
    index('memory_fts_meta_scope_idx').on(t.teamId, t.projectId, t.scope),
    uniqueIndex('memory_fts_meta_path_idx').on(t.teamId, t.projectId, t.scope, t.relPath),
  ],
);

export const memoryWriteReceipt = sqliteTable(
  'memory_write_receipt',
  {
    id: text('id').primaryKey(),
    teamId: text('teamId').notNull(),
    agentId: text('agentId').notNull(),
    scope: text('scope').notNull(),
    fingerprint: text('fingerprint').notNull(),
    result: text('result').notNull(),
    createdAt: epochMs('createdAt').notNull(),
  },
  (t) => [
    uniqueIndex('memory_write_receipt_fingerprint_unique').on(
      t.teamId,
      t.agentId,
      t.scope,
      t.fingerprint,
    ),
    index('memory_write_receipt_created_idx').on(t.createdAt),
  ],
);
