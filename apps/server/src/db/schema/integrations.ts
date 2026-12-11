import type {
  ImConnectionStatus,
  ImPairedSender,
  ImPairingRequestStatus,
  ImPlatform,
  ImSendFailureReason,
} from '@cairn/shared';
import { sql } from 'drizzle-orm';
import { check, index, primaryKey, sqliteTable, text, uniqueIndex } from 'drizzle-orm/sqlite-core';
import { team, user } from './core.js';
import { epochMs, json } from './helpers.js';

export const imConnection = sqliteTable(
  'im_connection',
  {
    id: text('id').primaryKey(),
    teamId: text('teamId')
      .notNull()
      .references(() => team.id),
    userId: text('userId')
      .notNull()
      .references(() => user.id),
    platform: text('platform').$type<ImPlatform>().notNull(),
    accountLabel: text('accountLabel'),
    secretCipher: text('secretCipher').notNull(),
    pairedSenders: json<ImPairedSender[]>('pairedSenders').notNull().default(sql`'[]'`),
    status: text('status').$type<ImConnectionStatus>().notNull(),
    statusDetail: text('statusDetail'),
    lastSendError: text('lastSendError'),
    lastSendErrorReason: text('lastSendErrorReason').$type<ImSendFailureReason>(),
    pollOffset: text('pollOffset'),
    createdAt: epochMs('createdAt').notNull(),
    updatedAt: epochMs('updatedAt').notNull(),
  },
  (t) => [
    index('im_connection_team_idx').on(t.teamId),
    check(
      'im_connection_platform',
      sql`${t.platform} in ('telegram', 'wechat', 'slack', 'imessage')`,
    ),
    check(
      'im_connection_status',
      sql`${t.status} in ('connecting', 'ready', 'degraded', 'expired', 'error')`,
    ),
  ],
);

export const imPairingRequest = sqliteTable(
  'im_pairing_request',
  {
    id: text('id').primaryKey(),
    connId: text('connId')
      .notNull()
      .references(() => imConnection.id),
    senderId: text('senderId').notNull(),
    senderName: text('senderName'),
    chatKey: text('chatKey').notNull(),
    status: text('status').$type<ImPairingRequestStatus>().notNull(),
    codeHash: text('codeHash'),
    requestedAt: epochMs('requestedAt').notNull(),
    decidedAt: epochMs('decidedAt'),
    createdAt: epochMs('createdAt').notNull(),
    updatedAt: epochMs('updatedAt').notNull(),
  },
  (t) => [
    index('im_pairing_request_status_idx').on(t.status, t.createdAt),
    uniqueIndex('im_pairing_request_conn_sender_unique').on(t.connId, t.senderId),
    check('im_pairing_request_status', sql`${t.status} in ('pending', 'approved', 'rejected')`),
  ],
);

export const imSeenInbound = sqliteTable(
  'im_seen_inbound',
  {
    connId: text('connId')
      .notNull()
      .references(() => imConnection.id, { onDelete: 'cascade' }),
    messageId: text('messageId').notNull(),
    createdAt: epochMs('createdAt').notNull(),
  },
  (t) => [
    primaryKey({ columns: [t.connId, t.messageId] }),
    index('im_seen_inbound_conn_idx').on(t.connId, t.createdAt),
  ],
);

export const imTurnOrigin = sqliteTable('im_turn_origin', {
  stepId: text('stepId').primaryKey(),
  connId: text('connId')
    .notNull()
    .references(() => imConnection.id, { onDelete: 'cascade' }),
  chatKey: text('chatKey').notNull(),
  senderId: text('senderId').notNull(),
  threadId: text('threadId').notNull(),
  createdAt: epochMs('createdAt').notNull(),
});
