import {
  ASK_USER_QUESTION_KIND,
  type AskUserAttachment,
  type AskUserQuestion,
  type AskUserQuestionContent,
  type HelperPolicy,
  type NotificationRecord,
  type NotificationType,
  OAR_TASK_ENDED_REASON,
  REPLY_UI_VS_HTML_PROMPT,
  redactSecrets,
  STEP_DESCRIPTION_PROMPT,
  sanitizeAskUserQuestions,
  stripUnsafeRecommendations,
  type UserRecord,
} from '@cairn/shared';
import { and, eq, isNull } from 'drizzle-orm';
import { formatTopModelsPromptSection } from '../../accounts/providers/top-models.js';
import type { Db } from '../../db/client.js';
import { chief, chiefMessage, chiefThread, notification, session, todo } from '../../db/schema.js';
import {
  type NotificationDeps,
  notifyTodo,
} from '../../integrations/notifications/notifications.js';
import { HttpError } from '../../lib/errors.js';
import { nowMs } from '../../lib/ids.js';
import * as workerPrompts from '../../prompts/worker.js';
import { mergeQuestionAttachments } from '../../runtime/conversations/question-attachments.js';
import {
  evaluatePresenceRouting,
  type PresenceRoutingDecision,
} from '../../runtime/tasks/thread-presence.js';
import { projectTurnContextTraced } from '../../state/projects/project-instructions.js';
import type { TeamStreamHub } from '../../system/events.js';
import {
  closeTaskCardsForSession,
  openWorkerCard,
  publishQuestion,
  readQuestion,
  reaskWorkerCard,
  type StoreDeps,
  writeQuestion,
} from '../coordinator/coordinator-question-store.js';
import {
  announceQuestion,
  type ChiefQuestionDeps,
  validateAnswers,
} from '../coordinator/coordinator-questions.js';
import { coordinatorThreadRow, ensureChief } from '../coordinator/coordinator-store.js';
import { buildForwardApprovalCardFields } from './oar-approval-fields.js';
import {
  isReservedCardMarker,
  OAR_APPROVAL_REQUEST_PREFIX,
  OAR_APPROVAL_SESSION_PREFIX,
  OAR_QUESTION_SESSION_PREFIX,
} from './oar-card-markers.js';

export interface OarControlPlaneDeps extends ChiefQuestionDeps {
  hub: TeamStreamHub;
  user: UserRecord;
}

export type OarQuestionKind = 'question' | 'ask_user';

export interface OarQuestionStreamRecord {
  kind: OarQuestionKind;
  requestId: string;
  questions: readonly AskUserQuestion[];
  provenance?: string;
  askedFor?: readonly string[];
  attachments?: readonly AskUserAttachment[];
}

export interface OarQuestionForwardResult {
  threadId: string;
  requestId: string;
  created: boolean;
  content: AskUserQuestionContent;
  /** The Coordinator only routes the question; the owner is the only one who answers it. */
  answeredByCoordinator: false;
}

/**
 * Resolve the Chief thread that should receive a worker's question/approval card.
 * Web project-channel workers carry `session.parentChiefThreadId` pointing to their
 * project channel (`projectId !== null`); Slack/WeChat/Email and unlinked workers
 * fall back to the Global Coordinator thread.
 */
export function resolveOarTargetThread(
  deps: Parameters<typeof coordinatorThreadRow>[0],
  input: { teamId: string; sessionId?: string | null; parentChiefThreadId?: string | null },
) {
  let parentThreadId = input.parentChiefThreadId?.trim() || null;
  if (parentThreadId === null && input.sessionId) {
    parentThreadId =
      deps.db
        .select({ parentChiefThreadId: session.parentChiefThreadId })
        .from(session)
        .where(and(eq(session.id, input.sessionId), eq(session.teamId, input.teamId)))
        .get()?.parentChiefThreadId ?? null;
  }
  if (parentThreadId !== null) {
    const channel = deps.db
      .select()
      .from(chiefThread)
      .where(
        and(
          eq(chiefThread.id, parentThreadId),
          eq(chiefThread.teamId, input.teamId),
          isNull(chiefThread.archivedAt),
        ),
      )
      .get();
    if (channel !== undefined && channel.projectId !== null) {
      return channel;
    }
  }
  return coordinatorThreadRow(deps, ensureChief(deps, input.teamId));
}

