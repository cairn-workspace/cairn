import type {
  AskUserAnswer,
  AskUserQuestionContent,
  ChiefThread,
  MergeConfirmation,
  MessageArrival,
  TurnOrigin,
} from '@cairn/shared';
import {
  agentQuestionsClosedByMessage,
  formatAskUserAnswerText,
  isChiefSideThreadId,
  parseHandoffCommand,
  redactPostContent,
} from '@cairn/shared';
import { and, eq } from 'drizzle-orm';
import { chiefMessage, chiefThread } from '../../db/schema.js';
import { maybeApproveProtectedSessionPullRequest } from '../../integrations/pr-protected-approval.js';
import { HttpError } from '../../lib/errors.js';
import { newRecordId, nowMs } from '../../lib/ids.js';
import {
  claimClientMessage,
  completeClientMessage,
  findClientMessage,
  replayAfterConflict,
} from '../../runtime/conversations/client-message.js';
import type { OarWorkerDispatchDeps } from '../../runtime/oar/oar-worker-dispatch.js';
import { choosesMerge, startConfirmedMerge } from '../../runtime/tasks/merge-confirm.js';
import { isValidTimezone } from '../../state/schedules/schedules.js';
import {
  askQuestionContentOf,
  cancelQuestion,
  deferQuestionsForOwnerMessage,
  readQuestion,
} from './coordinator-question-store.js';
import {
  answerQuestion,
  answerQuestionsWith,
  assertAnswerAttachmentTeam,
  createOrGetQuestion,
  validateAnswers,
} from './coordinator-questions.js';
import { existingCoordinatorThread } from './coordinator-rows.js';
import {
  type ChiefDeps,
  type ChiefRow,
  coordinatorThreadRow,
  ensureChief,
  type ThreadRow,
} from './coordinator-store.js';
import {
  addTurnOwnerMessage,
  endDeadChiefTurn,
  liveChiefSteps,
  steerChiefMessage,
} from './coordinator-turns.js';
import {
  directThreadMessagesSinceLastTurn,
  getChiefThread,
  pickedProjectOf,
  promptWithPickedProject,
  rememberChiefTimeZone,
  requireCoordinatorRule,
  requireUnarchivedProject,
  requireWritableQuestionTarget,
  requireWritableThread,
} from './helpers.js';
import { recordUserMessagePresence } from './holding-updates.js';
import { toLiveChiefThreadRecord } from './status.js';
import { enqueueChiefStep } from './steps.js';
import { type ChiefHandoffPayload, handoffChiefThread } from './thread-handoff.js';

export interface ChiefSendBody {
  threadId: string | null;
  content: string;
  projectId?: string | null | undefined;
  clientMessageId?: string | undefined;
  tz?: string | undefined;
  arrival?: MessageArrival | undefined;
  replyUiContext?: string | undefined;
  deferQuestions?: boolean | undefined;
}

export interface ChiefSendResult {
  thread: ChiefThread;
  message: {
    id: string;
    role: 'user';
    content: string;
    createdAt: number;
    clientMessageId?: string | null;
  };
  handoff?: ChiefHandoffPayload;
}

interface MergeDeps {
  oarWorkers?: (() => OarWorkerDispatchDeps) | undefined;
  githubAppTokenSocket?: string | null | undefined;
}

interface StoredChiefSend {
  threadId: string;
  message: ChiefSendResult['message'];
}

function chiefSendResult(
  deps: ChiefDeps,
  teamId: string,
  threadRow: ThreadRow,
  message: ChiefSendResult['message'],
): ChiefSendResult {
  const fresh = getChiefThread(deps, threadRow.id) ?? threadRow;
  return {
    thread: toLiveChiefThreadRecord(deps.db, teamId, fresh),
    message,
  };
}

