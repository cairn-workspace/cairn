import type { AskUserAnswer } from '@cairn/shared';
import { toast } from '../components/ui/toaster.js';

type Listener = () => void;

const DISMISS_UNDO_MS = 5000;

const dismissing = new Map<string, ReturnType<typeof setTimeout>>();
const committing = new Set<string>();
const answerCommitting = new Set<string>();
const committedAnswers = new Map<string, readonly AskUserAnswer[]>();
const listeners = new Set<Listener>();
let version = 0;

function emit(): void {
  version += 1;
  for (const listener of listeners) listener();
}

function clearDismissing(requestId: string): void {
  const timer = dismissing.get(requestId);
  if (timer !== undefined) clearTimeout(timer);
  dismissing.delete(requestId);
}

export const questionState = {
  subscribe(listener: Listener): () => void {
    listeners.add(listener);
    return () => {
      listeners.delete(listener);
    };
  },
  snapshot(): number {
    return version;
  },
  isDismissing(requestId: string): boolean {
    return dismissing.has(requestId) || committing.has(requestId);
  },
  isCommitting(requestId: string): boolean {
    return committing.has(requestId);
  },
  isAnswerCommitting(requestId: string): boolean {
    return answerCommitting.has(requestId);
  },
  committedAnswersOf(requestId: string): readonly AskUserAnswer[] | null {
    return committedAnswers.get(requestId) ?? null;
  },
  commit(requestId: string, answers?: readonly AskUserAnswer[]): void {
    if (committing.has(requestId)) return;
    clearDismissing(requestId);
    committing.add(requestId);
    answerCommitting.add(requestId);
    if (answers !== undefined) committedAnswers.set(requestId, answers);
    emit();
  },
  release(requestId: string): void {
    if (!dismissing.has(requestId) && !committing.has(requestId)) return;
    clearDismissing(requestId);
    committing.delete(requestId);
    answerCommitting.delete(requestId);
    committedAnswers.delete(requestId);
    emit();
  },
  dismissWithUndo(
    requestId: string,
    copy: { title: string; undo: string },
    commit: () => unknown,
  ): void {
    if (dismissing.has(requestId) || committing.has(requestId)) return;
    const timer = setTimeout(() => {
      dismissing.delete(requestId);
      committing.add(requestId);
      emit();
      Promise.resolve(commit())
        .catch((error) => {
          console.debug('cairn: recoverable operation failed', error);
        })
        .finally(() => {
          committing.delete(requestId);
          emit();
        });
    }, DISMISS_UNDO_MS);
    dismissing.set(requestId, timer);
    emit();
    toast(copy.title, {
      duration: DISMISS_UNDO_MS,
      action: {
        label: copy.undo,
        onClick: () => {
          clearTimeout(dismissing.get(requestId));
          dismissing.delete(requestId);
          emit();
        },
      },
    });
  },
};