/**
 * Forward an OAR `question` / `ask_user` stream record straight into the owner's
 * conversation and Needs You inbox. No worker `step`/`message` write happens here,
 * and the Coordinator never answers on the owner's behalf.
 */
export function forwardOarQuestion(
  deps: OarControlPlaneDeps,
  input: {
    teamId: string;
    record: OarQuestionStreamRecord;
    sessionId?: string;
    parentChiefThreadId?: string | null;
    createdAt?: number;
    skipSanitize?: boolean;
  },
): OarQuestionForwardResult {
  const { record } = input;
  if (record.kind !== 'question' && record.kind !== 'ask_user') {
    throw new HttpError(400, `unsupported OAR question kind: ${String(record.kind)}`);
  }
  if (record.questions.length === 0) {
    throw new HttpError(400, 'OAR question record carries no questions');
  }
  const thread = resolveOarTargetThread(deps, {
    teamId: input.teamId,
    sessionId: input.sessionId ?? null,
    parentChiefThreadId: input.parentChiefThreadId ?? null,
  });
  const existing = readQuestion(deps.db, thread.id, record.requestId);
  if (existing !== null) {
    return {
      threadId: thread.id,
      requestId: record.requestId,
      created: false,
      content: existing,
      answeredByCoordinator: false,
    };
  }
  const elsewhere = deps.db
    .select({ threadId: chiefMessage.threadId, archivedAt: chiefThread.archivedAt })
    .from(chiefMessage)
    .leftJoin(chiefThread, eq(chiefMessage.threadId, chiefThread.id))
    .where(eq(chiefMessage.id, record.requestId))
    .get();
  if (elsewhere !== undefined && elsewhere.archivedAt !== null) {
    const archivedContent = readQuestion(deps.db, elsewhere.threadId, record.requestId);
    if (archivedContent !== null && archivedContent.status === 'pending') {
      const merged = mergeQuestionAttachments(archivedContent.attachments, record.attachments);
      const nextContent: AskUserQuestionContent = {
        ...archivedContent,
        ...(merged.length > 0 ? { attachments: merged } : {}),
      };
      deps.db
        .update(chiefMessage)
        .set({
          threadId: thread.id,
          projectId: thread.projectId ?? null,
          ...(merged.length > 0 ? { content: JSON.stringify(nextContent) } : {}),
        })
        .where(eq(chiefMessage.id, record.requestId))
        .run();
      announceQuestion(deps, thread.id, record.requestId);
      return {
        threadId: thread.id,
        requestId: record.requestId,
        created: true,
        content: nextContent,
        answeredByCoordinator: false,
      };
    }
  }
  const questions =
    input.skipSanitize === true
      ? [...record.questions]
      : sanitizeAskUserQuestions(stripUnsafeRecommendations(record.questions));
  const open =
    input.sessionId === undefined
      ? null
      : openWorkerCard(deps.db, {
          threadId: thread.id,
          sessionId: input.sessionId,
          markerPrefix: OAR_QUESTION_SESSION_PREFIX,
        });
  if (open !== null) {
    const { parkedAt: _parkedAt, ...held } = open.content;
    const merged = mergeQuestionAttachments(held.attachments, record.attachments);
    const content: AskUserQuestionContent = {
      ...held,
      questions,
      ...(merged.length > 0 ? { attachments: merged } : {}),
    };
    reaskWorkerCard(deps, {
      threadId: thread.id,
      requestId: open.id,
      content,
      askedAt: input.createdAt ?? nowMs(),
    });
    return {
      threadId: thread.id,
      requestId: open.id,
      created: false,
      content,
      answeredByCoordinator: false,
    };
  }
  // `askedFor` is worker-controlled metadata; the session binding is server-owned and appended last.
  const workerAskedFor = (record.askedFor ?? [record.requestId]).filter(
    (marker) => !isReservedCardMarker(marker),
  );
  const linkedTodo =
    input.sessionId === undefined
      ? undefined
      : deps.db
          .select({ id: todo.id, title: todo.title })
          .from(todo)
          .where(eq(todo.latestBuildId, input.sessionId))
          .get();
  const attachments = mergeQuestionAttachments(undefined, record.attachments);
  const content: AskUserQuestionContent = {
    kind: ASK_USER_QUESTION_KIND,
    requestId: record.requestId,
    status: 'pending',
    questions,
    answers: null,
    ...(linkedTodo !== undefined ? { todoId: linkedTodo.id } : {}),
    origin:
      linkedTodo !== undefined
        ? { kind: 'worker', todoId: linkedTodo.id, title: linkedTodo.title }
        : { kind: 'coordinator' },
    ...(record.provenance !== undefined ? { provenance: record.provenance } : {}),
    askedFor: [
      ...workerAskedFor,
      ...(input.sessionId !== undefined
        ? [`${OAR_QUESTION_SESSION_PREFIX}${input.sessionId}`]
        : []),
    ],
    ...(attachments.length > 0 ? { attachments } : {}),
  };
  const inserted = deps.db
    .insert(chiefMessage)
    .values({
      id: record.requestId,
      threadId: thread.id,
      role: 'assistant',
      content: JSON.stringify(content),
      projectId: thread.projectId ?? null,
      createdAt: input.createdAt ?? nowMs(),
    })
    .onConflictDoNothing()
    .run();
  if (inserted.changes > 0) {
    announceQuestion(deps, thread.id, record.requestId);
  }
  return {
    threadId: thread.id,
    requestId: record.requestId,
    created: inserted.changes > 0,
    content,
    answeredByCoordinator: false,
  };
}

