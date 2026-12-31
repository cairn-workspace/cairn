import {
  extractRepliesTail,
  QUICK_REPLIES_KIND,
  type QuickRepliesContent,
  quickRepliesRowId,
  sanitizeQuickReplies,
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
  const inOwnerLanguage = repliesInOwnerLanguage(deps.db, threadId, replies);
  const sanitized = sanitizeQuickReplies(inOwnerLanguage);
  if (!sanitized.ok) {
    if (replies.length > 0) {
      metrics.droppedInFilter += 1;
      deps.logger?.warn(
        {
          threadId,
          stepId,
          rawCount: replies.length,
          afterLanguageCount: inOwnerLanguage.length,
          reason: inOwnerLanguage.length === 0 ? 'language_filtered' : sanitized.problem,
          droppedCount: metrics.droppedInFilter,
        },
        'coordinator suggested replies dropped after filtering',
      );
    }
    return [];
  }
  const row = {
    id: quickRepliesRowId(stepId),
    role: 'system' as const,
    content: JSON.stringify({
      kind: QUICK_REPLIES_KIND,
      stepId,
      replies: sanitized.replies,
    } satisfies QuickRepliesContent),
    createdAt: Math.max(nowMs(), options?.minCreatedAt ?? 0),
  };
  const stored = upsertChiefMessage(deps.db, { ...row, threadId });
  deps.convHub?.publishMessage(threadId, stored);
  metrics.stored += 1;
  return sanitized.replies;
}

export interface CoordinatorReplyPostProcessResult {
  readonly answerText: string;
  readonly attachmentIds?: readonly string[] | undefined;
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
    normalizeTeamCoordinatorTaskLinks(deps.db, input.teamId, visibleText, input.scopeProjectId),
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
  return {
    answerText,
    ...(toolOutcomeExtras?.attachmentIds !== undefined
      ? { attachmentIds: toolOutcomeExtras.attachmentIds }
      : {}),
    persistQuickReplies: (replyCreatedAt: number, allowQuickReplies: boolean) => {
      if (!allowQuickReplies) return;
      if (suggestedReplies !== undefined) {
        storeQuickReplies(deps, input.threadId, input.stepId, suggestedReplies, {
          minCreatedAt: replyCreatedAt,
        });
      } else if (droppedCount > 0) {
        recordQuickRepliesTailDrop(deps.logger, input.threadId, input.stepId, droppedCount);
      } else if (input.resultStatus === 'completed' && answerText.trim().length > 0) {
        recordQuickRepliesOmitted(
          deps.logger,
          input.threadId,
          input.stepId,
          answerText.trim().length,
        );
      }
    },
  };
}
