import {
  ASK_PARK_MS,
  ASK_USER_ANSWER_MAX_ATTACHMENTS,
  ASK_USER_QUESTION_KIND,
  type AskUserAnswer,
  type AskUserAttachment,
  type AskUserOrigin,
  type AskUserQuestion,
  type AskUserQuestionContent,
  askUserAnswerAttachmentTokenSchema,
  askUserAnswerBodySchema,
  isChiefConversationId,
  isImageAttachmentExt,
  type MergeConfirmation,
  parseAttachmentTokenLines,
  sanitizeAskUserQuestions,
  stripUnsafeRecommendations,
  type UserRecord,
} from '@cairn/shared';
import { eq } from 'drizzle-orm';
import { coordinatorProfile } from '../../accounts/providers/routing-rules.js';
import type { Db } from '../../db/client.js';
import type { CommitEffects } from '../../db/commit-effects.js';
import { chief, chiefMessage, chiefThread, todo } from '../../db/schema.js';
import { notifyChiefMessage } from '../../integrations/notifications/notifications.js';
import type { VapidKeys } from '../../integrations/notifications/push.js';
import { HttpError, parseWith } from '../../lib/errors.js';
import { nowMs } from '../../lib/ids.js';
import type { ConversationStreamHub, TeamStreamHub } from '../../system/events.js';
import {
  chiefQuestionWakeups,
  closeQuestionsForOwnerMessage,
  isForwardedCard,
  ownerSpokeSince,
  parkedReply,
  proposalIdOfCard,
  publishQuestion,
  questionAskedAt,
  questionNoticeText,
  questionsAnsweredBy,
  readQuestion,
  replaceMergeCards,
  writeQuestion,
} from './coordinator-question-store.js';

export interface ChiefQuestionDeps extends CommitEffects {
  db: Db;
  hub?: TeamStreamHub;
  convHub?: ConversationStreamHub;
  user?: UserRecord;
  vapidKeys?: VapidKeys | null;
}

export { ASK_PARK_MS };

export function createOrGetQuestion(
  deps: ChiefQuestionDeps,
  input: {
    threadId: string;
    requestId: string;
    questions: AskUserQuestion[];
    provenance?: string;
    askedFor: string[];
    projectId?: string | null;
    todoId?: string;
    merge?: MergeConfirmation;
    attachments?: AskUserAttachment[];
    skipSanitize?: boolean;
    parked?: boolean;
  },
): { content: AskUserQuestionContent; created: boolean } {
  if (!isChiefConversationId(input.threadId)) {
    throw new HttpError(400, `thread ${input.threadId} is not a chief thread`);
  }
  const existing = readQuestion(deps.db, input.threadId, input.requestId);
  if (existing !== null) return { content: existing, created: false };
  const questions =
    input.merge !== undefined || input.skipSanitize === true
      ? input.questions
      : sanitizeAskUserQuestions(stripUnsafeRecommendations(input.questions));
  const mergeTodoId =
    input.merge === undefined
      ? undefined
      : deps.db
          .select({ id: todo.id })
          .from(todo)
          .where(eq(todo.latestBuildId, input.merge.sessionId))
          .get()?.id;
  const effectiveTodoId = input.todoId ?? mergeTodoId;
  const linkedTodo =
    effectiveTodoId === undefined
      ? undefined
      : deps.db
          .select({ id: todo.id, title: todo.title })
          .from(todo)
          .where(eq(todo.id, effectiveTodoId))
          .get();
  const origin: AskUserOrigin = linkedTodo
    ? { kind: 'worker', todoId: linkedTodo.id, title: linkedTodo.title }
    : { kind: 'coordinator' };
  const content: AskUserQuestionContent = {
    kind: ASK_USER_QUESTION_KIND,
    requestId: input.requestId,
    status: 'pending',
    questions,
    answers: null,
    ...(effectiveTodoId !== undefined ? { todoId: effectiveTodoId } : {}),
    origin,
    ...(input.provenance !== undefined ? { provenance: input.provenance } : {}),
    askedFor: input.askedFor,
    ...(input.merge !== undefined ? { merge: input.merge } : {}),
    ...(input.attachments && input.attachments.length > 0
      ? { attachments: input.attachments }
      : {}),
    ...(input.parked === true ? { parkedAt: nowMs() } : {}),
  };
  if (input.merge !== undefined) {
    replaceMergeCards(deps, input.threadId, input.merge.sessionId);
  }
  deps.db.transaction(() => {
    writeQuestion(deps.db, input.threadId, input.requestId, content, nowMs(), input.projectId);
    notifyQuestion(deps, input.threadId, questions, input.requestId);
  });
  publishQuestion(deps, input.threadId, input.requestId);
  return { content, created: true };
}

