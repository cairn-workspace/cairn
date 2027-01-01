import {
  extractRepliesTail,
  markedParagraph,
  normalizeMarks,
  QUICK_REPLIES_KIND,
  type QuickRepliesContent,
  quickRepliesRowId,
  sanitizeMarks,
  sanitizeQuickReplies,
  withoutMarks,
} from '@cairn/shared';
import type { Db } from '../../db/client.js';
import { nowMs } from '../../lib/ids.js';
import { markEscapedOutputsInReply } from '../../runtime/tasks/reply-external-outputs.js';
import type { ConversationStreamHub } from '../../system/events.js';
import { repliesInOwnerLanguage } from './coordinator-steps.js';
import { upsertChiefMessage } from './coordinator-store.js';
import { normalizeTeamCoordinatorTaskLinks } from './coordinator-task-links.js';
import { takeTurnOutcomeDeliveryExtras } from './turn-outcome.js';

const metrics = {
  stored: 0,
  droppedInFilter: 0,
  droppedInTailParser: 0,
  omittedByModel: 0,
  markStrippedWithoutReplies: 0,
};

export function recordQuickRepliesTailDrop(
  logger: { warn(obj: Record<string, unknown>, msg: string): void } | undefined,
  threadId: string,
  stepId: string,
  rawCount: number,
): void {
  metrics.droppedInTailParser += 1;
  logger?.warn(
    {
      threadId,
      stepId,
      rawCount,
      afterLanguageCount: 0,
      reason: 'sanitized_in_tail_parser',
      tailDroppedCount: metrics.droppedInTailParser,
    },
    'coordinator suggested replies dropped after filtering',
  );
}

export function recordQuickRepliesOmitted(
  logger: { warn(obj: Record<string, unknown>, msg: string): void } | undefined,
  threadId: string,
  stepId: string,
  answerChars: number,
): void {
  metrics.omittedByModel += 1;
  logger?.warn(
    {
      threadId,
      stepId,
      answerChars,
      reason: 'omitted_by_model',
      omittedCount: metrics.omittedByModel,
    },
    'coordinator suggested replies omitted by model',
  );
}

function resolveQuickReplies(
  db: Db,
  threadId: string,
  replies: readonly string[],
):
  | { ok: true; replies: string[]; afterLanguageCount: number }
  | { ok: false; afterLanguageCount: number; reason: string } {
  const inOwnerLanguage = repliesInOwnerLanguage(db, threadId, replies);
  const sanitized = sanitizeQuickReplies(inOwnerLanguage);
  if (!sanitized.ok) {
    return {
      ok: false,
      afterLanguageCount: inOwnerLanguage.length,
      reason: inOwnerLanguage.length === 0 ? 'language_filtered' : sanitized.problem,
    };
  }
  return { ok: true, replies: sanitized.replies, afterLanguageCount: inOwnerLanguage.length };
}

function writeQuickRepliesRow(
  deps: { db: Db; convHub?: ConversationStreamHub },
  threadId: string,
  stepId: string,
  replies: readonly string[],
  options?: { minCreatedAt?: number },
): void {
  const row = {
    id: quickRepliesRowId(stepId),
    role: 'system' as const,
    content: JSON.stringify({
      kind: QUICK_REPLIES_KIND,
      stepId,
      replies: [...replies],
    } satisfies QuickRepliesContent),
    createdAt: Math.max(nowMs(), options?.minCreatedAt ?? 0),
  };
  const stored = upsertChiefMessage(deps.db, { ...row, threadId });
  deps.convHub?.publishMessage(threadId, stored);
  metrics.stored += 1;
}

export function storeQuickReplies(
  deps: {
    db: Db;
    convHub?: ConversationStreamHub;
    logger?: { warn(obj: Record<string, unknown>, msg: string): void };
  },
  threadId: string,
  stepId: string,
  replies: readonly string[],
  options?: { minCreatedAt?: number },
): string[] {
  const resolved = resolveQuickReplies(deps.db, threadId, replies);
  if (!resolved.ok) {
    if (replies.length > 0) {
      metrics.droppedInFilter += 1;
      deps.logger?.warn(
        {
          threadId,
          stepId,
          rawCount: replies.length,
          afterLanguageCount: resolved.afterLanguageCount,
          reason: resolved.reason,
          droppedCount: metrics.droppedInFilter,
        },
        'coordinator suggested replies dropped after filtering',
      );
    }
    return [];
  }
  writeQuickRepliesRow(deps, threadId, stepId, resolved.replies, options);
  return resolved.replies;
}

