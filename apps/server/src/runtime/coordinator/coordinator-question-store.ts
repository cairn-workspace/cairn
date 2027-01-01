import {
  ACTION_PROPOSAL_CARD_MARKER,
  AGENT_ASK_CLOSED_BY_MESSAGE_REASON,
  AGENT_ASK_PARKED_REASON,
  AGENT_TURN_END_REASON,
  ASK_USER_QUESTION_KIND,
  type AskUserAnswer,
  type AskUserCancelKind,
  type AskUserQuestion,
  type AskUserQuestionContent,
  askUserQuestionContentSchema,
  type Locale,
  mentionsAsText,
  resolveAskUserCancelKind,
  TRANSCRIPT_PROMPT_ROW_ID_PREFIX,
  TURN_ERROR_ID_PREFIX,
  uiText,
} from '@cairn/shared';
import { and, desc, eq, gt, gte, isNull, like, or, type SQL, sql } from 'drizzle-orm';
import type { Db } from '../../db/client.js';
import {
  chiefMessage,
  chiefThread,
  coordinatorInput,
  oarSessionFollowup,
} from '../../db/schema.js';
import { HttpError } from '../../lib/errors.js';
import { nowMs } from '../../lib/ids.js';
import { KeyedWakeup } from '../../lib/wait-signal.js';
import {
  isOarWorkerCard,
  OAR_QUESTION_SESSION_PREFIX,
  oarCardSessionIdOf,
  oarSessionMarkers,
  QUESTION_ANSWER_FOLLOWUP_PREFIX,
} from '../../runtime/oar/oar-card-markers.js';
import type { ConversationStreamHub } from '../../system/events.js';

export interface StoreDeps {
  db: Db;
  convHub?: ConversationStreamHub;
}

export const CHIEF_TURN_END_REASON = AGENT_TURN_END_REASON;

export const ASK_PARKED_REASON = AGENT_ASK_PARKED_REASON;

export const ASK_CLOSED_BY_MESSAGE_REASON = AGENT_ASK_CLOSED_BY_MESSAGE_REASON;

export { ACTION_PROPOSAL_CARD_MARKER };

export const APPROVAL_CARD_ID_PREFIX = 'approval-';

export function proposalIdOfCard(content: AskUserQuestionContent): string | null {
  const marker = content.askedFor?.find((entry) => entry.startsWith(ACTION_PROPOSAL_CARD_MARKER));
  return marker === undefined ? null : marker.slice(ACTION_PROPOSAL_CARD_MARKER.length);
}

export function isForwardedCard(content: AskUserQuestionContent): boolean {
  return content.forwardedFrom !== undefined;
}

function isMergeCard(content: AskUserQuestionContent): boolean {
  return content.merge !== undefined;
}

export function askQuestionContentOf(content: unknown): AskUserQuestionContent | null {
  let parsed: unknown = content;
  if (typeof content === 'string') {
    try {
      parsed = JSON.parse(content);
    } catch {
      return null;
    }
  }
  if (
    parsed === null ||
    typeof parsed !== 'object' ||
    (parsed as { kind?: unknown }).kind !== ASK_USER_QUESTION_KIND
  ) {
    return null;
  }
  const row = askUserQuestionContentSchema.safeParse(parsed);
  return row.success ? row.data : null;
}

export function pendingChiefQuestionSql(options: { standaloneOnly?: boolean } = {}): SQL {
  const stringForwardedClause =
    options.standaloneOnly === true
      ? sql` and json_type(${chiefMessage.content} ->> '$', '$.forwardedFrom') is null`
      : sql``;
  const objectForwardedClause =
    options.standaloneOnly === true
      ? sql` and json_type(${chiefMessage.content}, '$.forwardedFrom') is null`
      : sql``;
  return sql`instr(${chiefMessage.content}, ${ASK_USER_QUESTION_KIND}) > 0 and instr(${chiefMessage.content}, 'pending') > 0 and json_valid(${chiefMessage.content}) = 1 and ((json_type(${chiefMessage.content}) = 'text' and json_valid(${chiefMessage.content} ->> '$') = 1 and json_extract(${chiefMessage.content} ->> '$', '$.kind') = ${ASK_USER_QUESTION_KIND} and json_extract(${chiefMessage.content} ->> '$', '$.status') = 'pending'${stringForwardedClause}) or (json_type(${chiefMessage.content}) = 'object' and json_extract(${chiefMessage.content}, '$.kind') = ${ASK_USER_QUESTION_KIND} and json_extract(${chiefMessage.content}, '$.status') = 'pending'${objectForwardedClause}))`;
}

