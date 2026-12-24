import { createHash } from 'node:crypto';
import {
  ACTION_PROPOSAL_TTL_MS,
  type ApprovalDecision,
  ASK_USER_QUESTION_KIND,
  type AskUserQuestion,
  type AskUserQuestionContent,
  isConnectorActionId,
  type Locale,
  stripAllRecommendations,
  type UiKey,
  uiText,
} from '@cairn/shared';
import { and, asc, desc, eq, gt, gte, lt, ne } from 'drizzle-orm';
import type { Db } from '../../db/client.js';
import {
  actionJournal,
  actionProposal,
  actionSubscriber,
  actionWakeOutbox,
  chiefMessage,
} from '../../db/schema.js';
import { newRecordId, nowMs } from '../../lib/ids.js';
import {
  ACTION_PROPOSAL_CARD_MARKER,
  APPROVAL_CARD_ID_PREFIX,
  askQuestionContentOf,
} from '../coordinator/coordinator-question-store.js';
import type { ProjectTx } from '../projects/projects.js';
import { localeOfTeam } from '../system/user-locale.js';

export type Decision = ApprovalDecision;

export type ProposalStatus =
  | 'pending'
  | 'refused'
  | 'executed'
  | 'failed'
  | 'expired'
  | 'superseded';
export type ProposalRow = typeof actionProposal.$inferSelect;

export interface ProposeInput {
  teamId: string;
  actionId: string;
  targetId: string;
  input: unknown;
  threadId: string;
  scopeProjectId: string | null;
  card?: readonly AskUserQuestion[];
  untrusted?: boolean;
  subscribe?: boolean;
  locale?: Locale;
  now?: number;
}

export const proposalCardId = (proposalId: string) => `${APPROVAL_CARD_ID_PREFIX}${proposalId}`;

export const hashInput = (input: unknown) =>
  createHash('sha256').update(JSON.stringify(input)).digest('hex');

export const cardDigest = (questions: readonly AskUserQuestion[]) => hashInput(questions);

const wakeId = (proposalId: string, threadId: string) => `wake:${proposalId}:${threadId}`;

const ENDING_KEYS: Record<Exclude<ProposalStatus, 'pending'>, UiKey> = {
  refused: 'card.ending.refused',
  executed: 'card.ending.executed',
  failed: 'card.ending.failed',
  expired: 'card.ending.expired',
  superseded: 'card.ending.superseded',
};

export function endingText(locale: Locale, status: ProposalStatus): string {
  return status === 'pending' ? '' : uiText(locale, ENDING_KEYS[status]);
}

export const CARD_ENDINGS: Record<ProposalStatus, string> = {
  pending: '',
  refused: uiText('zh', 'card.ending.refused'),
  executed: uiText('zh', 'card.ending.executed'),
  failed: uiText('zh', 'card.ending.failed'),
  expired: uiText('zh', 'card.ending.expired'),
  superseded: uiText('zh', 'card.ending.superseded'),
};

export function pendingFor(tx: ProjectTx, teamId: string, actionId: string, targetId: string) {
  return tx
    .select()
    .from(actionProposal)
    .where(
      and(
        eq(actionProposal.teamId, teamId),
        eq(actionProposal.actionId, actionId),
        eq(actionProposal.targetId, targetId),
        eq(actionProposal.status, 'pending'),
      ),
    )
    .get();
}

export function addSubscriber(
  tx: ProjectTx,
  proposalId: string,
  threadId: string,
  scopeProjectId: string | null,
) {
  const existing = tx
    .select({ id: actionSubscriber.id })
    .from(actionSubscriber)
    .where(
      and(eq(actionSubscriber.proposalId, proposalId), eq(actionSubscriber.threadId, threadId)),
    )
    .get();
  if (existing) {
    tx.update(actionSubscriber)
      .set({ scopeProjectId })
      .where(eq(actionSubscriber.id, existing.id))
      .run();
    return;
  }
  tx.insert(actionSubscriber)
    .values({
      id: newRecordId(),
      proposalId,
      threadId,
      wakeStepId: wakeId(proposalId, threadId),
      scopeProjectId,
    })
    .run();
}

