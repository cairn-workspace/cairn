import {
  type AskUserAnswer,
  type AskUserCancelKind,
  type AskUserQuestionContent,
  type CodeCardContent,
  type CodeRequestAnswer,
  type ConnectorCardContent,
  type ConnectorRequestAnswer,
  decisionOfAnswer,
  type ProjectCreateAnswer,
  type ProjectCreateCardContent,
  type SecretRequestAnswer,
  type SecretRequestAnswered,
} from '@cairn/shared';
import { and, eq } from 'drizzle-orm';
import type { Logger } from 'pino';
import { chiefMessage, session, todo } from '../../db/schema.js';
import { HttpError, notFound } from '../../lib/errors.js';
import { t } from '../../lib/ui.js';
import {
  answerProposal,
  type Decision,
  dispatchActionWakes,
  type ProposalStatus,
  proposalCardId,
} from '../../runtime/actions/action-proposals.js';
import {
  QUESTION_ANSWER_FOLLOWUP_PREFIX,
  QUESTION_CANCEL_FOLLOWUP_PREFIX,
} from '../../runtime/oar/oar-card-markers.js';
import {
  type OarApprovalSettlement,
  oarApprovalRefOf,
  oarQuestionOwnerAnswerTexts,
  oarQuestionRefOf,
  settleOarApproval,
} from '../../runtime/oar/oar-control-plane-hooks.js';
import {
  deliverParkedQuestionOutcome,
  grantWorkerAttachments,
  type OarWorkerDispatchDeps,
  relayOarWorkerInput,
  reopenTodoForFollowup,
} from '../../runtime/oar/oar-worker-dispatch.js';
import { writeSessionStatus } from '../../runtime/oar/session-writers.js';
import { getFollowup } from '../../runtime/oar/worker-dispatch-followup-store.js';
import {
  formatWorkerQuestionAnswerPrompt,
  maybeAutoApproveMergeQuestionPr,
} from '../../runtime/tasks/worker-question-answer.js';
import type { ProjectPatchDeps } from '../../state/projects/project-validation.js';
import { answerCodeCard } from './code-cards.js';
import { answerConnectorCard, type ConnectorCardAnswerDeps } from './connector-cards.js';
import {
  askQuestionContentOf,
  cancelQuestion,
  proposalIdOfCard,
  publishQuestion,
  questionAnswerSent,
  readQuestion,
  writeQuestion,
} from './coordinator-question-store.js';
import {
  answerQuestion,
  assertAnswerAttachmentTeam,
  extractMergeRevise,
} from './coordinator-questions.js';
import { answerProjectCreateCard } from './project-create-cards.js';
import { answerSecretCard } from './secret-cards.js';
import {
  answerChiefQuestion,
  getChiefThread,
  requireUnarchivedProject,
  requireWritableQuestionTarget,
} from './service.js';

type SecretCardDeps = Parameters<typeof answerSecretCard>[0];
type ProjectCreateCardDeps = Parameters<typeof answerProjectCreateCard>[0];

export interface SettleInteractionCardDeps extends ConnectorCardAnswerDeps {
  reposDir: string;
  dataDir?: string;
  githubAppTokenSocket?: string | null | undefined;
  logger?: Logger;
  oarWorkers?: (() => OarWorkerDispatchDeps) | undefined;
  syncOarApproval?: ((settled: OarApprovalSettlement) => Promise<void> | void) | undefined;
  markNotesSent?: ((teamId: string, texts: readonly string[]) => void) | undefined;
}

export interface SettleQuestionCardInput {
  kind: 'question';
  action: 'answer' | 'cancel';
  teamId: string;
  threadId: string;
  requestId: string;
  answers?: AskUserAnswer[];
  cancelReason?: string;
  cancelKind?: AskUserCancelKind;
  decidedBy?: string;
  interactive?: 'page' | 'im';
  onProposalLog?: (info: { proposalId: string; decision: Decision }) => void;
  onSettled?: (result: SettleInteractionCardResult) => void;
}

