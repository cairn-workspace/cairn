import { createContext, useContext, useSyncExternalStore } from 'react';
import { useOptionalChiefRoot } from './chief-root-context.js';
import type { OriginChiefQuestion } from './question-origin.js';
import { questionState } from './question-state.js';

export const QuestionScopeContext = createContext<ReadonlySet<string> | null>(null);

export function useShownQuestions(): OriginChiefQuestion[] {
  const root = useOptionalChiefRoot();
  const scope = useContext(QuestionScopeContext);
  useSyncExternalStore(questionState.subscribe, questionState.snapshot, () => 0);
  return (root?.pendingQuestions ?? []).filter(
    (request) =>
      (scope === null || scope.has(request.item.requestId)) &&
      !questionState.isDismissing(request.item.requestId),
  );
}

export function useQuestionPending(): boolean {
  return useShownQuestions().length > 0;
}