export function readQuestion(
  db: Db,
  threadId: string,
  requestId: string,
): AskUserQuestionContent | null {
  const row = db
    .select()
    .from(chiefMessage)
    .where(and(eq(chiefMessage.id, requestId), eq(chiefMessage.threadId, threadId)))
    .get();
  return row === undefined ? null : askQuestionContentOf(row.content);
}

export function questionNoticeText(questions: readonly AskUserQuestion[], locale: Locale): string {
  return questions
    .map((question) => {
      const plain = mentionsAsText(question.question);
      const options = question.options.map((option) => mentionsAsText(option.label)).join(' / ');
      return options.length > 0
        ? uiText(locale, 'misc.question.with_options', { question: plain, options })
        : plain;
    })
    .join('\n');
}

export function pendingQuestionInThread(
  db: Db,
  threadId: string,
  options?: { sinceCreatedAt?: number },
): { requestId: string; questions: AskUserQuestion[]; owned: string[] } | null {
  const where =
    options?.sinceCreatedAt === undefined
      ? eq(chiefMessage.threadId, threadId)
      : and(
          eq(chiefMessage.threadId, threadId),
          gte(chiefMessage.createdAt, options.sinceCreatedAt),
        );
  const rows = db
    .select()
    .from(chiefMessage)
    .where(where)
    .orderBy(desc(chiefMessage.createdAt))
    .all();
  for (const row of rows) {
    const content = askQuestionContentOf(row.content);
    if (content === null || content.status !== 'pending' || content.questions.length === 0)
      continue;
    return {
      requestId: row.id,
      questions: content.questions,
      owned: [row.id, ...(content.askedFor ?? [])],
    };
  }
  return null;
}

function askingTurnProjectId(db: Db, threadId: string): string | null {
  // Per-turn scope lived on the retired step row; the thread's project is the surviving scope.
  return (
    db
      .select({ projectId: chiefThread.projectId })
      .from(chiefThread)
      .where(eq(chiefThread.id, threadId))
      .get()?.projectId ?? null
  );
}

export function questionAskedAt(db: Db, threadId: string, requestId: string): number | null {
  return (
    db
      .select({ createdAt: chiefMessage.createdAt })
      .from(chiefMessage)
      .where(and(eq(chiefMessage.id, requestId), eq(chiefMessage.threadId, threadId)))
      .get()?.createdAt ?? null
  );
}

export function ownerSpokeSince(
  db: Db,
  threadId: string,
  since: number,
  besidesMessageId?: string,
): boolean {
  return db
    .select({ id: chiefMessage.id })
    .from(chiefMessage)
    .where(
      and(
        eq(chiefMessage.threadId, threadId),
        eq(chiefMessage.role, 'user'),
        gt(chiefMessage.createdAt, since),
        or(isNull(chiefMessage.origin), eq(chiefMessage.origin, 'user')),
      ),
    )
    .all()
    .some(
      (row) => row.id !== besidesMessageId && !row.id.startsWith(TRANSCRIPT_PROMPT_ROW_ID_PREFIX),
    );
}

export function parkedReply(content: AskUserQuestionContent): AskUserQuestionContent {
  return { ...content, status: 'cancelled', cancelReason: ASK_PARKED_REASON };
}

export const chiefQuestionWakeups = new KeyedWakeup();