function notifyQuestion(
  deps: ChiefQuestionDeps,
  threadId: string,
  questions: readonly AskUserQuestion[],
  requestId?: string,
): void {
  notifyCard(deps, threadId, questionNoticeText(questions, deps.user?.locale ?? 'zh'), requestId);
}

export function notifyCard(
  deps: ChiefQuestionDeps,
  threadId: string,
  message: string,
  requestId?: string,
): void {
  if (deps.hub === undefined || deps.user === undefined) return;
  const threadRow = deps.db.select().from(chiefThread).where(eq(chiefThread.id, threadId)).get();
  const chiefRow =
    threadRow === undefined
      ? undefined
      : deps.db.select().from(chief).where(eq(chief.id, threadRow.chiefId)).get();
  const agentRow = chiefRow === undefined ? null : coordinatorProfile(deps.db, chiefRow.teamId);
  notifyChiefMessage(
    { ...deps, hub: deps.hub, user: deps.user },
    {
      threadId,
      message,
      ...(agentRow
        ? { agent: { name: agentRow.displayName, avatarUrl: null } }
        : { agent: { name: deps.user.displayName, avatarUrl: deps.user.avatarUrl } }),
      ...(requestId !== undefined ? { card: { requestId } } : {}),
    },
  );
}

export function announceQuestion(
  deps: ChiefQuestionDeps,
  threadId: string,
  requestId: string,
): void {
  const content = readQuestion(deps.db, threadId, requestId);
  if (content === null) return;
  notifyQuestion(deps, threadId, content.questions, requestId);
  publishQuestion(deps, threadId, requestId);
}

export async function holdForQuestion(
  deps: ChiefQuestionDeps,
  input: {
    threadId: string;
    requestId: string;
    holdMs: number;
    parkMs?: number;
    signal?: AbortSignal;
  },
): Promise<AskUserQuestionContent | null> {
  const deadline = Date.now() + Math.max(0, input.holdMs);
  const parkMs = input.parkMs ?? ASK_PARK_MS;
  const askedAt = questionAskedAt(deps.db, input.threadId, input.requestId);
  for (;;) {
    if (input.signal?.aborted === true) return null;
    const content = readQuestion(deps.db, input.threadId, input.requestId);
    if (content === null || content.status !== 'pending') return content;
    if (content.parkedAt !== undefined) return parkedReply(content);
    if (
      askedAt !== null &&
      (Date.now() - askedAt >= parkMs || ownerSpokeSince(deps.db, input.threadId, askedAt))
    ) {
      const parked: AskUserQuestionContent = { ...content, parkedAt: Date.now() };
      writeQuestion(deps.db, input.threadId, input.requestId, parked, askedAt);
      publishQuestion(deps, input.threadId, input.requestId);
      return parkedReply(parked);
    }
    if (Date.now() >= deadline) return null;
    const waitMs = Math.min(deadline, (askedAt ?? deadline) + parkMs) - Date.now();
    await chiefQuestionWakeups.wait(input.requestId, waitMs, input.signal);
  }
}