export const OAR_LIFECYCLE_OUTCOMES = [
  'waiting_approval',
  'waiting_question',
  'needs_attention',
  'rate_limited',
  'completed',
  'failed',
] as const;

export type OarLifecycleOutcome = (typeof OAR_LIFECYCLE_OUTCOMES)[number];

/** OAR lifecycle outcomes reuse the existing notification vocabulary. */
export const OAR_LIFECYCLE_NOTIFICATION_TYPE = {
  waiting_approval: 'plan_ready',
  waiting_question: 'build_review',
  needs_attention: 'build_review',
  rate_limited: 'quota_wait',
  completed: 'todo_done',
  failed: 'todo_failed',
} as const satisfies Record<OarLifecycleOutcome, NotificationType>;

export interface OarLifecycleTarget {
  id: string;
  teamId: string;
  title: string;
  projectId: string | null;
  seqNum: number | null;
}

export interface OarLifecycleDelivery {
  status: 'none' | 'suppressed' | 'desktop' | 'pending_away' | 'away' | 'read';
  target: string | null;
  dueAt: number | null;
}

export interface OarLifecycleRouteResult {
  notificationType: NotificationType;
  decision: PresenceRoutingDecision;
  notification: NotificationRecord;
  delivery: OarLifecycleDelivery;
}

export function isCoordinatorWatchedWorker(
  db: Db,
  input: { sessionId: string; teamId: string; parentChiefThreadId?: string | null },
): boolean {
  const isLiveThread = (threadId: string) => {
    const row = db
      .select({ id: chiefThread.id, archivedAt: chiefThread.archivedAt })
      .from(chiefThread)
      .where(eq(chiefThread.id, threadId))
      .get();
    return row !== undefined && row.archivedAt === null;
  };
  const linked = db
    .select({ id: todo.id })
    .from(todo)
    .where(and(eq(todo.latestBuildId, input.sessionId), eq(todo.teamId, input.teamId)))
    .get();
  if (linked !== undefined) {
    for (const chiefRow of db
      .select({ watches: chief.watches })
      .from(chief)
      .where(eq(chief.teamId, input.teamId))
      .all()) {
      for (const watch of chiefRow.watches) {
        if (watch.todoId === linked.id && isLiveThread(watch.threadId)) {
          return true;
        }
      }
    }
  }
  return input.parentChiefThreadId != null && isLiveThread(input.parentChiefThreadId);
}

