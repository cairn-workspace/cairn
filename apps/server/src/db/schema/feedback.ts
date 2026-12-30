import { sql } from 'drizzle-orm';
import { check, index, integer, sqliteTable, text } from 'drizzle-orm/sqlite-core';
import { team } from './core.js';
import { epochMs, json } from './helpers.js';

export type FeedbackReportDbStatus = 'queued' | 'sent' | 'rejected';

export interface StoredFeedbackAttachment {
  attachmentId?: string;
  fileName: string;
  mimeType: string;
  sizeBytes: number;
  kind: 'image' | 'video' | 'file';
  url?: string;
}

export interface StoredFeedbackPayload {
  reportId: string;
  fingerprint: string;
  createdAt: string;
  message: string;
  route: string | null;
  errorSummary: string | null;
  context: {
    platform: string;
    arch: string;
    node: string;
    appVersion?: string;
  };
  logs?: string;
  attachments?: StoredFeedbackAttachment[];
}

export const feedbackReport = sqliteTable(
  'feedback_report',
  {
    id: text('id').primaryKey(),
    teamId: text('teamId')
      .notNull()
      .references(() => team.id),
    fingerprint: text('fingerprint').notNull(),
    status: text('status').$type<FeedbackReportDbStatus>().notNull().default('queued'),
    payload: json<StoredFeedbackPayload>('payload').notNull(),
    issueUrl: text('issueUrl'),
    issueNumber: integer('issueNumber'),
    attempts: integer('attempts').notNull().default(0),
    nextAttemptAt: epochMs('nextAttemptAt'),
    leaseUntil: epochMs('leaseUntil'),
    lastError: text('lastError'),
    createdAt: epochMs('createdAt').notNull(),
    updatedAt: epochMs('updatedAt').notNull(),
    sentAt: epochMs('sentAt'),
  },
  (t) => [
    index('feedback_report_status_next_attempt_idx').on(t.status, t.nextAttemptAt),
    index('feedback_report_team_idx').on(t.teamId, t.createdAt),
    check('feedback_report_status_check', sql`${t.status} in ('queued', 'sent', 'rejected')`),
  ],
);
