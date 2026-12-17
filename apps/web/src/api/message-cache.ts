import {
  type ConversationMessagesResponse,
  type TranscriptRow,
  transcriptRowSchema,
} from '@cairn/shared';
import type { InfiniteData, QueryClient } from '@tanstack/react-query';
import { patchQueryData } from './invalidate.js';
import { liveTextStore } from './live-thinking.js';

type MessagePages = InfiniteData<ConversationMessagesResponse>;

const emptyPages = (): InfiniteData<ConversationMessagesResponse> => ({
  pages: [
    {
      messages: [],
      chips: null,
      historyEpoch: 0,
      activeRun: null,
      nextCursor: null,
    },
  ],
  pageParams: [null],
});

function insertMessageInOrder(
  messages: readonly TranscriptRow[],
  incoming: TranscriptRow,
): TranscriptRow[] {
  let at = messages.length;
  while (at > 0) {
    const prev = messages[at - 1];
    if (prev === undefined || prev.createdAt <= incoming.createdAt) break;
    at -= 1;
  }
  if (at === messages.length) return [...messages, incoming];
  return [...messages.slice(0, at), incoming, ...messages.slice(at)];
}

export function cacheMessage(
  qc: QueryClient,
  conversationId: string,
  value: unknown,
  _source?: { conversationId: string; messageId?: string | undefined },
): void {
  if (typeof value !== 'object' || value === null) return;
  if ('deliverAfterStop' in value) return;
  const message = transcriptRowSchema.safeParse(value).data;
  if (message === undefined) return;
  if (message.role === 'user') liveTextStore.noteUserMessage(conversationId, message.id);
  const queryKey = ['messages', conversationId, 'pages'];
  patchQueryData<MessagePages>(qc, queryKey, (data) => {
    if (data === undefined && message.role !== 'user') return data;
    const current = data ?? emptyPages();
    const alreadyLoaded = current.pages.some((page) =>
      page.messages.some((row) => row.id === message.id),
    );
    return {
      ...current,
      pages: current.pages.map((page, index) => {
        if (alreadyLoaded) {
          return {
            ...page,
            messages: page.messages.map((row) => (row.id === message.id ? message : row)),
          };
        }
        return index === 0
          ? { ...page, messages: insertMessageInOrder(page.messages, message) }
          : page;
      }),
    };
  });
}
