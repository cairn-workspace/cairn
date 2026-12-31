import { replyQuoteText, stripTurnContext } from '@cairn/shared';
import { and, eq, inArray } from 'drizzle-orm';
import { chiefMessage } from '../../db/schema.js';
import type { Db } from '../../db/types.js';

export function ownerTextOf(content: unknown): string {
  if (typeof content === 'string') return content;
  if (Array.isArray(content)) {
    return content
      .map((block) =>
        block !== null && typeof block === 'object' && 'text' in block
          ? String((block as { text: unknown }).text)
          : '',
      )
      .join('\n');
  }
  return '';
}

export function ownerSaidText(content: unknown): string {
  return replyQuoteText(stripTurnContext(ownerTextOf(content))).trim();
}

export interface OwnerMessage {
  readonly id: string;
  readonly text: string;
}

export function ownerMessages(db: Db, threadId: string, ids: readonly string[]): OwnerMessage[] {
  if (ids.length === 0) return [];
  return db
    .select()
    .from(chiefMessage)
    .where(and(eq(chiefMessage.threadId, threadId), inArray(chiefMessage.id, [...ids])))
    .all()
    .filter(
      (row) =>
        row.role === 'user' &&
        row.sentByAgent !== true &&
        (row.origin === null || row.origin === 'user'),
    )
    .map((row) => ({ id: row.id, text: ownerSaidText(row.content) }));
}

export function recordedMergeRequest(
  db: Db,
  threadId: string | null | undefined,
  messageId: string | null | undefined,
): OwnerMessage | null {
  if (threadId == null || messageId == null) return null;
  return ownerMessages(db, threadId, [messageId])[0] ?? null;
}