export function assertAnswerAttachmentTeam(
  teamId: string,
  answers: readonly AskUserAnswer[],
): void {
  for (const answer of answers) {
    for (const token of answer.attachments ?? []) {
      const refs = parseAttachmentTokenLines(token.trim());
      const ref = refs[0];
      if (refs.length !== 1 || ref === undefined || !isImageAttachmentExt(ref.ext)) {
        throw new HttpError(400, 'attachment must be a single image attachment token');
      }
      if (!ref.key.startsWith(`${teamId}/`)) {
        throw new HttpError(403, 'attachment belongs to another team');
      }
    }
  }
}

export function validateAnswers(
  content: AskUserQuestionContent,
  answers: AskUserAnswer[],
  opts?: { allowAttachments?: boolean },
): AskUserAnswer[] {
  if (answers.length !== content.questions.length) {
    throw new HttpError(400, `expected ${content.questions.length} answers, got ${answers.length}`);
  }
  if (answers.every((answer) => answer.skipped === true)) {
    throw new HttpError(400, 'at least one question must be answered');
  }
  return answers.map((answer, i) => {
    const question = content.questions[i];
    if (question === undefined) throw new HttpError(400, `answer ${i} has no matching question`);
    if (answer.skipped === true) {
      if (
        question.options.some((o) => o.decision !== undefined) ||
        (content.merge !== undefined && content.questions.length === 1)
      ) {
        throw new HttpError(400, `question ${i} cannot be skipped`);
      }
      if (
        answer.choices !== undefined ||
        answer.text !== undefined ||
        (answer.attachments?.length ?? 0) > 0
      ) {
        throw new HttpError(400, `question ${i} cannot combine skipped with answer content`);
      }
      return { header: question.header, skipped: true as const };
    }
    const attachments = (answer.attachments ?? [])
      .map((item) => item.trim())
      .filter((item) => item !== '');
    if (attachments.length > 0 && opts?.allowAttachments === false) {
      throw new HttpError(400, `question ${i} does not accept attachments`);
    }
    if (attachments.length > ASK_USER_ANSWER_MAX_ATTACHMENTS) {
      throw new HttpError(
        400,
        `question ${i}: at most ${ASK_USER_ANSWER_MAX_ATTACHMENTS} attachments`,
      );
    }
    for (const token of attachments) {
      if (!askUserAnswerAttachmentTokenSchema.safeParse(token).success) {
        throw new HttpError(400, `question ${i}: invalid image attachment token`);
      }
    }
    const labels = question.options.map((o) => o.label);
    if (labels.length === 0) {
      const text = (answer.text ?? '').trim();
      if (answer.choices !== undefined || (text === '' && attachments.length === 0)) {
        throw new HttpError(400, `question ${i} expects a non-empty text answer`);
      }
      return {
        header: question.header,
        ...(text !== '' ? { text } : {}),
        ...(attachments.length > 0 ? { attachments } : {}),
      };
    }
    if (
      i === 0 &&
      content.merge !== undefined &&
      answer.text !== undefined &&
      answer.choices === undefined &&
      extractMergeRevise(content, [answer]) !== null
    ) {
      return {
        header: question.header,
        text: answer.text.trim(),
        ...(attachments.length > 0 ? { attachments } : {}),
      };
    }
    const choices = answer.choices ?? [];
    if (answer.text !== undefined || (choices.length === 0 && attachments.length === 0)) {
      throw new HttpError(400, `question ${i} expects choices`);
    }
    if (choices.length > 1 && question.multiSelect !== true) {
      throw new HttpError(400, `question ${i} is single-select`);
    }
    const custom = choices.filter((choice) => !labels.includes(choice));
    if (custom.length > 1) {
      throw new HttpError(400, `question ${i}: at most one custom answer, got ${custom.length}`);
    }
    return {
      header: question.header,
      ...(choices.length > 0 ? { choices } : {}),
      ...(attachments.length > 0 ? { attachments } : {}),
    };
  });
}