function replayedChiefSend(
  deps: ChiefDeps,
  teamId: string,
  chiefRow: ChiefRow,
  body: ChiefSendBody,
): ChiefSendResult | undefined {
  const scope =
    body.threadId === null
      ? existingCoordinatorThread(deps, chiefRow)
      : getChiefThread(deps, body.threadId);
  if (scope === undefined || scope.teamId !== teamId) return undefined;
  const stored = findClientMessage<StoredChiefSend>(deps.db, scope.id, body.clientMessageId);
  return stored === undefined ? undefined : chiefSendResult(deps, teamId, scope, stored.message);
}

export function submitChiefMessage(
  deps: ChiefDeps,
  teamId: string,
  body: ChiefSendBody,
  opts: { ownerWords?: boolean; turnOrigin?: TurnOrigin } = {},
): { result: ChiefSendResult; replayed: boolean } {
  const chiefRow = ensureChief(deps, teamId);
  if (body.tz !== undefined && !isValidTimezone(body.tz))
    throw new HttpError(400, 'invalid time zone');
  rememberChiefTimeZone(deps.db, chiefRow, body.tz);
  const replay = replayedChiefSend(deps, teamId, chiefRow, body);
  if (replay !== undefined) return { result: replay, replayed: true };
  requireCoordinatorRule(deps, teamId);

  let threadRow: ThreadRow;
  if (body.threadId !== null) {
    const found = getChiefThread(deps, body.threadId);
    if (!found || found.teamId !== teamId || isChiefSideThreadId(found.id)) {
      throw new HttpError(404, `chief thread ${body.threadId}`);
    }
    requireWritableThread(deps.db, found);
    threadRow = found;
  } else {
    threadRow = coordinatorThreadRow(deps, chiefRow);
  }
  if (
    threadRow.projectId !== null &&
    body.projectId != null &&
    body.projectId !== threadRow.projectId
  ) {
    throw new HttpError(400, `chief thread ${threadRow.id} belongs to another project`);
  }
  const handoffCommand = parseHandoffCommand(body.content);
  if (handoffCommand !== null) {
    const handoffResult = handoffChiefThread(deps, teamId, {
      threadId: threadRow.id,
      focus: handoffCommand.focus,
      projectId: body.projectId,
      clientMessageId: body.clientMessageId,
      tz: body.tz,
    });
    return {
      result: {
        thread: handoffResult.thread,
        message: handoffResult.message,
        handoff: handoffResult.handoff,
      },
      replayed: false,
    };
  }
  const projectId = threadRow.projectId ?? body.projectId;
  const picked = pickedProjectOf(deps.db, teamId, projectId);
  if (projectId != null && picked === null) {
    throw new HttpError(400, `project ${projectId} not in team`);
  }
  if (picked !== null) requireUnarchivedProject(deps.db, picked.id);
  const now = nowMs();
  const directNote = directThreadMessagesSinceLastTurn(deps.db, threadRow.id);
  const answering = liveChiefSteps(deps.db, threadRow.id).length > 0;

  const origin = opts.ownerWords === false ? ('synthetic' as const) : ('user' as const);
  const sanitizedContent = String(redactPostContent(body.content));
  const message = {
    id: newRecordId(),
    role: 'user' as const,
    content: sanitizedContent,
    projectId: picked?.id ?? null,
    origin,
    ...(body.clientMessageId !== undefined ? { clientMessageId: body.clientMessageId } : {}),
    createdAt: now,
  };
  try {
    deps.db.transaction(() => {
      claimClientMessage(deps.db, threadRow.id, body.clientMessageId);
      deps.db
        .insert(chiefMessage)
        .values({
          id: message.id,
          threadId: threadRow.id,
          role: 'user',
          content: sanitizedContent,
          projectId: message.projectId,
          origin,
          sentByAgent: deps.sentByAgent ?? null,
          clientMessageId: body.clientMessageId ?? null,
          delivery: answering ? (body.arrival ?? null) : null,
          createdAt: now,
        })
        .run();
      deps.db
        .update(chiefThread)
        .set({ updatedAt: now })
        .where(eq(chiefThread.id, threadRow.id))
        .run();
      if (origin === 'user') {
        recordUserMessagePresence(deps.db, {
          userId: deps.user.id,
          teamId,
          threadId: threadRow.id,
          now,
        });
      }
      let closed: ReturnType<typeof answerQuestionsWith> = [];
      if (origin === 'user') {
        if (body.deferQuestions === true) {
          deferQuestionsForOwnerMessage(deps, threadRow.id, message.projectId, now);
        } else {
          closed = answerQuestionsWith(deps, threadRow.id, message.projectId, message);
        }
      }
      const closedNote =
        closed.length === 0
          ? ''
          : agentQuestionsClosedByMessage(closed.map((question) => question.question));
      const replyUiSuffix = body.replyUiContext ? `\n\n${body.replyUiContext}` : '';
      enqueueChiefStep(deps, threadRow.id, {
        prompt: promptWithPickedProject(
          picked,
          `${directNote ?? ''}${closedNote}${body.content}${replyUiSuffix}`,
        ),
        trigger: 'user',
        id: message.id,
        ownerMessageIds: opts.ownerWords === false ? [] : [message.id],
        turnOrigin: opts.turnOrigin ?? 'woken',
        scopeProjectId: picked?.id ?? null,
        createdAt: now,
      });
      completeClientMessage(deps.db, threadRow.id, body.clientMessageId, {
        threadId: threadRow.id,
        message,
      } satisfies StoredChiefSend);
    });
  } catch (error) {
    const stored = replayAfterConflict<StoredChiefSend>(
      deps.db,
      threadRow.id,
      body.clientMessageId,
      error,
    );
    return {
      result: chiefSendResult(deps, teamId, threadRow, stored.message),
      replayed: true,
    };
  }
  return { result: chiefSendResult(deps, teamId, threadRow, message), replayed: false };
}