export interface SettleProposalCardInput {
  kind: 'proposal';
  teamId: string;
  proposalId: string;
  decision: Decision;
  decidedBy: string;
  viaCard: boolean;
  interactive?: 'page' | 'im';
  cardRow?: { id: string; threadId: string };
}

export interface SettleSecretCardInput {
  kind: 'secret';
  teamId: string;
  answer: SecretRequestAnswer;
  secretDeps: SecretCardDeps;
}

export interface SettleCodeCardInput {
  kind: 'code';
  teamId: string;
  answer: CodeRequestAnswer;
  pairedDeviceId: string | null;
  projectPatchDeps: ProjectPatchDeps;
}

export interface SettleConnectorCardInput {
  kind: 'connector';
  teamId: string;
  answer: ConnectorRequestAnswer;
}

export interface SettleProjectCreateCardInput {
  kind: 'project_create';
  teamId: string;
  answer: ProjectCreateAnswer;
  pairedDeviceId: string | null;
  projectCreateDeps: ProjectCreateCardDeps;
}

export type SettleInteractionCardInput =
  | SettleQuestionCardInput
  | SettleProposalCardInput
  | SettleSecretCardInput
  | SettleCodeCardInput
  | SettleConnectorCardInput
  | SettleProjectCreateCardInput;

export type SettleInteractionCardResult =
  | { kind: 'oar_approval'; content: AskUserQuestionContent; settlement: OarApprovalSettlement }
  | { kind: 'oar_question'; content: AskUserQuestionContent | null; cancelled?: true }
  | {
      kind: 'proposal';
      content: AskUserQuestionContent | null;
      proposalId: string;
      status: ProposalStatus;
    }
  | { kind: 'chief_question'; content: AskUserQuestionContent | null; cancelled?: true }
  | { kind: 'secret'; result: SecretRequestAnswered }
  | { kind: 'code'; card: CodeCardContent }
  | { kind: 'connector'; card: ConnectorCardContent }
  | { kind: 'project_create'; card: ProjectCreateCardContent };

const inFlightSettlementsByDb = new WeakMap<object, Map<string, Promise<unknown>>>();

function inFlightMapOf(db: object): Map<string, Promise<unknown>> {
  let map = inFlightSettlementsByDb.get(db);
  if (map === undefined) {
    map = new Map<string, Promise<unknown>>();
    inFlightSettlementsByDb.set(db, map);
  }
  return map;
}

export function refusalAnswersForApprovalCard(card: AskUserQuestionContent): AskUserAnswer[] {
  return card.questions.map((question) => {
    if (question.options.length === 0) {
      return { header: question.header, text: 'Decline' };
    }
    const refuseOption =
      question.options.find((option) => option.decision === 'refuse') ??
      question.options[question.options.length - 1];
    return {
      header: question.header,
      choices: [refuseOption?.label ?? 'Decline'],
    };
  });
}

function answerTexts(answers: readonly AskUserAnswer[]): string[] {
  return answers.flatMap((answer) => answer.attachments ?? []);
}

function requireOarWorkers(deps: SettleInteractionCardDeps): OarWorkerDispatchDeps {
  if (deps.oarWorkers === undefined) {
    throw new HttpError(500, 'oar worker dispatch is unavailable');
  }
  return deps.oarWorkers();
}

export function settleOarApprovalCard(
  deps: SettleInteractionCardDeps,
  input: {
    threadId: string;
    requestId: string;
    sessionId: string;
    answers: AskUserAnswer[];
  },
): OarApprovalSettlement {
  const { settled, resumed } = deps.db.transaction(() => {
    const approvalSession = deps.db
      .select({ projectId: session.projectId })
      .from(session)
      .where(eq(session.id, input.sessionId))
      .get();
    if (approvalSession?.projectId != null) {
      requireUnarchivedProject(deps.db, approvalSession.projectId);
    }
    const outcome = settleOarApproval(deps, {
      threadId: input.threadId,
      requestId: input.requestId,
      answers: input.answers,
    });
    const updated = writeSessionStatus(deps.db, {
      sessionId: input.sessionId,
      status: 'active',
      allowedFromStatuses: ['waiting_approval', 'waiting_question'],
      updatedAt: Date.now(),
    });
    return { settled: outcome, resumed: updated > 0 };
  });
  if (resumed && deps.oarWorkers !== undefined) {
    reopenTodoForFollowup(deps.oarWorkers(), input.sessionId);
  }
  void deps.syncOarApproval?.(settled);
  return settled;
}