export function answerQuestion(
  deps: ChiefQuestionDeps,
  input: {
    threadId: string;
    requestId: string;
    answers: AskUserAnswer[];
    merge?: MergeConfirmation;
  },
): AskUserQuestionContent {
  const content = readQuestion(deps.db, input.threadId, input.requestId);
  if (content === null) throw new HttpError(404, `question ${input.requestId}`);
  if (proposalIdOfCard(content) !== null) {
    throw new HttpError(403, 'an approval card is answered only on its card in Cairn');
  }
  if (isForwardedCard(content)) {
    throw new HttpError(409, 'a task question is answered through its task');
  }
  if (content.status !== 'pending') {
    const reason = content.status === 'cancelled' ? content.cancelReason : undefined;
    throw new HttpError(
      409,
      `question ${input.requestId} already ${content.status}${reason ? `: ${reason}` : ''}`,
    );
  }
  const validated = validateAnswers(content, input.answers);
  const answeredAt = nowMs();
  const next: AskUserQuestionContent = {
    ...content,
    status: 'answered',
    answers: validated,
    answeredAt,
    ...(input.merge !== undefined ? { merge: input.merge } : {}),
  };
  writeQuestion(deps.db, input.threadId, input.requestId, next, answeredAt);
  publishQuestion(deps, input.threadId, input.requestId);
  return next;
}

export function answerQuestionsWith(
  deps: ChiefQuestionDeps,
  threadId: string,
  projectId: string | null,
  message: { id: string; content: string },
): AskUserQuestion[] {
  const sent = message.content.trim();
  if (sent === '') return [];
  const answered = questionsAnsweredBy(deps.db, threadId, projectId, sent, message.id);
  for (const { requestId, answer } of answered) {
    answerQuestion(deps, { threadId, requestId, answers: [answer] });
  }
  return closeQuestionsForOwnerMessage(deps, threadId, projectId);
}

export function parseAnswerBody(raw: unknown): AskUserAnswer[] {
  return parseWith(askUserAnswerBodySchema, raw, 'body').answers;
}

export function persistWaitingCoordinatorCard<T extends { readonly requestId: string }>(
  deps: ChiefQuestionDeps,
  input: {
    readonly threadId: string;
    readonly projectId: string | null;
    readonly card: T;
    readonly notice: string;
  },
): T {
  deps.db.transaction(() => {
    deps.db
      .insert(chiefMessage)
      .values({
        id: input.card.requestId,
        threadId: input.threadId,
        role: 'assistant',
        content: JSON.stringify(input.card),
        projectId: input.projectId,
        createdAt: nowMs(),
      })
      .run();
    notifyCard(deps, input.threadId, input.notice, input.card.requestId);
  });
  publishQuestion(deps, input.threadId, input.card.requestId);
  return input.card;
}

export function extractMergeRevise(
  content: AskUserQuestionContent,
  answers: readonly AskUserAnswer[],
): { sessionId: string; feedback: string | null } | null {
  const { merge } = content;
  if (merge === undefined) return null;
  const firstQuestion = content.questions[0];
  const reviseLabel =
    firstQuestion?.options.find((opt) => opt.action === 'revise')?.label ??
    merge.reviseOption ??
    null;
  if (reviseLabel === null || reviseLabel === '') return null;
  const firstAnswer = answers[0];
  if (firstAnswer === undefined) return null;
  if (firstAnswer.choices?.includes(reviseLabel) === true) {
    return { sessionId: merge.sessionId, feedback: null };
  }
  const text = firstAnswer.text?.trim() ?? '';
  if (text === reviseLabel) {
    return { sessionId: merge.sessionId, feedback: null };
  }
  for (const sep of ['：', ':']) {
    const prefix = `${reviseLabel}${sep}`;
    if (text.startsWith(prefix)) {
      const remainder = text.slice(prefix.length).trim();
      return { sessionId: merge.sessionId, feedback: remainder === '' ? null : remainder };
    }
  }
  return null;
}