export function writeWakes(tx: ProjectTx, proposalId: string, outcome: ProposalStatus) {
  for (const subscriber of tx
    .select()
    .from(actionSubscriber)
    .where(eq(actionSubscriber.proposalId, proposalId))
    .all()) {
    const existing = tx
      .select({ id: actionWakeOutbox.id })
      .from(actionWakeOutbox)
      .where(
        and(
          eq(actionWakeOutbox.proposalId, proposalId),
          eq(actionWakeOutbox.threadId, subscriber.threadId),
        ),
      )
      .get();
    if (existing) continue;
    tx.insert(actionWakeOutbox)
      .values({
        id: newRecordId(),
        proposalId,
        threadId: subscriber.threadId,
        outcome,
        state: 'pending',
      })
      .run();
  }
}

export function cardRow(tx: ProjectTx, proposalId: string) {
  return tx
    .select()
    .from(chiefMessage)
    .where(eq(chiefMessage.id, proposalCardId(proposalId)))
    .get();
}

function choiceOf(actionId: string, decision: Decision, locale: Locale): string {
  if (isConnectorActionId(actionId))
    return uiText(
      locale,
      decision === 'allow-once' ? 'card.choice.send' : 'card.choice.declineSend',
    );
  if (decision === 'allow-once') return uiText(locale, 'card.choice.approve');
  if (decision === 'always') return uiText(locale, 'card.choice.always');
  return uiText(locale, 'card.choice.refuse');
}

function settledCardCreatedAt(
  tx: ProjectTx,
  row: typeof chiefMessage.$inferSelect,
  decision: Decision | null,
  now: number,
): number {
  if (decision !== null) {
    const latest = tx
      .select({ createdAt: chiefMessage.createdAt })
      .from(chiefMessage)
      .where(and(eq(chiefMessage.threadId, row.threadId), ne(chiefMessage.id, row.id)))
      .orderBy(desc(chiefMessage.createdAt))
      .limit(1)
      .get();
    return Math.max(now, row.createdAt, latest === undefined ? 0 : latest.createdAt + 1);
  }
  const nextUser = tx
    .select({ createdAt: chiefMessage.createdAt })
    .from(chiefMessage)
    .where(
      and(
        eq(chiefMessage.threadId, row.threadId),
        eq(chiefMessage.role, 'user'),
        gt(chiefMessage.createdAt, row.createdAt),
      ),
    )
    .orderBy(asc(chiefMessage.createdAt))
    .limit(1)
    .get();
  const turnEnd = tx
    .select({ createdAt: chiefMessage.createdAt })
    .from(chiefMessage)
    .where(
      and(
        eq(chiefMessage.threadId, row.threadId),
        ne(chiefMessage.id, row.id),
        eq(chiefMessage.role, 'assistant'),
        gte(chiefMessage.createdAt, row.createdAt),
        nextUser === undefined ? undefined : lt(chiefMessage.createdAt, nextUser.createdAt),
      ),
    )
    .orderBy(desc(chiefMessage.createdAt))
    .limit(1)
    .get();
  if (turnEnd === undefined) return row.createdAt;
  return turnEnd.createdAt + 1;
}

function settleCard(
  tx: ProjectTx,
  proposalId: string,
  actionId: string,
  status: ProposalStatus,
  decision: Decision | null,
  now: number,
  locale: Locale,
): { threadId: string; requestId: string } | null {
  const row = cardRow(tx, proposalId);
  const content = row === undefined ? null : askQuestionContentOf(row.content);
  if (row === undefined || content === null || content.status !== 'pending') return null;
  const ending = endingText(locale, status);
  const next: AskUserQuestionContent =
    decision === null
      ? { ...content, status: 'cancelled', cancelReason: ending }
      : {
          ...content,
          status: 'answered',
          answers: content.questions.map((question) => ({
            header: question.header,
            choices: [choiceOf(actionId, decision, locale)],
          })),
          answeredAt: now,
          answeredBy: 'person',
          cancelReason: ending,
        };
  const createdAt = settledCardCreatedAt(tx, row, decision, now);
  tx.update(chiefMessage)
    .set({ content: JSON.stringify(next), createdAt })
    .where(eq(chiefMessage.id, row.id))
    .run();
  return { threadId: row.threadId, requestId: row.id };
}

