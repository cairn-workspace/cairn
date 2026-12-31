import type { Locale, ServerTextKey } from '@cairn/shared';
import { serverText, taskShipConflictReasonSchema } from '@cairn/shared';
import { and, desc, eq, sql } from 'drizzle-orm';
import type { Db } from '../../db/client.js';
import {
  chiefMessage,
  coordinatorInput,
  externalEffect,
  type imConnection,
} from '../../db/schema.js';
import { HttpError } from '../../lib/errors.js';
import { newRecordId } from '../../lib/ids.js';
import type { ProposalStatus } from '../../runtime/actions/action-proposals.js';
import {
  askQuestionContentOf,
  proposalIdOfCard,
} from '../../runtime/coordinator/coordinator-question-store.js';
import { settleInteractionCard } from '../../runtime/coordinator/interaction-card-settlement.js';
import type { ChiefDeps } from '../../runtime/coordinator/service.js';
import type { OarApprovalSettlement } from '../../runtime/oar/oar-control-plane-hooks.js';
import type { OarWorkerDispatchDeps } from '../../runtime/oar/oar-worker-dispatch.js';
import type { ImSendScope } from './delivery.js';
import { imCallback } from './formatting.js';
import type { ImInboundAction, ImLiveSession, ImOutboundMessage } from './types.js';

type ConnectionRow = typeof imConnection.$inferSelect;

const PROPOSAL_ENDING_KEYS = {
  refused: 'proposal_refused',
  executed: 'proposal_executed',
  failed: 'proposal_failed',
  expired: 'proposal_expired',
  superseded: 'proposal_superseded',
} as const satisfies Record<Exclude<ProposalStatus, 'pending'>, ServerTextKey>;

export interface ImCardHandlerDeps {
  deps: ChiefDeps & {
    reposDir: string;
    dataDir?: string;
    githubAppTokenSocket?: string | null | undefined;
    oarWorkers?: (() => OarWorkerDispatchDeps) | undefined;
    syncOarApproval?: ((settled: OarApprovalSettlement) => Promise<void> | void) | undefined;
  };
  imLocale(): Locale;
  live: Map<string, ImLiveSession>;
  enqueueSend(connId: string, rawMsg: ImOutboundMessage, scope?: ImSendScope): void;
  attachOrigin(connId: string, action: ImInboundAction, threadId: string, stepId: string): void;
  hasOwnerAccess(row: ConnectionRow, senderId: string): boolean;
}

export function findPendingCardChoice(
  db: Db,
  connId: string,
  chatKey: string,
  text: string,
): { requestId: string; optionIndex: number } | null {
  const trimmed = text.trim();
  if (trimmed === '') return null;
  const ascii = trimmed.replace(/[０-９]/g, (ch) => String.fromCharCode(ch.charCodeAt(0) - 0xfee0));
  const numMatch = /^([1-9]\d?)[.。、]?$/.exec(ascii);
  const numericIndex = numMatch === null ? null : Number(numMatch[1]) - 1;
  const normalizedLabel = trimmed.toLowerCase();
  const recentCards = db
    .select({ payload: externalEffect.payload })
    .from(externalEffect)
    .where(
      and(
        eq(externalEffect.kind, 'im-send'),
        eq(externalEffect.state, 'delivered'),
        sql`json_extract(${externalEffect.payload}, '$.connId') = ${connId}`,
        sql`json_extract(${externalEffect.payload}, '$.chatKey') = ${chatKey}`,
        sql`json_extract(${externalEffect.payload}, '$.requestId') IS NOT NULL`,
      ),
    )
    .orderBy(desc(externalEffect.createdAt), sql`rowid desc`)
    .limit(5)
    .all();
  for (const effect of recentCards) {
    const requestId =
      typeof effect.payload === 'object' &&
      effect.payload !== null &&
      typeof (effect.payload as Record<string, unknown>).requestId === 'string'
        ? ((effect.payload as Record<string, unknown>).requestId as string)
        : null;
    if (requestId === null) continue;
    const card = db
      .select({ content: chiefMessage.content })
      .from(chiefMessage)
      .where(eq(chiefMessage.id, requestId))
      .get();
    const content = card === undefined ? null : askQuestionContentOf(card.content);
    if (content === null || content.status !== 'pending' || content.questions.length !== 1) {
      continue;
    }
    const [question] = content.questions;
    if (question === undefined || question.options.length === 0) continue;
    if (numericIndex !== null) {
      return numericIndex >= 0 && numericIndex < question.options.length
        ? { requestId, optionIndex: numericIndex }
        : null;
    }
    const labelIndex = question.options.findIndex(
      (option) => option.label.trim().toLowerCase() === normalizedLabel,
    );
    return labelIndex >= 0 ? { requestId, optionIndex: labelIndex } : null;
  }
  return null;
}