async function runSerializedSettlement<T>(
  db: object,
  key: string,
  fn: () => Promise<T>,
): Promise<T> {
  const inFlightSettlements = inFlightMapOf(db);
  const prior = inFlightSettlements.get(key);
  // Queue behind the last waiter, not only behind the running one: otherwise the second and the
  // third settlement of a card start together.
  const current = prior === undefined ? fn() : prior.catch(() => {}).then(fn);
  inFlightSettlements.set(key, current);
  try {
    return await current;
  } finally {
    if (inFlightSettlements.get(key) === current) {
      inFlightSettlements.delete(key);
    }
  }
}

function settleProposalDirect(
  deps: SettleInteractionCardDeps,
  input: SettleProposalCardInput,
): {
  kind: 'proposal';
  content: AskUserQuestionContent | null;
  proposalId: string;
  status: ProposalStatus;
} {
  try {
    const outcome = answerProposal(deps, {
      proposalId: input.proposalId,
      teamId: input.teamId,
      decision: input.decision,
      decidedBy: input.decidedBy,
      viaCard: input.viaCard,
      interactive: input.interactive,
    });
    const settled =
      input.cardRow === undefined
        ? null
        : askQuestionContentOf(
            deps.db
              .select({ content: chiefMessage.content })
              .from(chiefMessage)
              .where(eq(chiefMessage.id, input.cardRow.id))
              .get()?.content,
          );
    return {
      kind: 'proposal',
      content: settled,
      proposalId: input.proposalId,
      status: outcome.status,
    };
  } finally {
    if (input.cardRow !== undefined) {
      publishQuestion(deps, input.cardRow.threadId, input.cardRow.id);
    }
    dispatchActionWakes(deps);
  }
}

/** An answer that never reached the worker must not look answered: put the card back so the owner can try again. */
async function deliverAnswerOrReopen(
  deps: SettleInteractionCardDeps,
  card: { threadId: string; requestId: string; before: AskUserQuestionContent },
  worker: { sessionId: string; clientMessageId: string },
  deliver: () => Promise<unknown>,
): Promise<void> {
  try {
    await deliver();
  } catch (error) {
    if (getFollowup(deps.db, worker.sessionId, worker.clientMessageId) === undefined) {
      writeQuestion(deps.db, card.threadId, card.requestId, card.before, Date.now());
      publishQuestion(deps, card.threadId, card.requestId);
    }
    throw error;
  }
}