export function writeQuestion(
  db: Db,
  threadId: string,
  requestId: string,
  content: AskUserQuestionContent,
  createdAt: number,
  projectId?: string | null,
): void {
  db.insert(chiefMessage)
    .values({
      id: requestId,
      threadId,
      role: 'assistant',
      content: JSON.stringify(content),
      projectId: projectId !== undefined ? projectId : askingTurnProjectId(db, threadId),
      createdAt,
    })
    .onConflictDoUpdate({
      target: chiefMessage.id,
      set: { content: JSON.stringify(content) },
    })
    .run();
  db.update(chiefThread).set({ updatedAt: nowMs() }).where(eq(chiefThread.id, threadId)).run();
  chiefQuestionWakeups.notify(requestId);
}

export function publishQuestion(deps: StoreDeps, threadId: string, requestId: string): void {
  const row = deps.db
    .select()
    .from(chiefMessage)
    .where(and(eq(chiefMessage.id, requestId), eq(chiefMessage.threadId, threadId)))
    .get();
  if (row === undefined) return;
  deps.convHub?.publishMessage(threadId, {
    id: row.id,
    role: row.role,
    content: row.content,
    projectId: row.projectId,
    createdAt: row.createdAt,
  });
}

export function cancelQuestion(
  deps: StoreDeps,
  input: { threadId: string; requestId: string; reason: string; cancelKind?: AskUserCancelKind },
): void {
  const content = readQuestion(deps.db, input.threadId, input.requestId);
  if (content !== null && proposalIdOfCard(content) !== null) {
    throw new HttpError(403, 'an approval card is answered only on its card in Cairn');
  }
  if (content !== null && isForwardedCard(content)) {
    throw new HttpError(409, 'a task question is settled by answering it or closing the task');
  }
  if (content !== null && isOarWorkerCard(content)) {
    throw new HttpError(409, 'a task question is settled by answering it or closing the task');
  }
  if (content === null || content.status !== 'pending') return;
  const next: AskUserQuestionContent = {
    ...content,
    status: 'cancelled',
    cancelKind: input.cancelKind ?? resolveAskUserCancelKind({ cancelReason: input.reason }),
    cancelReason: input.reason,
  };
  writeQuestion(deps.db, input.threadId, input.requestId, next, nowMs());
  publishQuestion(deps, input.threadId, input.requestId);
}

function pendingSingleQuestions(
  db: Db,
  threadId: string,
  projectId: string | null,
): { requestId: string; question: AskUserQuestion; askedAt: number }[] {
  return db
    .select()
    .from(chiefMessage)
    .where(eq(chiefMessage.threadId, threadId))
    .all()
    .flatMap((row) => {
      const content = askQuestionContentOf(row.content);
      const question = content?.questions[0];
      return content !== null &&
        question !== undefined &&
        content.status === 'pending' &&
        (projectId === null || row.projectId === projectId) &&
        !row.id.startsWith(APPROVAL_CARD_ID_PREFIX) &&
        !isOarWorkerCard(content) &&
        proposalIdOfCard(content) === null &&
        !isForwardedCard(content) &&
        !isMergeCard(content) &&
        content.questions.length === 1
        ? [{ requestId: row.id, question, askedAt: row.createdAt }]
        : [];
    });
}

function stillTheLastThingAsked(
  db: Db,
  threadId: string,
  askedAt: number,
  messageId: string,
): boolean {
  const laterTurn = db
    .select({ id: coordinatorInput.id })
    .from(coordinatorInput)
    .where(and(eq(coordinatorInput.threadId, threadId), gt(coordinatorInput.createdAt, askedAt)))
    .get();
  return laterTurn === undefined && !ownerSpokeSince(db, threadId, askedAt, messageId);
}

