import type {
  LocalApiPendingApproval,
  LocalApiPendingQuestion,
  LocalApiPendingResponse,
} from '@cairn/shared';
import { and, asc, eq, gt, isNull } from 'drizzle-orm';
import type { Db } from '../../db/client.js';
import { actionProposal, chiefMessage, chiefThread } from '../../db/schema.js';
import { nowMs } from '../../lib/ids.js';
import {
  proposalCardId,
  requiresPersonInAppAction,
  sweepExpiredActionProposals,
} from '../../runtime/actions/action-proposals.js';
import {
  APPROVAL_CARD_ID_PREFIX,
  askQuestionContentOf,
  proposalIdOfCard,
} from '../coordinator/coordinator-question-store.js';
import type { ConversationStreamHub } from './events.js';

export function listLocalApiPending(
  db: Db,
  teamId: string,
  convHub?: ConversationStreamHub,
): LocalApiPendingResponse {
  const now = nowMs();
  sweepExpiredActionProposals(db, now, convHub);

  const messageRows = db
    .select({
      id: chiefMessage.id,
      threadId: chiefMessage.threadId,
      projectId: chiefMessage.projectId,
      content: chiefMessage.content,
      createdAt: chiefMessage.createdAt,
    })
    .from(chiefMessage)
    .innerJoin(chiefThread, eq(chiefThread.id, chiefMessage.threadId))
    .where(
      and(
        eq(chiefThread.teamId, teamId),
        isNull(chiefThread.archivedAt),
        eq(chiefMessage.role, 'assistant'),
      ),
    )
    .orderBy(asc(chiefMessage.createdAt))
    .all();

  const questions: LocalApiPendingQuestion[] = [];
  for (const row of messageRows) {
    if (row.id.startsWith(APPROVAL_CARD_ID_PREFIX)) continue;
    const content = askQuestionContentOf(row.content);
    if (content === null || content.status !== 'pending' || content.questions.length === 0) {
      continue;
    }
    if (proposalIdOfCard(content) !== null) continue;
    questions.push({
      requestId: row.id,
      threadId: row.threadId,
      projectId: row.projectId,
      parked: content.parkedAt !== undefined,
      questions: content.questions,
      createdAt: row.createdAt,
    });
  }

  const proposals = db
    .select()
    .from(actionProposal)
    .where(
      and(
        eq(actionProposal.teamId, teamId),
        eq(actionProposal.status, 'pending'),
        gt(actionProposal.expiresAt, now),
      ),
    )
    .orderBy(asc(actionProposal.createdAt))
    .all();

  const approvals: LocalApiPendingApproval[] = proposals.map((proposal) => {
    const cardRow = db
      .select({ threadId: chiefMessage.threadId, content: chiefMessage.content })
      .from(chiefMessage)
      .where(eq(chiefMessage.id, proposalCardId(proposal.id)))
      .get();
    const cardContent = cardRow === undefined ? null : askQuestionContentOf(cardRow.content);
    return {
      requestId: proposal.id,
      actionId: proposal.actionId,
      targetId: proposal.targetId,
      threadId: cardRow?.threadId ?? null,
      requiresPersonInApp: requiresPersonInAppAction(proposal.actionId),
      questions: cardContent?.questions ?? [],
      expiresAt: proposal.expiresAt,
      createdAt: proposal.createdAt,
    };
  });

  return { questions, approvals };
}
