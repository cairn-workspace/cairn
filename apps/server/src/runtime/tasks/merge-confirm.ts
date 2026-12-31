import {
  type AskUserAnswer,
  type AskUserAttachment,
  type AskUserQuestion,
  type AskUserQuestionContent,
  type Locale,
  type MergeConfirmation,
  serverText,
} from '@cairn/shared';
import { and, eq } from 'drizzle-orm';
import { todo } from '../../db/schema.js';
import { HttpError } from '../../lib/errors.js';
import type { OarWorkerDispatchDeps } from '../../runtime/oar/oar-worker-dispatch.js';
import {
  resolveQuestionAttachments,
  resolveWorkerDeliverablesSince,
} from '../conversations/question-attachments.js';
import { restoreChiefWatchForWorkerSession } from '../coordinator/watch-store.js';
import { shipPlanOf, startOarSessionShip } from './task-ship.js';

export interface MergeCard {
  questions: AskUserQuestion[];
  merge: MergeConfirmation;
  todoId?: string;
  attachments?: AskUserAttachment[];
}

export function mergeCardOf(
  deps: OarWorkerDispatchDeps,
  input: { sessionId: string; question: string; locale: Locale; attachmentIds?: readonly string[] },
): MergeCard {
  const plan = shipPlanOf(deps, input.sessionId, 'merge-card');
  const text = (key: Parameters<typeof serverText>[1], vars?: Record<string, string | number>) =>
    serverText(input.locale, key, vars);
  const option = text('merge_card_merge');
  const reviseOption = text('merge_card_revise');
  const rawQuestions: AskUserQuestion[] = [
    {
      header: text('merge_card_header'),
      question: input.question,
      options: [
        {
          label: option,
          description: text('merge_card_facts', {
            target: plan.targetBranch,
            sha: plan.headSha.slice(0, 7),
            files: plan.fileCount,
          }),
          recommended: true,
        },
        ...(plan.repoKind === 'github' ? [{ label: text('merge_card_pull_request') }] : []),
        { label: reviseOption, action: 'revise' as const },
      ],
    },
  ];
  const todoRow = deps.db
    .select({ id: todo.id })
    .from(todo)
    .where(and(eq(todo.latestBuildId, input.sessionId), eq(todo.teamId, deps.teamId)))
    .get();
  const deliverablesSince = resolveWorkerDeliverablesSince(deps.db, {
    teamId: deps.teamId,
    sessionId: input.sessionId,
    todoId: todoRow?.id ?? null,
  });
  const resolved = resolveQuestionAttachments({
    db: deps.db,
    teamId: deps.teamId,
    questions: rawQuestions,
    ...(input.attachmentIds !== undefined ? { explicitAttachmentIds: input.attachmentIds } : {}),
    sessionId: input.sessionId,
    todoId: todoRow?.id ?? null,
    ...(deliverablesSince !== undefined
      ? { deliverablesSince }
      : { includeSessionDeliverables: true }),
    dedupeAutoHtml: input.attachmentIds === undefined || input.attachmentIds.length === 0,
    stripUnsafe: false,
  });
  return {
    questions: resolved.questions,
    merge: { sessionId: input.sessionId, headSha: plan.headSha, option, reviseOption },
    ...(todoRow !== undefined ? { todoId: todoRow.id } : {}),
    ...(resolved.attachments.length > 0 ? { attachments: resolved.attachments } : {}),
  };
}

export function choosesMerge(
  content: AskUserQuestionContent,
  answers: readonly AskUserAnswer[],
): MergeConfirmation | null {
  const { merge } = content;
  return merge !== undefined && answers[0]?.choices?.includes(merge.option) === true ? merge : null;
}

export type MergeStart =
  | { kind: 'started'; merge: MergeConfirmation }
  | { kind: 'moved'; card: MergeCard; error: HttpError }
  | { kind: 'refused'; settled: boolean; error: HttpError };

export function startConfirmedMerge(
  deps: OarWorkerDispatchDeps,
  input: { merge: MergeConfirmation; question: string; locale: Locale; threadId: string },
): MergeStart {
  const { merge, locale } = input;
  const refusal = (reason: string, key: Parameters<typeof serverText>[1]) =>
    new HttpError(409, serverText(locale, key), reason);
  try {
    const { shipId } = startOarSessionShip(deps, merge.sessionId, { headSha: merge.headSha });
    restoreChiefWatchForWorkerSession(deps, {
      teamId: deps.teamId,
      sessionId: merge.sessionId,
      threadId: input.threadId,
    });
    return { kind: 'started', merge: { ...merge, shipId } };
  } catch (error) {
    if (!(error instanceof HttpError)) throw error;
    switch (error.reason) {
      case 'already-shipping':
        return { kind: 'started', merge };
      case 'head-moved':
        return {
          kind: 'moved',
          card: mergeCardOf(deps, { ...input, sessionId: merge.sessionId }),
          error: refusal('head-moved', 'merge_card_head_moved'),
        };
      case 'session-running':
        return {
          kind: 'refused',
          settled: false,
          error: refusal('session-running', 'merge_card_task_running'),
        };
      case 'nothing-to-ship':
        return {
          kind: 'refused',
          settled: true,
          error: refusal('nothing-to-ship', 'merge_card_nothing'),
        };
      default:
        throw error;
    }
  }
}