/**
 * Presence routing keys on the task the owner can open. A worker session linked
 * to a todo notifies for that todo; an unlinked session falls back to itself.
 */
export function oarLifecycleTargetOf(
  db: Db,
  input: { sessionId: string; teamId: string; kind?: string },
): OarLifecycleTarget {
  const linked = db.select().from(todo).where(eq(todo.latestBuildId, input.sessionId)).get();
  if (linked !== undefined) {
    return {
      id: linked.id,
      teamId: linked.teamId,
      title: linked.title,
      projectId: linked.projectId,
      seqNum: linked.seqNum,
    };
  }
  return {
    id: input.sessionId,
    teamId: input.teamId,
    title: `OAR ${input.kind ?? 'worker'} session`,
    projectId: null,
    seqNum: null,
  };
}

/**
 * Map an OAR lifecycle outcome through the existing presence router: desktop-active
 * owners get a desktop delivery, absent owners go away (IM / WebPush), and silent
 * completion outcomes never wake the owner.
 */
export function routeOarLifecycleOutcome(
  deps: NotificationDeps,
  target: OarLifecycleTarget,
  outcome: OarLifecycleOutcome,
  now = nowMs(),
  snippetOverride?: string | null,
): OarLifecycleRouteResult {
  const notificationType = OAR_LIFECYCLE_NOTIFICATION_TYPE[outcome];
  const decision = evaluatePresenceRouting(deps.db, deps.user.id, target.id, now);
  const notificationRecord = notifyTodo(
    deps,
    target,
    notificationType,
    null,
    snippetOverride ?? null,
  );
  const delivery = deps.db
    .select({
      status: notification.deliveryStatus,
      target: notification.deliveryTarget,
      dueAt: notification.deliveryDueAt,
    })
    .from(notification)
    .where(eq(notification.id, notificationRecord.id))
    .get() ?? { status: 'none' as const, target: null, dueAt: null };
  return { notificationType, decision, notification: notificationRecord, delivery };
}

export function oarQuestionRefOf(content: AskUserQuestionContent): { sessionId: string } | null {
  for (const marker of [...(content.askedFor ?? [])].reverse()) {
    if (marker.startsWith(OAR_QUESTION_SESSION_PREFIX)) {
      return { sessionId: marker.slice(OAR_QUESTION_SESSION_PREFIX.length) };
    }
  }
  return null;
}

export function oarQuestionAnswerText(content: {
  questions: readonly { header: string; question: string }[];
  answers:
    | readonly {
        text?: string | undefined;
        choices?: readonly string[] | undefined;
        attachments?: readonly string[] | undefined;
      }[]
    | null;
}): string {
  const lines = content.questions.map((question, index) => {
    const answer = content.answers?.[index];
    const body = (answer?.text ?? answer?.choices?.join(', ') ?? '').trim().replace(/\n/g, '\n  ');
    const attachmentLines = (answer?.attachments ?? [])
      .map((item) => item.trim())
      .filter((item) => item !== '');
    const replyLine = body !== '' ? `  Answer: ${body}` : '  Answer:';
    return attachmentLines.length > 0
      ? `- ${question.header}: ${question.question}\n${replyLine}\n${attachmentLines.join('\n')}`
      : `- ${question.header}: ${question.question}\n${replyLine}`;
  });
  return [
    'The owner answered the question that paused this work.',
    ...lines,
    'Use that answer and resume the work; ask again only if the answer is genuinely insufficient.',
  ].join('\n');
}