export interface FinalizedCoordinatorReply {
  readonly answerText: string;
  readonly quickReplies: readonly string[];
  readonly persistQuickReplies: (replyCreatedAt: number) => void;
}

export interface CoordinatorReplyPostProcessResult {
  readonly answerText: string;
  readonly attachmentIds?: readonly string[] | undefined;
  readonly finalize: (text: string, allowQuickReplies: boolean) => FinalizedCoordinatorReply;
  readonly persistQuickReplies: (replyCreatedAt: number, allowQuickReplies: boolean) => void;
}

export function postProcessCoordinatorReply(
  deps: {
    db: Db;
    convHub?: ConversationStreamHub;
    logger?: { warn(obj: Record<string, unknown>, msg: string): void };
  },
  input: {
    readonly teamId: string;
    readonly threadId: string;
    readonly stepId: string;
    readonly scopeProjectId: string | null;
    readonly rawText: string;
    readonly fromClosingTool: boolean;
    readonly streamSuggestedReplies?: readonly string[] | undefined;
    readonly streamDroppedCount?: number | undefined;
    readonly resultStatus: string;
  },
): CoordinatorReplyPostProcessResult {
  const extracted = extractRepliesTail(input.rawText);
  const visibleText = extracted.text.trim() || input.rawText;
  const answerText = markEscapedOutputsInReply(
    normalizeTeamCoordinatorTaskLinks(
      deps.db,
      input.teamId,
      sanitizeMarks(normalizeMarks(visibleText)),
      input.scopeProjectId,
    ),
  );
  const toolOutcomeExtras = input.fromClosingTool
    ? takeTurnOutcomeDeliveryExtras(deps.db, input.stepId)
    : undefined;
  const suggestedReplies =
    toolOutcomeExtras?.suggestedReplies ??
    input.streamSuggestedReplies ??
    (extracted.suggestedReplies.length > 0 ? extracted.suggestedReplies : undefined);
  const droppedCount =
    toolOutcomeExtras?.droppedCount ?? input.streamDroppedCount ?? extracted.droppedCount;
  const resolvedReplies =
    suggestedReplies !== undefined
      ? resolveQuickReplies(deps.db, input.threadId, suggestedReplies)
      : undefined;

  const finalize = (text: string, allowQuickReplies: boolean): FinalizedCoordinatorReply => {
    const canPair =
      allowQuickReplies && resolvedReplies?.ok === true && resolvedReplies.replies.length > 0;
    const hasMark = markedParagraph(text) !== null || /<\/?mark>/i.test(text);
    const finalizedText = canPair ? text : withoutMarks(text);
    if (!canPair && hasMark) {
      metrics.markStrippedWithoutReplies += 1;
    }
    return {
      answerText: finalizedText,
      quickReplies: canPair ? resolvedReplies.replies : [],
      persistQuickReplies: (replyCreatedAt: number) => {
        if (!allowQuickReplies) return;
        if (canPair) {
          writeQuickRepliesRow(deps, input.threadId, input.stepId, resolvedReplies.replies, {
            minCreatedAt: replyCreatedAt,
          });
        } else if (resolvedReplies !== undefined && !resolvedReplies.ok) {
          if (suggestedReplies !== undefined && suggestedReplies.length > 0) {
            metrics.droppedInFilter += 1;
            deps.logger?.warn(
              {
                threadId: input.threadId,
                stepId: input.stepId,
                rawCount: suggestedReplies.length,
                afterLanguageCount: resolvedReplies.afterLanguageCount,
                reason: resolvedReplies.reason,
                droppedCount: metrics.droppedInFilter,
              },
              'coordinator suggested replies dropped after filtering',
            );
          }
        } else if (droppedCount > 0) {
          recordQuickRepliesTailDrop(deps.logger, input.threadId, input.stepId, droppedCount);
        } else if (input.resultStatus === 'completed' && finalizedText.trim().length > 0) {
          recordQuickRepliesOmitted(
            deps.logger,
            input.threadId,
            input.stepId,
            finalizedText.trim().length,
          );
        }
      },
    };
  };

  return {
    answerText,
    ...(toolOutcomeExtras?.attachmentIds !== undefined
      ? { attachmentIds: toolOutcomeExtras.attachmentIds }
      : {}),
    finalize,
    persistQuickReplies: (replyCreatedAt: number, allowQuickReplies: boolean) => {
      finalize(answerText, allowQuickReplies).persistQuickReplies(replyCreatedAt);
    },
  };
}