function insertCard(
  tx: ProjectTx,
  proposalId: string,
  threadId: string,
  scopeProjectId: string | null,
  questions: readonly AskUserQuestion[],
  now: number,
) {
  const content: AskUserQuestionContent = {
    kind: ASK_USER_QUESTION_KIND,
    requestId: proposalCardId(proposalId),
    status: 'pending',
    questions: stripAllRecommendations(questions),
    answers: null,
    parkedAt: now,
    askedFor: [`${ACTION_PROPOSAL_CARD_MARKER}${proposalId}`],
  };
  tx.insert(chiefMessage)
    .values({
      id: content.requestId,
      threadId,
      role: 'assistant',
      content: JSON.stringify(content),
      projectId: scopeProjectId,
      createdAt: now,
    })
    .run();
}

export function journal(tx: ProjectTx, row: ProposalRow, kind: 'run' | 'error', now: number) {
  tx.insert(actionJournal)
    .values({
      id: newRecordId(),
      teamId: row.teamId,
      actionId: row.actionId,
      targetId: row.targetId,
      actor: 'user',
      surface: 'web',
      kind,
      inputHash: row.inputHash,
      createdAt: now,
    })
    .run();
}

export function closeProposal(
  tx: ProjectTx,
  row: ProposalRow,
  status: ProposalStatus,
  decision: Decision | null,
  decidedBy: string | null,
  now: number,
  locale: Locale,
) {
  tx.update(actionProposal)
    .set({ status, decision, decidedBy, decidedAt: now })
    .where(eq(actionProposal.id, row.id))
    .run();
  const card = settleCard(tx, row.id, row.actionId, status, decision, now, locale);
  writeWakes(tx, row.id, status);
  return card;
}

export function settlePendingProposal(
  tx: ProjectTx,
  teamId: string,
  actionId: string,
  targetId: string,
  locale: Locale,
) {
  const pending = pendingFor(tx, teamId, actionId, targetId);
  if (pending) closeProposal(tx, pending, 'executed', 'allow-once', null, nowMs(), locale);
}

export function proposeAction(
  db: Db,
  input: ProposeInput,
): { proposalId: string; created: boolean } {
  const now = input.now ?? nowMs();
  const locale = input.locale ?? localeOfTeam(db);
  const card = input.card === undefined ? undefined : stripAllRecommendations(input.card);
  const carded =
    card === undefined
      ? input.input
      : { ...(input.input as Record<string, unknown>), cardDigest: cardDigest(card) };
  const stored =
    input.untrusted === true
      ? { ...(carded as Record<string, unknown>), untrustedTurn: true }
      : carded;
  const inputHash = hashInput(stored);
  return db.transaction(
    (tx) => {
      const pending = pendingFor(tx, input.teamId, input.actionId, input.targetId);
      const cardLost =
        pending !== undefined && card !== undefined && cardRow(tx, pending.id) === undefined;
      if (pending && pending.inputHash === inputHash && !cardLost) {
        if (input.subscribe !== false)
          addSubscriber(tx, pending.id, input.threadId, input.scopeProjectId);
        return { proposalId: pending.id, created: false };
      }
      if (pending) closeProposal(tx, pending, 'superseded', null, null, now, locale);
      const proposalId = newRecordId();
      tx.insert(actionProposal)
        .values({
          id: proposalId,
          teamId: input.teamId,
          actionId: input.actionId,
          targetId: input.targetId,
          inputJson: JSON.stringify(stored),
          inputHash,
          status: 'pending',
          decision: null,
          expiresAt: now + ACTION_PROPOSAL_TTL_MS,
          createdAt: now,
          decidedBy: null,
          decidedAt: null,
        })
        .run();
      if (input.subscribe !== false)
        addSubscriber(tx, proposalId, input.threadId, input.scopeProjectId);
      if (card !== undefined) {
        insertCard(tx, proposalId, input.threadId, input.scopeProjectId, card, now);
      }
      return { proposalId, created: true };
    },
    { behavior: 'immediate' },
  );
}
