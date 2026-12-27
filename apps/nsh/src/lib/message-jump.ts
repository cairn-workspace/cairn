import { signal } from "nsh";

export interface MessageJumpTarget {
  viewKey: string;
  messageId: string;
  query: string;
}

export const pendingMessageJump = signal<MessageJumpTarget | null>(null);
export const highlightedMessageId = signal<string | null>(null);

export function requestMessageJump(target: MessageJumpTarget) {
  highlightedMessageId.set(target.messageId);
  pendingMessageJump.set(target);
}

export function clearMessageJump() {
  pendingMessageJump.set(null);
}

export function clearHighlightedMessage() {
  highlightedMessageId.set(null);
}
