import {
  QUICK_REPLIES_KIND,
  type QuickRepliesContent,
  quickRepliesRowId,
  sanitizeQuickReplies,
} from '@cairn/shared';
import type { Db } from '../../db/client.js';
import { nowMs } from '../../lib/ids.js';
import type { ConversationStreamHub } from '../system/events.js';
import { repliesInOwnerLanguage } from './coordinator-steps.js';
import { upsertChiefMessage } from './coordinator-store.js';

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
      deps.logger?.warn(
        {
          threadId,
          stepId,
          rawCount: replies.length,
          afterLanguageCount: inOwnerLanguage.length,
          reason: inOwnerLanguage.length === 0 ? 'language_filtered' : sanitized.problem,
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
  return sanitized.replies;
}