async function settleQuestionCard(
  deps: SettleInteractionCardDeps,
  input: SettleQuestionCardInput,
): Promise<SettleInteractionCardResult> {
  const thread = getChiefThread(deps, input.threadId);
  if (!thread || thread.teamId !== input.teamId) {
    throw notFound(`chief thread ${input.threadId}`);
  }
  const answers = input.answers ?? [];
  const maybeApproveWorkerMerge = (
    workerRow: { id: string; teamId: string; projectId: string | null },
    answered: AskUserQuestionContent,
  ) => {
    if (deps.sentByAgent === true) return;
    const workers = deps.oarWorkers?.();
    void maybeAutoApproveMergeQuestionPr(
      {
        db: deps.db,
        ...(workers !== undefined ? { store: workers.store } : {}),
        githubAppTokenSocket: deps.githubAppTokenSocket,
        logger: deps.logger,
      },
      workerRow,
      answered,
      {
        kind: 'human-owner',
        userId: deps.user.id,
        displayName: deps.user.displayName,
        sentByAgent: deps.sentByAgent,
      },
    ).catch((error: unknown) => {
      deps.logger?.warn(
        { err: error, sessionId: workerRow.id, requestId: input.requestId },
        'merge-question PR auto-approval failed',
      );
    });
  };
  if (input.action === 'answer') {
    assertAnswerAttachmentTeam(input.teamId, answers);
  }
  const waiting = deps.db
    .select()
    .from(chiefMessage)
    .where(and(eq(chiefMessage.id, input.requestId), eq(chiefMessage.threadId, input.threadId)))
    .get();
  const card = askQuestionContentOf(waiting?.content);
  const proposalId = card === null ? null : proposalIdOfCard(card);
  if (proposalId === null) {
    requireWritableQuestionTarget(deps.db, thread, [waiting?.projectId]);
  }

  const approvalRef = card === null ? null : oarApprovalRefOf(card);
  if (card !== null && approvalRef !== null) {
    const settled = settleOarApprovalCard(deps, {
      threadId: input.threadId,
      requestId: input.requestId,
      sessionId: approvalRef.sessionId,
      answers: input.action === 'cancel' ? refusalAnswersForApprovalCard(card) : answers,
    });
    const result: SettleInteractionCardResult = {
      kind: 'oar_approval',
      content: settled.content,
      settlement: settled,
    };
    input.onSettled?.(result);
    return result;
  }

  const explicitQuestionRef = card === null ? null : oarQuestionRefOf(card);
  const workerTodoId =
    card !== null && explicitQuestionRef === null && card.merge === undefined && proposalId === null
      ? (card.todoId ?? (card.origin?.kind === 'worker' ? card.origin.todoId : undefined))
      : undefined;
  const fallbackSessionId =
    workerTodoId === undefined
      ? null
      : (deps.db
          .select({ latestBuildId: todo.latestBuildId })
          .from(todo)
          .where(and(eq(todo.id, workerTodoId), eq(todo.teamId, input.teamId)))
          .get()?.latestBuildId ?? null);
  const questionRef =
    explicitQuestionRef ?? (fallbackSessionId !== null ? { sessionId: fallbackSessionId } : null);
  if (card !== null && questionRef !== null) {
    const workerRow = deps.db
      .select()
      .from(session)
      .where(eq(session.id, questionRef.sessionId))
      .get();
    if (input.action === 'cancel') {
      if (workerRow?.projectId != null) {
        requireUnarchivedProject(deps.db, workerRow.projectId);
      }
      const cancelled = deps.db.transaction(() => {
        const content = readQuestion(deps.db, input.threadId, input.requestId);
        if (
          content === null ||
          content.status !== 'pending' ||
          questionAnswerSent(deps.db, questionRef.sessionId, input.requestId)
        ) {
          return null;
        }
        writeQuestion(
          deps.db,
          input.threadId,
          input.requestId,
          {
            ...content,
            status: 'cancelled',
            cancelKind: input.cancelKind ?? 'skipped',
            cancelReason: input.cancelReason ?? t('http.chief.cancel_reason'),
          },
          Date.now(),
        );
        return content;
      });
      if (cancelled !== null) {
        publishQuestion(deps, input.threadId, input.requestId);
        if (
          workerRow &&
          workerRow.teamId === input.teamId &&
          (workerRow.status === 'completed' || cancelled.parkedAt !== undefined)
        ) {
          try {
            await deliverParkedQuestionOutcome(requireOarWorkers(deps), {
              sessionId: workerRow.id,
              prompt: 'The owner cancelled this question.',
              clientMessageId: `${QUESTION_CANCEL_FOLLOWUP_PREFIX}${input.requestId}`,
              grantAttachmentTexts: [],
            });
          } catch (error) {
            deps.logger?.warn(
              { err: error, sessionId: workerRow.id, requestId: input.requestId },
              'failed to resume worker after cancelling parked question',
            );
          }
        }
      }
      return { kind: 'oar_question', content: null, cancelled: true };
    }

    if (!workerRow || workerRow.teamId !== input.teamId) {
      throw notFound(`oar session ${questionRef.sessionId}`);
    }
    if (workerRow.projectId !== null) {
      requireUnarchivedProject(deps.db, workerRow.projectId);
    }
    if (
      workerRow.status !== 'waiting_question' ||
      card.parkedAt !== undefined ||
      explicitQuestionRef === null
    ) {
      const current = readQuestion(deps.db, input.threadId, input.requestId);
      if (current === null) throw notFound(`question ${input.requestId}`);
      if (current.status !== 'pending') {
        const reason = current.status === 'cancelled' ? current.cancelReason : undefined;
        throw new HttpError(
          409,
          `question ${input.requestId} already ${current.status}${reason ? `: ${reason}` : ''}`,
        );
      }
      const answered = deps.db.transaction(() =>
        answerQuestion(deps, {
          threadId: input.threadId,
          requestId: input.requestId,
          answers,
        }),
      );
      const text = formatWorkerQuestionAnswerPrompt(deps.db, workerRow, answered);
      const ownerAnswerTexts = oarQuestionOwnerAnswerTexts(answered);
      const clientMessageId = `${QUESTION_ANSWER_FOLLOWUP_PREFIX}${input.requestId}`;
      await deliverAnswerOrReopen(
        deps,
        { threadId: input.threadId, requestId: input.requestId, before: current },
        { sessionId: workerRow.id, clientMessageId },
        () =>
          deliverParkedQuestionOutcome(requireOarWorkers(deps), {
            sessionId: workerRow.id,
            prompt: text,
            clientMessageId,
            grantAttachmentTexts: ownerAnswerTexts,
          }),
      );
      maybeApproveWorkerMerge(workerRow, answered);
      deps.markNotesSent?.(input.teamId, answerTexts(answered.answers ?? []));
      const result: SettleInteractionCardResult = { kind: 'oar_question', content: answered };
      input.onSettled?.(result);
      return result;
    }

    const { answered, resumed } = deps.db.transaction(() => {
      const settled = answerQuestion(deps, {
        threadId: input.threadId,
        requestId: input.requestId,
        answers,
      });
      const updated = writeSessionStatus(deps.db, {
        sessionId: workerRow.id,
        status: 'active',
        allowedFromStatuses: ['waiting_question'],
        updatedAt: Date.now(),
      });
      return { answered: settled, resumed: updated > 0 };
    });
    const ownerAnswerTexts = oarQuestionOwnerAnswerTexts(answered);
    if (ownerAnswerTexts.length > 0 && deps.oarWorkers !== undefined) {
      try {
        grantWorkerAttachments(deps.oarWorkers(), workerRow.id, {
          texts: ownerAnswerTexts,
          verify: true,
        });
      } catch (err) {
        deps.logger?.warn(
          { workerSessionId: workerRow.id, threadId: input.threadId, err },
          'failed to grant worker attachments from owner answer',
        );
      }
    }
    if (resumed && deps.oarWorkers !== undefined) {
      reopenTodoForFollowup(deps.oarWorkers(), workerRow.id);
    }
    maybeApproveWorkerMerge(workerRow, answered);
    deps.markNotesSent?.(input.teamId, answerTexts(answers));
    const result: SettleInteractionCardResult = { kind: 'oar_question', content: answered };
    input.onSettled?.(result);
    return result;
  }

  if (card !== null && proposalId !== null) {
    if (input.requestId !== proposalCardId(proposalId)) {
      throw notFound(`question ${input.requestId}`);
    }
    if (input.action === 'answer' && answers.some((a) => (a.attachments?.length ?? 0) > 0)) {
      throw new HttpError(400, 'approval answers do not accept attachments');
    }
    let decision: Decision = 'refuse';
    if (input.action === 'answer') {
      const choices = answers.length === 1 ? answers[0]?.choices : undefined;
      const choice = choices?.length === 1 ? choices[0] : undefined;
      decision =
        choice === undefined
          ? 'refuse'
          : decisionOfAnswer(choice, card.questions[0]?.options ?? []);
    }
    input.onProposalLog?.({ proposalId, decision });
    const result = settleProposalDirect(deps, {
      kind: 'proposal',
      teamId: input.teamId,
      proposalId,
      decision,
      decidedBy: input.decidedBy ?? deps.user.id,
      viaCard: true,
      ...(input.interactive !== undefined ? { interactive: input.interactive } : {}),
      cardRow: { id: input.requestId, threadId: input.threadId },
    });
    input.onSettled?.(result);
    return result;
  }

  if (input.action === 'cancel') {
    cancelQuestion(deps, {
      threadId: input.threadId,
      requestId: input.requestId,
      reason: input.cancelReason ?? t('http.chief.cancel_reason'),
      cancelKind: input.cancelKind ?? 'skipped',
    });
    const result: SettleInteractionCardResult = {
      kind: 'chief_question',
      content: null,
      cancelled: true,
    };
    input.onSettled?.(result);
    return result;
  }

  const mergeRevise = card !== null ? extractMergeRevise(card, answers) : null;
  if (
    card !== null &&
    mergeRevise !== null &&
    mergeRevise.feedback !== null &&
    deps.oarWorkers !== undefined
  ) {
    const workers = deps.oarWorkers();
    const answered = deps.db.transaction(() =>
      answerQuestion(deps, {
        threadId: input.threadId,
        requestId: input.requestId,
        answers,
      }),
    );
    const clientMessageId = `merge-revise:${input.requestId}`;
    await deliverAnswerOrReopen(
      deps,
      { threadId: input.threadId, requestId: input.requestId, before: card },
      { sessionId: mergeRevise.sessionId, clientMessageId },
      () =>
        relayOarWorkerInput(
          workers,
          mergeRevise.sessionId,
          {
            text: mergeRevise.feedback ?? 'Owner requested revisions before merging.',
            clientMessageId,
          },
          { origin: 'user' },
        ),
    );
    deps.markNotesSent?.(input.teamId, answerTexts(answers));
    const result: SettleInteractionCardResult = { kind: 'chief_question', content: answered };
    input.onSettled?.(result);
    return result;
  }
  const answered = answerChiefQuestion(deps, input.teamId, {
    threadId: input.threadId,
    requestId: input.requestId,
    answers,
  });
  deps.markNotesSent?.(input.teamId, answerTexts(answers));
  const result: SettleInteractionCardResult = { kind: 'chief_question', content: answered };
  input.onSettled?.(result);
  return result;
}