export function questionsAnsweredBy(
  db: Db,
  threadId: string,
  projectId: string | null,
  text: string,
  messageId: string,
): { requestId: string; answer: AskUserAnswer }[] {
  const pending = pendingSingleQuestions(db, threadId, projectId);
  const plain = pending
    .filter(({ question }) => question.options.length === 0)
    .map(({ requestId, question }) => ({ requestId, answer: { header: question.header, text } }));
  const picked = pending.flatMap(({ requestId, question, askedAt }) => {
    const option =
      question.multiSelect || !stillTheLastThingAsked(db, threadId, askedAt, messageId)
        ? undefined
        : question.options.find((o) => o.label.trim().toLowerCase() === text.toLowerCase());
    return option === undefined
      ? []
      : [{ requestId, answer: { header: question.header, choices: [option.label] } }];
  });
  return picked.length === 1 ? [...plain, ...picked] : plain;
}

export function replaceMergeCards(deps: StoreDeps, threadId: string, sessionId: string): void {
  const rows = deps.db.select().from(chiefMessage).where(eq(chiefMessage.threadId, threadId)).all();
  for (const row of rows) {
    const content = askQuestionContentOf(row.content);
    if (content?.status !== 'pending' || content.merge?.sessionId !== sessionId) continue;
    cancelQuestion(deps, {
      threadId,
      requestId: row.id,
      reason:
        'A newer merge confirmation for this task is already in front of the owner. Do not ask again.',
      cancelKind: 'replaced',
    });
  }
}

function closableCard(row: { id: string; content: unknown }): AskUserQuestionContent | null {
  if (row.id.startsWith(APPROVAL_CARD_ID_PREFIX)) return null;
  const content = askQuestionContentOf(row.content);
  return content === null ||
    content.status !== 'pending' ||
    isOarWorkerCard(content) ||
    proposalIdOfCard(content) !== null ||
    isForwardedCard(content) ||
    isMergeCard(content)
    ? null
    : content;
}

function closeByMessage(
  deps: StoreDeps,
  threadId: string,
  requestId: string,
  content: AskUserQuestionContent,
): void {
  const next: AskUserQuestionContent = {
    ...content,
    status: 'cancelled',
    cancelKind: 'superseded_by_message',
    cancelReason: ASK_CLOSED_BY_MESSAGE_REASON,
  };
  writeQuestion(deps.db, threadId, requestId, next, nowMs());
  publishQuestion(deps, threadId, requestId);
}

export function deferQuestionsForOwnerMessage(
  deps: StoreDeps,
  threadId: string,
  projectId: string | null,
  at = nowMs(),
): void {
  const rows = deps.db.select().from(chiefMessage).where(eq(chiefMessage.threadId, threadId)).all();
  for (const row of rows) {
    if (projectId !== null && row.projectId !== projectId) continue;
    const content = closableCard(row);
    if (content === null) continue;
    const next: AskUserQuestionContent = {
      ...content,
      parkedAt: content.parkedAt ?? at,
      deferredAt: content.deferredAt ?? at,
    };
    writeQuestion(deps.db, threadId, row.id, next, row.createdAt);
    publishQuestion(deps, threadId, row.id);
  }
}

export function closeQuestionsForOwnerMessage(
  deps: StoreDeps,
  threadId: string,
  projectId: string | null,
): AskUserQuestion[] {
  const closed: AskUserQuestion[] = [];
  const rows = deps.db.select().from(chiefMessage).where(eq(chiefMessage.threadId, threadId)).all();
  for (const row of rows) {
    if (projectId !== null && row.projectId !== projectId) continue;
    const content = closableCard(row);
    if (content === null) continue;
    closeByMessage(deps, threadId, row.id, content);
    closed.push(...content.questions);
  }
  return closed;
}

export function questionAnswerSent(db: Db, sessionId: string, requestId: string): boolean {
  return (
    db
      .select({ id: oarSessionFollowup.id })
      .from(oarSessionFollowup)
      .where(
        and(
          eq(oarSessionFollowup.sessionId, sessionId),
          eq(oarSessionFollowup.clientMessageId, `${QUESTION_ANSWER_FOLLOWUP_PREFIX}${requestId}`),
        ),
      )
      .get() !== undefined
  );
}

