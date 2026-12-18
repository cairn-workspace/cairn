import type { AskUserAnswer } from '@cairn/shared';
import type { ChiefStreamItem } from '../fixtures/records.js';
import { type AttachmentToken, parseAttachmentTokens } from '../overlay/attachment-paste.js';

export function awaitingStream(stream: readonly ChiefStreamItem[]): readonly ChiefStreamItem[] {
  const asked = stream.findLastIndex(
    (item) => item.kind === 'question' && item.status === 'pending',
  );
  if (asked < 0 || stream.slice(asked + 1).some((item) => item.kind === 'user')) return stream;
  return stream.filter((item) => item.kind !== 'streaming');
}

export interface AnswerView {
  text: string;
  attachments: AttachmentToken[];
}

export function answerViewOf(answer: AskUserAnswer | undefined): AnswerView {
  if (answer === undefined) return { text: '', attachments: [] };
  const text = (answer.choices ?? []).join('、') || (answer.text ?? '').trim();
  const attachments =
    answer.attachments === undefined || answer.attachments.length === 0
      ? []
      : parseAttachmentTokens(answer.attachments.join('\n'));
  return { text, attachments };
}

export function answerLineOf(answer: AskUserAnswer | undefined): string {
  return answerViewOf(answer).text;
}
