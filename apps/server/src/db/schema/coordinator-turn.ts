import type { NoActionReason } from '@cairn/oar-runtime';
import { sql } from 'drizzle-orm';
import { index, integer, sqliteTable, text, uniqueIndex } from 'drizzle-orm/sqlite-core';

export const COORDINATOR_TURN_OUTCOME_KINDS = ['reply', 'no_action', 'ask', 'none'] as const;
export type CoordinatorTurnOutcomeKind = (typeof COORDINATOR_TURN_OUTCOME_KINDS)[number];

export type { NoActionReason };
export const NO_ACTION_REASONS = [
  'nothing_new',
  'already_reported',
  'internal_only',
  'ignored_untrusted',
] as const satisfies readonly NoActionReason[];

export const TURN_VERIFICATION_STATES = ['reported', 'evidence_attached'] as const;
export type TurnVerificationState = (typeof TURN_VERIFICATION_STATES)[number];

export const coordinatorTurnOutcome = sqliteTable(
  'coordinator_turn_outcome',
  {
    turnId: text('turnId').primaryKey(),
    threadId: text('threadId').notNull(),
    kind: text('kind').$type<CoordinatorTurnOutcomeKind>().notNull(),
    text: text('text'),
    reason: text('reason').$type<NoActionReason>(),
    evidence: text('evidence', { mode: 'json' }).$type<string[]>(),
    verificationState: text('verificationState').$type<TurnVerificationState>(),
    dedupeKey: text('dedupeKey'),
    createdAt: integer('createdAt').notNull(),
  },
  (t) => [
    index('coordinator_turn_outcome_thread_idx').on(t.threadId, t.createdAt),
    uniqueIndex('coordinator_turn_outcome_dedupe_idx')
      .on(t.threadId, t.dedupeKey)
      .where(sql`${t.dedupeKey} is not null`),
  ],
);