export function sendChiefMessage(
  deps: ChiefDeps,
  teamId: string,
  body: ChiefSendBody,
  opts: { ownerWords?: boolean } = {},
): ChiefSendResult {
  return submitChiefMessage(deps, teamId, body, opts).result;
}

export function sendChiefMessageFromComposer(
  deps: ChiefDeps,
  teamId: string,
  body: ChiefSendBody,
  opts: { turnOrigin?: TurnOrigin } = {},
): { result: ChiefSendResult; replayed: boolean } {
  if (body.threadId !== null) endDeadChiefTurn(deps, teamId, body.threadId);
  const sent = submitChiefMessage(deps, teamId, body, opts);
  if (sent.replayed || body.arrival === 'queue') return sent;
  const { steered } = steerChiefMessage(
    deps,
    teamId,
    sent.result.thread.id,
    sent.result.message.id,
    body.arrival === 'interrupt' ? 'interrupt' : 'steer',
  );
  if (steered) {
    const fresh = getChiefThread(deps, sent.result.thread.id);
    if (fresh !== undefined) {
      return {
        result: { ...sent.result, thread: toLiveChiefThreadRecord(deps.db, teamId, fresh) },
        replayed: false,
      };
    }
  }
  return sent;
}

function markSentByAgent(deps: ChiefDeps, messageId: string): void {
  if (deps.sentByAgent !== true) return;
  deps.db
    .update(chiefMessage)
    .set({ sentByAgent: true })
    .where(eq(chiefMessage.id, messageId))
    .run();
}

