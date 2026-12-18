import { cn } from 'cn';
import type { ComponentProps } from 'react';
import { CHAT_BODY_CLS } from './chat-body.js';

/** A message column with no hover meta beside it: a narrow panel keeps 85% for the bubble. */
export const BARE_MESSAGE_COL_MAX_CLS = 'max-w-[min(85%,42rem)]';

/**
 * A message column whose hover meta sits beside the bubble keeps 10rem free for it when the conversation (its stream,
 * the `@container/chat`) is at least 28rem wide; a narrower one, such as a task's thread in the drawer, keeps 85% for
 * the bubble and moves the meta into the press menu (`NarrowColumnProvider` in message-press-menu.tsx).
 */
export const MESSAGE_COL_MAX_CLS = `${BARE_MESSAGE_COL_MAX_CLS} @min-[28rem]/chat:max-w-[min(85%,42rem,calc(100%-10rem))]`;

export const COORDINATOR_COL_MAX_CLS =
  'w-full max-w-full @min-[28rem]/chat:max-w-[min(85%,42rem,calc(100%-10rem))]';

export type MessageSide = 'owner' | 'coordinator';

export type BubbleRun = 'first' | 'middle' | 'last';

const JOINED_CLS: Record<MessageSide, Partial<Record<BubbleRun, string>>> = {
  owner: {},
  coordinator: {
    last: 'rounded-es-(--radius-tile)',
  },
};

export const REPLY_BUBBLE_SKIN_CLS =
  'rounded-(--radius-window) bg-(--reply-bubble-fill) px-4 shadow-(--e1)';

const BUBBLE_CLS = `relative w-fit max-w-full min-w-0 rounded-(--radius-window) px-4 py-[7px] font-sans ${CHAT_BODY_CLS} text-(--foreground) [overflow-wrap:anywhere] transition-[opacity] duration-200 ease-out`;

const SIDE_CLS: Record<MessageSide, string> = {
  owner: 'bg-(--bubble-fill) data-reply-highlight:bg-(--bubble-highlight)',
  coordinator:
    'bg-(--reply-bubble-fill) shadow-(--e1) data-reply-highlight:bg-(--reply-bubble-highlight)',
};

export function MessageBubble({
  side,
  className,
  run,
  tail: _tail = false,
  ...props
}: ComponentProps<'div'> & { side: MessageSide; run?: BubbleRun | undefined; tail?: boolean }) {
  const endCorner =
    side === 'coordinator' && (run === undefined || run === 'last')
      ? 'rounded-es-(--radius-tile)'
      : undefined;
  return (
    <div
      {...props}
      data-slot="message-bubble"
      data-side={side}
      data-run={run}
      className={cn(
        BUBBLE_CLS,
        SIDE_CLS[side],
        endCorner,
        run !== undefined && JOINED_CLS[side][run],
        className,
      )}
    />
  );
}