export function createImCardHandler(ctx: ImCardHandlerDeps) {
  const { deps } = ctx;

  const settleCardUi = (connId: string, action: ImInboundAction, summary: string): void => {
    if (action.cardMessage === undefined) return;
    void ctx.live
      .get(connId)
      ?.settleCard?.(action.cardMessage, summary)
      .catch(() => {});
  };

  return function answerCard(connId: string, row: ConnectionRow, action: ImInboundAction): void {
    const parsed = imCallback(action.value);
    if (parsed === null) return;
    if (!ctx.hasOwnerAccess(row, action.sender.id)) {
      ctx.enqueueSend(
        connId,
        {
          chatKey: action.chat.key,
          text: serverText(ctx.imLocale(), 'im_owner_access_required'),
          replyToMessageId: action.messageId,
        },
        {
          kind: 'imConnection',
          id: connId,
          dedupe: `card-owner-denied:${parsed.requestId}:${action.sender.id}:${action.messageId}`,
        },
      );
      return;
    }
    const delivered = deps.db
      .select({ id: externalEffect.id, payload: externalEffect.payload })
      .from(externalEffect)
      .where(
        and(
          eq(externalEffect.kind, 'im-send'),
          eq(externalEffect.state, 'delivered'),
          sql`json_extract(${externalEffect.payload}, '$.connId') = ${connId}`,
          sql`json_extract(${externalEffect.payload}, '$.requestId') = ${parsed.requestId}`,
        ),
      )
      .get();
    if (delivered === undefined) return;
    const deliveredPayload =
      typeof delivered.payload === 'object' && delivered.payload !== null
        ? (delivered.payload as Record<string, unknown>)
        : null;
    const originSenderId =
      typeof deliveredPayload?.originSenderId === 'string' && deliveredPayload.originSenderId !== ''
        ? deliveredPayload.originSenderId
        : null;
    if (originSenderId !== null && originSenderId !== action.sender.id) {
      ctx.enqueueSend(
        connId,
        {
          chatKey: action.chat.key,
          text: serverText(ctx.imLocale(), 'im_card_sender_only'),
          replyToMessageId: action.messageId,
        },
        {
          kind: 'imConnection',
          id: connId,
          dedupe: `card-unauth:${parsed.requestId}:${action.sender.id}:${action.messageId}`,
        },
      );
      return;
    }
    const card = deps.db
      .select()
      .from(chiefMessage)
      .where(eq(chiefMessage.id, parsed.requestId))
      .get();
    const content = card === undefined ? null : askQuestionContentOf(card.content);
    if (card === undefined || content === null) return;
    if (content.status !== 'pending' || content.questions.length !== 1) {
      settleCardUi(connId, action, serverText(ctx.imLocale(), 'im_card_processed'));
      ctx.enqueueSend(
        connId,
        { chatKey: action.chat.key, text: serverText(ctx.imLocale(), 'im_card_already_handled') },
        {
          kind: 'imConnection',
          id: connId,
          dedupe: `card-stale:${parsed.requestId}:${action.sender.id}`,
        },
      );
      return;
    }
    const option = content.questions[0]?.options[parsed.optionIndex];
    if (option === undefined) return;
    const chat = { chatKey: action.chat.key };
    const isProposalCard = proposalIdOfCard(content) !== null;
    void settleInteractionCard(deps, {
      kind: 'question',
      action: 'answer',
      teamId: row.teamId,
      threadId: card.threadId,
      requestId: parsed.requestId,
      answers: [{ header: content.questions[0]?.header ?? '', choices: [option.label] }],
      decidedBy: `im:${action.sender.id}`,
      interactive: 'im',
      onSettled: (result) => {
        settleCardUi(
          connId,
          action,
          serverText(ctx.imLocale(), 'im_card_selected', { option: option.label }),
        );
        if (result.kind === 'proposal') {
          ctx.enqueueSend(
            connId,
            {
              ...chat,
              text:
                result.status === 'pending'
                  ? serverText(ctx.imLocale(), 'im_card_processed_period')
                  : serverText(ctx.imLocale(), PROPOSAL_ENDING_KEYS[result.status]),
            },
            { kind: 'imConnection', id: connId, dedupe: `card-done:${parsed.requestId}` },
          );
          const wake = deps.db
            .select({ id: coordinatorInput.id })
            .from(coordinatorInput)
            .where(eq(coordinatorInput.id, `wake:${result.proposalId}:${card.threadId}`))
            .get();
          if (wake !== undefined) ctx.attachOrigin(connId, action, card.threadId, wake.id);
          return;
        }
        if (result.kind === 'chief_question') {
          const resumed = deps.db
            .select({ id: coordinatorInput.id })
            .from(coordinatorInput)
            .where(
              and(
                eq(coordinatorInput.threadId, card.threadId),
                eq(coordinatorInput.state, 'pending'),
                sql`exists (select 1 from json_each(${coordinatorInput.ownerMessageIds}) where value = ${parsed.requestId})`,
              ),
            )
            .get();
          if (resumed !== undefined) ctx.attachOrigin(connId, action, card.threadId, resumed.id);
        }
      },
    }).catch((error: unknown) => {
      if (!(error instanceof HttpError)) return;
      const mergeRefused =
        !isProposalCard && taskShipConflictReasonSchema.safeParse(error.reason).success;
      if (!mergeRefused) {
        settleCardUi(connId, action, serverText(ctx.imLocale(), 'im_card_processed'));
      }
      ctx.enqueueSend(
        connId,
        {
          ...chat,
          text: isProposalCard
            ? serverText(ctx.imLocale(), 'im_card_approval_gone')
            : mergeRefused
              ? error.message
              : serverText(ctx.imLocale(), 'im_card_already_handled'),
        },
        {
          kind: 'imConnection',
          id: connId,
          dedupe: mergeRefused
            ? `merge-refused:${parsed.requestId}:${newRecordId()}`
            : `card-fail:${parsed.requestId}`,
        },
      );
    });
  };
}