export function oarQuestionOwnerAnswerTexts(content: {
  questions: readonly { options?: readonly { label: string }[] | undefined }[];
  answers:
    | readonly {
        text?: string | undefined;
        choices?: readonly string[] | undefined;
        attachments?: readonly string[] | undefined;
      }[]
    | null;
}): string[] {
  const texts: string[] = [];
  for (let index = 0; index < content.questions.length; index += 1) {
    const question = content.questions[index];
    const answer = content.answers?.[index];
    if (!question || !answer) continue;
    for (const token of answer.attachments ?? []) {
      const trimmed = token.trim();
      if (trimmed !== '') texts.push(trimmed);
    }
    const predefinedLabels = new Set((question.options ?? []).map((option) => option.label));
    if (predefinedLabels.size === 0) {
      if (typeof answer.text === 'string' && answer.text.trim() !== '') {
        texts.push(answer.text);
      }
      continue;
    }
    for (const choice of answer.choices ?? []) {
      if (!predefinedLabels.has(choice) && choice.trim() !== '') {
        texts.push(choice);
      }
    }
  }
  return texts;
}

export { OAR_TASK_ENDED_REASON };

/** A session's pending cards belong to the task: they close only when it ends. */
export function closeOarWorkerCardsForSession(
  deps: StoreDeps,
  sessionId: string,
  options: { includeParked?: boolean } = {},
): number {
  return closeTaskCardsForSession(deps, sessionId, OAR_TASK_ENDED_REASON, {
    ...options,
    cancelKind: 'task_ended',
  });
}

export interface OarApprovalStreamRecord {
  requestId: string;
  text?: string;
  type?: string;
  native?: unknown;
  command?: string;
}

export function oarApprovalCardId(sessionId: string, requestId: string): string {
  return `oar-approval-${sessionId}-${requestId}`.replace(/[^A-Za-z0-9_-]/g, '-');
}

function approvalPrompt(record: OarApprovalStreamRecord): string {
  const raw =
    record.text ??
    (typeof record.type === 'string' && record.type !== '' ? `Approve ${record.type}` : null) ??
    'Approve this sensitive action?';
  const clean = String(redactSecrets(raw).value).trim();
  return clean === '' ? 'Approve this sensitive action?' : clean;
}

export interface OarApprovalForwardResult {
  threadId: string;
  requestId: string;
  cardId: string;
  created: boolean;
  content: AskUserQuestionContent;
}

/**
 * Forward an OAR approval request to the owner as a durable, redacted card.
 * The worker remains blocked at its runtime/host-tool request; answering the
 * card is the only path that produces a resume input for that worker.
 */