function confirmMerge(
  deps: ChiefDeps & MergeDeps,
  input: {
    threadId: string;
    requestId: string;
    projectId: string | null;
    answers: AskUserAnswer[];
  },
): MergeConfirmation | null {
  const content = readQuestion(deps.db, input.threadId, input.requestId);
  if (content === null || content.status !== 'pending') return null;
  const merge = choosesMerge(content, validateAnswers(content, input.answers));
  if (merge === null) return null;
  const workers = deps.oarWorkers?.();
  if (workers === undefined) throw new HttpError(503, 'Merging is not available here.');
  const started = startConfirmedMerge(workers, {
    merge,
    question: content.questions[0]?.question ?? '',
    locale: deps.user.locale ?? 'zh',
    threadId: input.threadId,
  });
  if (started.kind === 'started') {
    if (deps.sentByAgent !== true) {
      void maybeApproveProtectedSessionPullRequest(
        {
          db: workers.db,
          githubAppTokenSocket: deps.githubAppTokenSocket,
          logger: workers.logger,
        },
        {
          sessionId: started.merge.sessionId,
          expectedHeadSha: started.merge.headSha,
          actor: {
            kind: 'human-owner',
            userId: deps.user.id,
            displayName: deps.user.displayName,
            sentByAgent: deps.sentByAgent,
          },
        },
      ).catch((error: unknown) => {
        workers.logger?.warn?.(
          { err: error, sessionId: started.merge.sessionId, headSha: started.merge.headSha },
          'protected PR auto-approval failed',
        );
      });
    }
    return started.merge;
  }
  if (started.kind === 'moved') {
    createOrGetQuestion(deps, {
      threadId: input.threadId,
      requestId: newRecordId(),
      ...started.card,
      askedFor: content.askedFor ?? [],
      projectId: input.projectId,
      parked: true,
    });
  } else if (started.settled) {
    cancelQuestion(deps, {
      threadId: input.threadId,
      requestId: input.requestId,
      reason: started.error.message,
      cancelKind: 'task_ended',
    });
  }
  throw started.error;
}

export function answerChiefQuestion(
  deps: ChiefDeps & MergeDeps,
  teamId: string,
  input: {
    threadId: string;
    requestId: string;
    answers: AskUserAnswer[];
  },
): AskUserQuestionContent {
  assertAnswerAttachmentTeam(teamId, input.answers);
  const waiting = deps.db
    .select()
    .from(chiefMessage)
    .where(and(eq(chiefMessage.id, input.requestId), eq(chiefMessage.threadId, input.threadId)))
    .get();
  const threadRow = getChiefThread(deps, input.threadId);
  if (!threadRow) throw new HttpError(404, `chief thread ${input.threadId}`);
  requireWritableQuestionTarget(deps.db, threadRow, [waiting?.projectId]);
  const merge = confirmMerge(deps, { ...input, projectId: waiting?.projectId ?? null });
  const answer = merge === null ? input : { ...input, merge };
  if (askQuestionContentOf(waiting?.content)?.parkedAt === undefined) {
    const answered = answerQuestion(deps, answer);
    markSentByAgent(deps, answered.requestId);
    addTurnOwnerMessage(deps.db, input.threadId, answered.requestId);
    return answered;
  }
  if (merge !== null) {
    const answered = answerQuestion(deps, answer);
    markSentByAgent(deps, answered.requestId);
    return answered;
  }
  requireCoordinatorRule(deps, teamId);
  const projectId = waiting?.projectId ?? null;
  return deps.db.transaction(() => {
    const answered = answerQuestion(deps, input);
    markSentByAgent(deps, answered.requestId);
    enqueueResumedTurn(deps, teamId, input.threadId, answered, projectId);
    return answered;
  });
}

function enqueueResumedTurn(
  deps: ChiefDeps,
  teamId: string,
  threadId: string,
  answered: AskUserQuestionContent,
  projectId: string | null,
): void {
  const lines = answered.questions.map((question, i) => {
    const reply = answered.answers?.[i];
    const text = formatAskUserAnswerText(reply, ', ').replace(/\n/g, '\n  ');
    return `- ${question.header}: ${question.question}\n  Answer: ${text}`;
  });
  enqueueChiefStep(deps, threadId, {
    ownerMessageIds: [...(answered.askedFor ?? []), answered.requestId],
    prompt: promptWithPickedProject(
      pickedProjectOf(deps.db, teamId, projectId),
      `The user has answered your earlier questions:\n${lines.join('\n')}\nContinue from here.`,
    ),
    trigger: 'user',
    turnOrigin: 'woken',
    scopeProjectId: projectId,
  });
}