function isOarQuestionCardForSession(content: AskUserQuestionContent, sessionId: string): boolean {
  const expected = `${OAR_QUESTION_SESSION_PREFIX}${sessionId}`;
  return (content.askedFor ?? []).includes(expected);
}

export function pendingTaskCardIds(db: Db, sessionId: string): string[] {
  const patterns = oarSessionMarkers(sessionId).map((marker) => `%${marker}%`);
  const rows = db
    .select({ id: chiefMessage.id, content: chiefMessage.content })
    .from(chiefMessage)
    .where(
      and(
        eq(chiefMessage.role, 'assistant'),
        or(...patterns.map((pattern) => like(chiefMessage.content, pattern))),
      ),
    )
    .all();
  return rows
    .flatMap((row) => {
      const content = askQuestionContentOf(row.content);
      return content !== null &&
        content.status === 'pending' &&
        oarCardSessionIdOf(content) === sessionId &&
        !questionAnswerSent(db, sessionId, row.id)
        ? [row.id]
        : [];
    })
    .sort();
}

export function hasPendingTaskCard(db: Db, sessionId: string): boolean {
  return pendingTaskCardIds(db, sessionId).length > 0;
}

export function hasPendingTaskCardInThread(
  db: Db,
  threadId: string,
  sessionIds: readonly string[],
): boolean {
  const uniqueIds = [...new Set(sessionIds.filter(Boolean))];
  if (uniqueIds.length === 0) return false;
  const sessionIdSet = new Set(uniqueIds);
  const patterns = uniqueIds.flatMap((id) => oarSessionMarkers(id).map((marker) => `%${marker}%`));
  const rows = db
    .select({ id: chiefMessage.id, content: chiefMessage.content })
    .from(chiefMessage)
    .where(
      and(
        eq(chiefMessage.threadId, threadId),
        eq(chiefMessage.role, 'assistant'),
        or(...patterns.map((pattern) => like(chiefMessage.content, pattern))),
      ),
    )
    .all();
  return rows.some((row) => {
    const content = askQuestionContentOf(row.content);
    if (content === null || content.status !== 'pending') return false;
    const cardSessionId = oarCardSessionIdOf(content);
    return (
      cardSessionId !== null &&
      sessionIdSet.has(cardSessionId) &&
      !questionAnswerSent(db, cardSessionId, row.id)
    );
  });
}

export function pendingTaskCardIdsBySession(
  db: Db,
  sessionIds: readonly string[],
): Map<string, string[]> {
  const wanted = new Set(sessionIds);
  const grouped = new Map<string, string[]>();
  if (wanted.size === 0) return grouped;
  const rows = db
    .select({ id: chiefMessage.id, content: chiefMessage.content })
    .from(chiefMessage)
    .where(and(eq(chiefMessage.role, 'assistant'), pendingChiefQuestionSql()))
    .all();
  for (const row of rows) {
    const content = askQuestionContentOf(row.content);
    if (content === null || content.status !== 'pending') continue;
    const sessionId = oarCardSessionIdOf(content);
    if (sessionId === null || !wanted.has(sessionId)) continue;
    if (questionAnswerSent(db, sessionId, row.id)) continue;
    const list = grouped.get(sessionId);
    if (list === undefined) grouped.set(sessionId, [row.id]);
    else list.push(row.id);
  }
  for (const list of grouped.values()) list.sort();
  return grouped;
}

export function hasPendingParkedOarQuestion(db: Db, sessionId: string): boolean {
  const marker = `${OAR_QUESTION_SESSION_PREFIX}${sessionId}`;
  const rows = db
    .select({ content: chiefMessage.content })
    .from(chiefMessage)
    .where(and(eq(chiefMessage.role, 'assistant'), like(chiefMessage.content, `%${marker}%`)))
    .all();
  return rows.some((row) => {
    const content = askQuestionContentOf(row.content);
    return (
      content !== null &&
      content.status === 'pending' &&
      content.parkedAt !== undefined &&
      oarCardSessionIdOf(content) === sessionId &&
      isOarQuestionCardForSession(content, sessionId) &&
      !questionAnswerSent(db, sessionId, content.requestId)
    );
  });
}