export function forwardOarApproval(
  deps: OarControlPlaneDeps,
  input: {
    teamId: string;
    sessionId: string;
    record: OarApprovalStreamRecord;
    parentChiefThreadId?: string | null;
  },
): OarApprovalForwardResult {
  if (input.record.requestId.trim() === '') throw new HttpError(400, 'approval requestId is empty');
  const thread = resolveOarTargetThread(deps, {
    teamId: input.teamId,
    sessionId: input.sessionId,
    parentChiefThreadId: input.parentChiefThreadId ?? null,
  });
  const cardId = oarApprovalCardId(input.sessionId, input.record.requestId);
  const existing = readQuestion(deps.db, thread.id, cardId);
  if (existing !== null) {
    return {
      threadId: thread.id,
      requestId: input.record.requestId,
      cardId,
      created: false,
      content: existing,
    };
  }
  const elsewhere = deps.db
    .select({ threadId: chiefMessage.threadId, archivedAt: chiefThread.archivedAt })
    .from(chiefMessage)
    .leftJoin(chiefThread, eq(chiefMessage.threadId, chiefThread.id))
    .where(eq(chiefMessage.id, cardId))
    .get();
  if (elsewhere !== undefined && elsewhere.archivedAt !== null) {
    const archivedContent = readQuestion(deps.db, elsewhere.threadId, cardId);
    if (archivedContent !== null && archivedContent.status === 'pending') {
      deps.db
        .update(chiefMessage)
        .set({ threadId: thread.id, projectId: thread.projectId ?? null })
        .where(eq(chiefMessage.id, cardId))
        .run();
      announceQuestion(deps, thread.id, cardId);
      return {
        threadId: thread.id,
        requestId: input.record.requestId,
        cardId,
        created: true,
        content: archivedContent,
      };
    }
  }
  const cardFields = buildForwardApprovalCardFields(deps.db, input.sessionId, input.record.command);
  const questions: AskUserQuestion[] = [
    {
      header: 'Sensitive approval',
      question: approvalPrompt(input.record),
      ...(cardFields.command !== undefined ? { command: cardFields.command } : {}),
      options: cardFields.options,
    },
  ];
  const open = openWorkerCard(deps.db, {
    threadId: thread.id,
    sessionId: input.sessionId,
    markerPrefix: OAR_APPROVAL_SESSION_PREFIX,
  });
  if (open !== null) {
    const content: AskUserQuestionContent = { ...open.content, questions };
    reaskWorkerCard(deps, { threadId: thread.id, requestId: open.id, content, askedAt: nowMs() });
    return {
      threadId: thread.id,
      requestId: input.record.requestId,
      cardId: open.id,
      created: false,
      content,
    };
  }
  const approvalTodo =
    cardFields.todoId === undefined
      ? undefined
      : deps.db
          .select({ id: todo.id, title: todo.title })
          .from(todo)
          .where(eq(todo.id, cardFields.todoId))
          .get();
  const content: AskUserQuestionContent = {
    kind: ASK_USER_QUESTION_KIND,
    requestId: cardId,
    status: 'pending',
    questions,
    answers: null,
    ...(cardFields.todoId !== undefined ? { todoId: cardFields.todoId } : {}),
    origin:
      approvalTodo !== undefined
        ? { kind: 'worker', todoId: approvalTodo.id, title: approvalTodo.title }
        : { kind: 'coordinator' },
    askedFor: [
      `${OAR_APPROVAL_SESSION_PREFIX}${input.sessionId}`,
      `${OAR_APPROVAL_REQUEST_PREFIX}${input.record.requestId}`,
    ],
  };
  const inserted = deps.db
    .insert(chiefMessage)
    .values({
      id: cardId,
      threadId: thread.id,
      role: 'assistant',
      content: JSON.stringify(content),
      projectId: thread.projectId ?? null,
      createdAt: nowMs(),
    })
    .onConflictDoNothing()
    .run();
  if (inserted.changes > 0) announceQuestion(deps, thread.id, cardId);
  return {
    threadId: thread.id,
    requestId: input.record.requestId,
    cardId,
    created: inserted.changes > 0,
    content,
  };
}

export function oarApprovalRefOf(
  content: AskUserQuestionContent,
): { sessionId: string; approvalRequestId: string } | null {
  let sessionId: string | null = null;
  let approvalRequestId: string | null = null;
  for (const marker of content.askedFor ?? []) {
    if (marker.startsWith(OAR_APPROVAL_SESSION_PREFIX))
      sessionId = marker.slice(OAR_APPROVAL_SESSION_PREFIX.length);
    if (marker.startsWith(OAR_APPROVAL_REQUEST_PREFIX))
      approvalRequestId = marker.slice(OAR_APPROVAL_REQUEST_PREFIX.length);
  }
  return sessionId !== null && approvalRequestId !== null ? { sessionId, approvalRequestId } : null;
}

export interface OarApprovalSettlement {
  content: AskUserQuestionContent;
  sessionId: string;
  approvalRequestId: string;
  approved: boolean;
  decision: 'allow-once' | 'refuse';
  answerText: string;
}