export async function settleInteractionCard(
  deps: SettleInteractionCardDeps,
  input: SettleInteractionCardInput,
): Promise<SettleInteractionCardResult> {
  if (input.kind === 'secret') {
    const result = await answerSecretCard(input.secretDeps, input.teamId, input.answer);
    return { kind: 'secret', result };
  }
  if (input.kind === 'code') {
    const card = await runSerializedSettlement(deps.db, `code:${input.answer.requestId}`, () =>
      answerCodeCard(
        { ...deps, ...input.projectPatchDeps },
        input.teamId,
        input.answer,
        input.pairedDeviceId,
      ),
    );
    return { kind: 'code', card };
  }
  if (input.kind === 'connector') {
    return runSerializedSettlement(
      deps.db,
      `connector:${input.teamId}:${input.answer.requestId}`,
      async () => {
        const card = await answerConnectorCard(deps, input.teamId, input.answer);
        return { kind: 'connector' as const, card };
      },
    );
  }
  if (input.kind === 'project_create') {
    const card = await runSerializedSettlement(
      deps.db,
      `project_create:${input.answer.requestId}`,
      () =>
        answerProjectCreateCard(
          input.projectCreateDeps,
          input.teamId,
          input.answer,
          input.pairedDeviceId,
        ),
    );
    return { kind: 'project_create', card };
  }
  if (input.kind === 'proposal') {
    return runSerializedSettlement(deps.db, `proposal:${input.proposalId}`, async () =>
      settleProposalDirect(deps, input),
    );
  }
  if (input.action === 'cancel') {
    return settleQuestionCard(deps, input);
  }
  return runSerializedSettlement(deps.db, `question:${input.threadId}:${input.requestId}`, () =>
    settleQuestionCard(deps, input),
  );
}
