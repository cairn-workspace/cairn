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
  deps: { db: Db; convHub?: ConversationStreamHub },
  threadId: string,
  stepId: string,
  replies: readonly string[],
): string[] {
  const sanitized = sanitizeQuickReplies(repliesInOwnerLanguage(deps.db, threadId, replies));
  if (!sanitized.ok) return [];
  const row = {
    id: quickRepliesRowId(stepId),
    role: 'system' as const,
    content: JSON.stringify({
      kind: QUICK_REPLIES_KIND,
      stepId,
      replies: sanitized.replies,
    } satisfies QuickRepliesContent),
    createdAt: nowMs(),
  };
  const stored = upsertChiefMessage(deps.db, { ...row, threadId });
  deps.convHub?.publishMessage(threadId, stored);
  return sanitized.replies;
}
