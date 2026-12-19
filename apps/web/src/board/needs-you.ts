import type { ChiefQuestionItem } from '../coordinator/question-item.js';
import type { ChiefStreamItem } from '../types/records.js';

export function pendingQuestions(stream: readonly ChiefStreamItem[]): ChiefQuestionItem[] {
  return stream.filter(
    (item): item is ChiefQuestionItem => item.kind === 'question' && item.status === 'pending',
  );
}
