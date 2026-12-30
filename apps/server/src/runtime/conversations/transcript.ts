import {
  type ConversationMessageEvent,
  redactPostContent,
  type TranscriptUserOrigin,
} from '@cairn/shared';
import type { Db } from '../../db/client.js';
import { message } from '../../db/schema.js';
import { newRecordId, nowMs } from '../../lib/ids.js';
import type { ConversationStreamHub } from '../../system/events.js';

export function insertMessageRow(
  deps: {
    db: Db;
    convHub?: ConversationStreamHub;
    afterCommit?: (() => void)[];
    sentByAgent?: boolean;
  },
  conversationId: string,
  row: {
    id: string;
    role: 'system' | 'user' | 'assistant';
    content: unknown;
    createdAt: number;
    actor?: string | null;
    origin?: TranscriptUserOrigin | null;
    typedAt?: number | null;
    sentByAgent?: boolean | null;
  },
  deliveredQueue?: ConversationMessageEvent['deliveredQueue'],
  clientMessageId?: string,
): void {
  const sanitizedContent = redactPostContent(row.content);
  const { typedAt, sentByAgent, ...shown } = row;
  deps.db
    .insert(message)
    .values({
      ...row,
      content: sanitizedContent,
      sentByAgent: sentByAgent ?? (row.origin === 'user' ? (deps.sentByAgent ?? null) : null),
      typedAt: typedAt ?? null,
      actor: row.actor ?? null,
      origin: row.origin ?? null,
      clientMessageId: clientMessageId ?? null,
      conversationId,
    })
    .run();
  const published = {
    ...shown,
    content: sanitizedContent,
    actor: row.actor ?? null,
    origin: row.origin ?? null,
    ...(clientMessageId !== undefined ? { clientMessageId } : {}),
  };
  const publish = () => {
    if (clientMessageId !== undefined) {
      deps.convHub?.publishMessage(conversationId, published, deliveredQueue, clientMessageId);
    } else if (deliveredQueue !== undefined) {
      deps.convHub?.publishMessage(conversationId, published, deliveredQueue);
    } else {
      deps.convHub?.publishMessage(conversationId, published);
    }
  };
  if (deps.afterCommit === undefined) publish();
  else deps.afterCommit.push(publish);
}

export function insertGateAnnouncement(
  deps: { db: Db; convHub?: ConversationStreamHub },
  conversationId: string,
  content: string,
  actor: string,
): void {
  insertMessageRow(deps, conversationId, {
    id: newRecordId(),
    role: 'user',
    content,
    createdAt: nowMs(),
    actor,
  });
}