export function openWorkerCard(
  db: Db,
  input: { threadId: string; sessionId: string; markerPrefix: string },
): { id: string; content: AskUserQuestionContent } | null {
  const sessionMarker = `${input.markerPrefix}${input.sessionId}`;
  const rows = db
    .select()
    .from(chiefMessage)
    .where(
      and(
        eq(chiefMessage.threadId, input.threadId),
        eq(chiefMessage.role, 'assistant'),
        like(chiefMessage.content, `%${sessionMarker}%`),
      ),
    )
    .orderBy(desc(chiefMessage.createdAt))
    .all();
  for (const row of rows) {
    const content = askQuestionContentOf(row.content);
    if (
      content !== null &&
      content.status === 'pending' &&
      (content.askedFor ?? []).includes(sessionMarker) &&
      oarCardSessionIdOf(content) === input.sessionId
    ) {
      return { id: row.id, content };
    }
  }
  return null;
}

export function reaskWorkerCard(
  deps: StoreDeps,
  input: { threadId: string; requestId: string; content: AskUserQuestionContent; askedAt: number },
): void {
  deps.db
    .update(chiefMessage)
    .set({ content: JSON.stringify(input.content), createdAt: input.askedAt })
    .where(and(eq(chiefMessage.id, input.requestId), eq(chiefMessage.threadId, input.threadId)))
    .run();
  deps.db
    .update(chiefThread)
    .set({ updatedAt: nowMs() })
    .where(eq(chiefThread.id, input.threadId))
    .run();
  chiefQuestionWakeups.notify(input.requestId);
  publishQuestion(deps, input.threadId, input.requestId);
}

export function parkPendingOarQuestionsForSession(deps: StoreDeps, sessionId: string): number {
  const marker = `${OAR_QUESTION_SESSION_PREFIX}${sessionId}`;
  const rows = deps.db
    .select()
    .from(chiefMessage)
    .where(and(eq(chiefMessage.role, 'assistant'), like(chiefMessage.content, `%${marker}%`)))
    .all();
  let parked = 0;
  for (const row of rows) {
    const content = askQuestionContentOf(row.content);
    if (
      content === null ||
      content.status !== 'pending' ||
      content.parkedAt !== undefined ||
      oarCardSessionIdOf(content) !== sessionId ||
      !isOarQuestionCardForSession(content, sessionId)
    ) {
      continue;
    }
    const at = nowMs();
    writeQuestion(deps.db, row.threadId, row.id, { ...content, parkedAt: at }, at);
    publishQuestion(deps, row.threadId, row.id);
    chiefQuestionWakeups.notify(row.id);
    parked += 1;
  }
  return parked;
}

export function closeTaskCardsForSession(
  deps: StoreDeps,
  sessionId: string,
  reason: string,
  {
    includeParked = true,
    parkedOnly = false,
    questionOnly = false,
    cancelKind,
    supersededByMessage,
  }: {
    includeParked?: boolean;
    parkedOnly?: boolean;
    questionOnly?: boolean;
    cancelKind?: AskUserCancelKind;
    supersededByMessage?: string;
  } = {},
): number {
  const resolvedCancelKind = cancelKind ?? resolveAskUserCancelKind({ cancelReason: reason });
  const patterns = oarSessionMarkers(sessionId).map((marker) => `%${marker}%`);
  const rows = deps.db
    .select()
    .from(chiefMessage)
    .where(
      and(
        eq(chiefMessage.role, 'assistant'),
        or(...patterns.map((pattern) => like(chiefMessage.content, pattern))),
      ),
    )
    .all();
  let closed = 0;
  for (const row of rows) {
    const content = askQuestionContentOf(row.content);
    if (content === null || content.status !== 'pending') continue;
    if (oarCardSessionIdOf(content) !== sessionId) continue;
    if (questionAnswerSent(deps.db, sessionId, row.id)) continue;
    const isQuestionCard = isOarQuestionCardForSession(content, sessionId);
    if (questionOnly && !isQuestionCard) continue;
    const isParkedQuestion = content.parkedAt !== undefined && isQuestionCard;
    if (parkedOnly && !isParkedQuestion) continue;
    if (!includeParked && isParkedQuestion) continue;
    const trimmedMessage = supersededByMessage?.trim();
    writeQuestion(
      deps.db,
      row.threadId,
      row.id,
      {
        ...content,
        status: 'cancelled',
        cancelKind: resolvedCancelKind,
        cancelReason: reason,
        ...(trimmedMessage !== undefined && trimmedMessage !== ''
          ? { supersededByMessage: trimmedMessage.slice(0, 600) }
          : {}),
      },
      nowMs(),
    );
    publishQuestion(deps, row.threadId, row.id);
    closed += 1;
  }
  return closed;
}

