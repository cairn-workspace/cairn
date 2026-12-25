import type { AskUserAnswer, AskUserQuestionContent } from '@cairn/shared';
import { and, eq, or } from 'drizzle-orm';
import type { AppContext } from '../context.js';
import { session } from '../db/schema.js';
import { requireUnarchivedProject } from '../services/coordinator/service.js';
import {
  type OarApprovalSettlement,
  settleOarApproval,
} from '../services/oar/oar-control-plane-hooks.js';
import { reopenTodoForFollowup } from '../services/oar/oar-worker-dispatch.js';
import { svcOf } from './helpers.js';
import { syncApprovalSettlementToSession } from './oar-streams/approval-bridge.js';
import { oarWorkerDispatchOf } from './oar-streams.js';

export function refusalAnswersForApprovalCard(card: AskUserQuestionContent): AskUserAnswer[] {
  return card.questions.map((question) => {
    if (question.options.length === 0) {
      return { header: question.header, text: 'Decline' };
    }
    const refuseOption =
      question.options.find((option) => option.decision === 'refuse') ??
      question.options[question.options.length - 1];
    return {
      header: question.header,
      choices: [refuseOption?.label ?? 'Decline'],
    };
  });
}

export function settleOarApprovalAndResume(
  ctx: AppContext,
  input: {
    threadId: string;
    requestId: string;
    sessionId: string;
    answers: AskUserAnswer[];
  },
): OarApprovalSettlement {
  const approvalSession = ctx.db
    .select({ projectId: session.projectId })
    .from(session)
    .where(eq(session.id, input.sessionId))
    .get();
  if (approvalSession?.projectId != null) {
    requireUnarchivedProject(ctx.db, approvalSession.projectId);
  }
  const settled = settleOarApproval(svcOf(ctx), {
    threadId: input.threadId,
    requestId: input.requestId,
    answers: input.answers,
  });
  const resumed = ctx.db
    .update(session)
    .set({ status: 'active', updatedAt: Date.now() })
    .where(
      and(
        eq(session.id, input.sessionId),
        or(eq(session.status, 'waiting_approval'), eq(session.status, 'waiting_question')),
      ),
    )
    .run();
  if (resumed.changes > 0) {
    reopenTodoForFollowup(oarWorkerDispatchOf(ctx), input.sessionId);
  }
  void syncApprovalSettlementToSession(ctx, settled);
  return settled;
}
