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

export type MessageSide = 'owner' | 'coordinator';

export type BubbleRun = 'first' | 'middle' | 'last';

const JOINED_CLS: Record<MessageSide, Record<BubbleRun, string>> = {
  owner: {
    first: 'rounded-br-(--radius-tile)',
    middle: 'rounded-r-(--radius-tile)',
    last: 'rounded-tr-(--radius-tile)',
  },
  coordinator: {
    first: 'rounded-bl-(--radius-tile)',
    middle: 'rounded-l-(--radius-tile)',
    last: 'rounded-tl-(--radius-tile)',
  },
};

export const REPLY_BUBBLE_SKIN_CLS =
  'rounded-(--radius-window) bg-(--reply-bubble-fill) px-4 shadow-(--e1)';

const BUBBLE_CLS = `relative w-fit max-w-full min-w-0 rounded-(--radius-window) px-4 py-2 font-sans ${CHAT_BODY_CLS} text-(--foreground) [overflow-wrap:anywhere] transition-[opacity] duration-200 ease-out`;

const SIDE_CLS: Record<MessageSide, string> = {
  owner: 'bg-(--bubble-fill) data-reply-highlight:bg-(--bubble-highlight)',
  coordinator:
    'bg-(--reply-bubble-fill) shadow-(--e1) data-reply-highlight:bg-(--reply-bubble-highlight)',
};

const TAIL_CLS =
  "after:pointer-events-none after:absolute after:-right-1.5 after:bottom-0 after:h-4.5 after:w-5 after:bg-inherit after:content-[''] after:[clip-path:path('M13.6_4C14.4_11_16_15.6_20_18C16_18.2_11_16.6_8_13.4A18_18_0_0_0_13.6_4Z')]";

export function MessageBubble({
  side,
  className,
  run,
  tail = true,
  ...props
}: ComponentProps<'div'> & { side: MessageSide; run?: BubbleRun | undefined; tail?: boolean }) {
  const tailed = side === 'owner' && tail && run !== 'first' && run !== 'middle';
  return (
    <div
      {...props}
      data-slot="message-bubble"
      data-side={side}
      data-tail={tailed ? '' : undefined}
      data-run={run}
      className={cn(
        BUBBLE_CLS,
        SIDE_CLS[side],
        tailed && TAIL_CLS,
        run !== undefined && JOINED_CLS[side][run],
        className,
      )}
    />
  );
}