export function closeQuestionsOwnerWrotePast(db: Db): number {
  const rows = db.select().from(chiefMessage).all();
  const ownerWrites = rows.filter((row) => row.role === 'user' && row.origin === 'user');
  let closed = 0;
  for (const row of rows) {
    const content = closableCard(row);
    if (content === null || content.deferredAt !== undefined) continue;
    const wrotePast = ownerWrites.some(
      (write) =>
        write.threadId === row.threadId &&
        write.createdAt > row.createdAt &&
        (write.projectId === null || write.projectId === row.projectId),
    );
    if (!wrotePast) continue;
    closeByMessage({ db }, row.threadId, row.id, content);
    closed += 1;
  }
  return closed;
}

export function closeMergeCardsForSession(
  deps: StoreDeps,
  sessionId: string,
  reason: string,
  cancelKind: AskUserCancelKind = 'task_ended',
): number {
  const rows = deps.db
    .select()
    .from(chiefMessage)
    .where(and(eq(chiefMessage.role, 'assistant'), like(chiefMessage.content, `%${sessionId}%`)))
    .all();
  let closed = 0;
  for (const row of rows) {
    const content = askQuestionContentOf(row.content);
    if (content?.status !== 'pending' || content.merge?.sessionId !== sessionId) continue;
    writeQuestion(
      deps.db,
      row.threadId,
      row.id,
      { ...content, status: 'cancelled', cancelKind, cancelReason: reason },
      nowMs(),
    );
    publishQuestion(deps, row.threadId, row.id);
    closed += 1;
  }
  return closed;
}

export function cancelPendingQuestions(
  deps: StoreDeps,
  threadId: string,
  reason: string,
  {
    includeParked = false,
    cancelKind,
  }: { includeParked?: boolean; cancelKind?: AskUserCancelKind } = {},
): void {
  const resolvedCancelKind = cancelKind ?? resolveAskUserCancelKind({ cancelReason: reason });
  const rows = deps.db.select().from(chiefMessage).where(eq(chiefMessage.threadId, threadId)).all();
  for (const row of rows) {
    if (row.id.startsWith('user-') || row.id.startsWith(TURN_ERROR_ID_PREFIX)) continue;
    const content = askQuestionContentOf(row.content);
    if (content === null || content.status !== 'pending') continue;
    if (row.id.startsWith(APPROVAL_CARD_ID_PREFIX) || proposalIdOfCard(content) !== null) continue;
    if (isOarWorkerCard(content)) continue;
    if (isForwardedCard(content)) continue;
    if (isMergeCard(content)) {
      if (content.parkedAt === undefined) {
        writeQuestion(deps.db, threadId, row.id, { ...content, parkedAt: nowMs() }, row.createdAt);
        publishQuestion(deps, threadId, row.id);
      }
      continue;
    }
    if (!includeParked && content.parkedAt !== undefined) continue;
    const next: AskUserQuestionContent = {
      ...content,
      status: 'cancelled',
      cancelKind: resolvedCancelKind,
      cancelReason: reason,
    };
    writeQuestion(deps.db, threadId, row.id, next, nowMs());
    publishQuestion(deps, threadId, row.id);
  }
}
