import { createContext, type ReactNode, useContext, useMemo, useSyncExternalStore } from 'react';
import { useArtifactNoteActions, useArtifactNotes } from '../api/artifact-notes.js';
import { useLiveData } from '../api/provider.js';
import { useArrivals } from '../components/growth.js';
import { useI18n } from '../i18n/provider.js';
import { uploadMessageAttachments } from '../overlay/attachment-paste.js';
import { isApprovalRequest } from './approval-card-model.js';
import { useOptionalChiefRoot } from './chief-root-context.js';
import { ApprovalAnswered, QuestionReceipt } from './question-answered-line.js';
import { type PinnedAttachment, QuestionCard } from './question-card.js';
import { questionDraftKey, questionDraftStore, questionSubmitStore } from './question-drafts.js';
import type { ChiefQuestionItem } from './question-item.js';
import type { OriginChiefQuestion } from './question-origin.js';
import { useShownQuestions } from './question-pending.js';
import { questionState } from './question-state.js';

function draftKeyOf(request: OriginChiefQuestion): string {
  return questionDraftKey({
    teamId: request.teamId,
    conversationId: request.conversationId,
    requestId: request.item.requestId,
  });
}

const ArrivedQuestionsContext = createContext<ReadonlySet<string>>(new Set());

export function QuestionArrivals({ children }: { children: ReactNode }) {
  const root = useOptionalChiefRoot();
  const arrived = useArrivals(
    (root?.pendingQuestions ?? []).map((request) => request.item.requestId),
    root?.surface.load === 'ready',
  );
  return (
    <ArrivedQuestionsContext.Provider value={arrived}>{children}</ArrivedQuestionsContext.Provider>
  );
}

function QuestionError({ draftKey }: { draftKey: string }) {
  const error = useSyncExternalStore(
    questionDraftStore.subscribe,
    () => questionSubmitStore.get(draftKey).error,
    () => null,
  );
  if (error === null) return null;
  return (
    <p
      role="status"
      data-testid="chief-question-error"
      className="m-0 px-4 pb-3 text-ui text-destructive"
    >
      {error}
    </p>
  );
}

function usePinnedNotes(requestId: string): PinnedAttachment[] {
  const { live, teamId } = useLiveData();
  const notes = useArtifactNotes(teamId, live);
  const { remove } = useArtifactNoteActions(teamId);
  return useMemo(
    () =>
      notes.flatMap((note) =>
        note.status === 'draft' &&
        note.route.kind === 'question' &&
        note.route.requestId === requestId
          ? [{ step: note.route.step, token: note.token, remove: () => remove(note.id) }]
          : [],
      ),
    [notes, requestId, remove],
  );
}

export function PendingQuestion({ item }: { item: ChiefQuestionItem }) {
  const { t } = useI18n();
  const root = useOptionalChiefRoot();
  const shown = useShownQuestions();
  const arrived = useContext(ArrivedQuestionsContext);
  const pinned = usePinnedNotes(item.requestId);
  if (questionState.isAnswerCommitting(item.requestId)) {
    const optimisticItem: ChiefQuestionItem = {
      ...item,
      status: 'answered',
      answers: [...(questionState.committedAnswersOf(item.requestId) ?? [])],
    };
    return isApprovalRequest(item.requestId) ? (
      <ApprovalAnswered item={optimisticItem} releaseState={false} />
    ) : (
      <QuestionReceipt item={optimisticItem} releaseState={false} />
    );
  }
  if (questionState.isDismissing(item.requestId))
    return <QuestionReceipt item={{ ...item, status: 'cancelled' }} releaseState={false} />;
  const request = shown.find((candidate) => candidate.item.requestId === item.requestId);
  if (request === undefined) return <QuestionCard item={item} />;
  const key = draftKeyOf(request);
  return (
    <QuestionCard
      item={request.item}
      draftKey={key}
      enter={arrived.has(item.requestId)}
      pinned={pinned}
      onAnswer={(input) =>
        root?.surface.onAnswerQuestion?.({ ...input, threadId: request.conversationId })
      }
      {...(root?.surface.onAnswerQuestion !== undefined
        ? { onAttach: (files: File[]) => uploadMessageAttachments(files, t) }
        : {})}
      {...(item.forwardedTodoId === undefined
        ? {
            onCancel: (requestId: string) =>
              root?.surface.onCancelQuestion?.(requestId, request.conversationId),
          }
        : {})}
      footer={<QuestionError draftKey={key} />}
    />
  );
}