/** Settle an OAR approval card; the caller relays `answerText` to the blocked worker. */
export function settleOarApproval(
  deps: OarControlPlaneDeps,
  input: { threadId: string; requestId: string; answers: Parameters<typeof validateAnswers>[1] },
): OarApprovalSettlement {
  const content = readQuestion(deps.db, input.threadId, input.requestId);
  if (content === null) throw new HttpError(404, `approval ${input.requestId}`);
  const ref = oarApprovalRefOf(content);
  if (ref === null) throw new HttpError(404, `approval ${input.requestId}`);
  if (content.status !== 'pending')
    throw new HttpError(409, `approval ${input.requestId} already ${content.status}`);
  const validated = validateAnswers(content, input.answers, { allowAttachments: false });
  const choice = validated[0]?.choices?.[0] ?? validated[0]?.text ?? 'Decline';
  const option = content.questions[0]?.options.find((candidate) => candidate.label === choice);
  const approved = option?.decision === 'allow-once' || choice === 'Approve';
  const answeredAt = nowMs();
  const next: AskUserQuestionContent = {
    ...content,
    status: 'answered',
    answers: validated,
    answeredAt,
    answeredBy: 'person',
  };
  writeQuestion(deps.db, input.threadId, input.requestId, next, answeredAt);
  publishQuestion(deps, input.threadId, input.requestId);
  return {
    content: next,
    sessionId: ref.sessionId,
    approvalRequestId: ref.approvalRequestId,
    approved,
    decision: approved ? 'allow-once' : 'refuse',
    answerText: `Approval ${ref.approvalRequestId}: ${approved ? 'approved' : 'declined'} by the owner.`,
  };
}

export class OarSystemPromptReplacementError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'OarSystemPromptReplacementError';
  }
}

export interface OarAppendSystemPromptInput {
  teamId: string;
  agentId: string | null;
  projectId: string | null;
  threadId?: string;
  dataDir?: string;
  existingAppendSystemPrompt?: string | null;
  systemPromptReplacement?: string | null;
  helperPolicy?: HelperPolicy | undefined;
}

export interface OarAppendSystemPromptResult {
  appendSystemPrompt: string | null;
  memoryIds: string[];
  memoriesOmitted: number;
  /** OAR workers only ever receive appended context; the base system prompt is never replaced. */
  replaced: false;
}

export function buildOarAppendSystemPrompt(
  db: Db,
  input: OarAppendSystemPromptInput,
): OarAppendSystemPromptResult {
  const replacement = input.systemPromptReplacement;
  if (typeof replacement === 'string' && replacement.trim() !== '') {
    throw new OarSystemPromptReplacementError(
      'OAR workers receive project instructions via appendSystemPrompt; replacing the system prompt is not allowed',
    );
  }
  const traced = projectTurnContextTraced(db, {
    teamId: input.teamId,
    agentId: input.agentId,
    projectId: input.projectId,
    ...(input.threadId !== undefined ? { threadId: input.threadId } : {}),
    ...(input.dataDir !== undefined ? { dataDir: input.dataDir } : {}),
  });
  const existing = input.existingAppendSystemPrompt?.trim() ?? '';
  const { helperPolicy } = input;
  const hasPolicy = helperPolicy !== undefined;
  const appendSystemPrompt = [
    existing,
    hasPolicy ? workerPrompts.buildWorkerHelperInstructions(helperPolicy) : '',
    hasPolicy ? workerPrompts.WORKER_HAND_BACK_INSTRUCTIONS : '',
    hasPolicy ? REPLY_UI_VS_HTML_PROMPT : '',
    hasPolicy ? STEP_DESCRIPTION_PROMPT : '',
    traced?.text ?? '',
    hasPolicy && helperPolicy !== 'none'
      ? formatTopModelsPromptSection(db, input.teamId, { includeRoleMetadata: true })
      : '',
  ]
    .filter((part) => part !== '')
    .join('\n\n');
  return {
    appendSystemPrompt: appendSystemPrompt === '' ? null : appendSystemPrompt,
    memoryIds: traced?.memoryIds ?? [],
    memoriesOmitted: traced?.memoriesOmitted ?? 0,
    replaced: false,
  };
}
