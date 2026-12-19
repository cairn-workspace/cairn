import { createHash } from 'node:crypto';
import { dirname } from 'node:path';
import {
  ACTION_PROPOSAL_TTL_MS,
  type ActionEntry,
  type ApprovalDecision,
  ASK_USER_QUESTION_KIND,
  type AskUserQuestion,
  type AskUserQuestionContent,
  agentProposalApprovedWithArguments,
  agentProposalExecuted,
  agentProposalRejected,
  connectorActionForId,
  isConnectorActionId,
  isExternalActionClass,
  type Locale,
  SLICE1_ACTIONS,
  stripAllRecommendations,
  type UiKey,
  type UserRecord,
  uiText,
} from '@cairn/shared';
import { and, asc, desc, eq, gt, gte, inArray, lt, lte, ne } from 'drizzle-orm';
import type { Db } from '../../db/client.js';
import {
  actionJournal,
  actionProposal,
  actionSubscriber,
  actionWakeOutbox,
  chiefMessage,
  project,
  session,
  todo,
} from '../../db/schema.js';
import { HttpError, notFound } from '../../lib/errors.js';
import { newRecordId, nowMs } from '../../lib/ids.js';
import { safeParseJson, safeParseJsonObject } from '../../lib/safe-json.js';
import {
  ACTION_PROPOSAL_CARD_MARKER,
  APPROVAL_CARD_ID_PREFIX,
  askQuestionContentOf,
  proposalIdOfCard,
  publishQuestion,
} from '../coordinator/coordinator-question-store.js';
import { isPersonDecider } from '../coordinator/person-decider.js';
import { type ChiefDeps, enqueueChiefStep } from '../coordinator/service.js';
import {
  BROWSER_SECRET_AUTHORIZE_ACTION,
  browserSecretWakePrompt,
  parseBrowserSecretBinding,
  validateBrowserSecretApproval,
} from '../machines/browser-vault.js';
import {
  OAR_METERED_DISPATCH_ACTION,
  type OarWorkerDispatchDeps,
  parseMeteredDispatchPlan,
  redispatchMeteredWorker,
} from '../oar/oar-worker-dispatch.js';
import { dispatchHostedCleanup } from '../projects/hosted-cleanup.js';
import { cleanupProjectMemoryDir, deleteProject, type ProjectTx } from '../projects/projects.js';
import { releaseOarQuotaWaitForHandoff } from '../providers/quota-wait.js';
import type { ConversationStreamHub, TeamStreamHub } from '../system/events.js';
import { localeOfTeam } from '../system/user-locale.js';
import { deleteTodo } from '../tasks/todos.js';

export type Decision = ApprovalDecision;

export type ProposalStatus =
  | 'pending'
  | 'refused'
  | 'executed'
  | 'failed'
  | 'expired'
  | 'superseded';
type ProposalRow = typeof actionProposal.$inferSelect;

export interface ProposeInput {
  teamId: string;
  actionId: string;
  targetId: string;
  input: unknown;
  threadId: string;
  scopeProjectId: string | null;
  card?: readonly AskUserQuestion[];
  untrusted?: boolean;
  subscribe?: boolean;
  locale?: Locale;
  now?: number;
}

export interface AnswerInput {
  proposalId: string;
  teamId: string;
  decision: Decision;
  decidedBy: string;
  viaCard?: boolean;
  interactive?: 'page' | 'im';
  now?: number;
}

export interface AnswerDeps {
  db: Db;
  reposDir: string;
  dataDir?: string;
  hub: TeamStreamHub;
  user: UserRecord;
  registry?: readonly ActionEntry[];
  /** Needed to re-dispatch a worker the owner allowed onto a metered key. */
  oarWorkers?: (() => OarWorkerDispatchDeps) | undefined;
}

function entryOf(deps: AnswerDeps, actionId: string): ActionEntry | undefined {
  return (
    (deps.registry ?? SLICE1_ACTIONS).find((entry) => entry.id === actionId) ??
    connectorActionForId(actionId)
  );
}

function sendsOutside(deps: AnswerDeps, actionId: string): boolean {
  const entry = entryOf(deps, actionId);
  return (
    (entry !== undefined && isExternalActionClass(entry.class)) || isConnectorActionId(actionId)
  );
}

function approvedOnlyInteractively(deps: AnswerDeps, actionId: string): boolean {
  return sendsOutside(deps, actionId) || actionId === BROWSER_SECRET_AUTHORIZE_ACTION;
}

export function requiresPersonInAppAction(
  actionId: string,
  registry: readonly ActionEntry[] = SLICE1_ACTIONS,
): boolean {
  const entry = registry.find((item) => item.id === actionId) ?? connectorActionForId(actionId);
  return (
    (entry !== undefined && isExternalActionClass(entry.class)) ||
    isConnectorActionId(actionId) ||
    actionId === BROWSER_SECRET_AUTHORIZE_ACTION
  );
}

export const proposalCardId = (proposalId: string) => `${APPROVAL_CARD_ID_PREFIX}${proposalId}`;

const cardDigest = (questions: readonly AskUserQuestion[]) => hashInput(questions);

function storedCardDigest(row: ProposalRow): string | null {
  const stored = safeParseJsonObject(row.inputJson);
  return stored !== null && typeof stored.cardDigest === 'string' ? stored.cardDigest : null;
}

function requireIntactCard(tx: ProjectTx, row: ProposalRow, digest: string) {
  const card = cardRow(tx, row.id);
  const content = card === undefined ? null : askQuestionContentOf(card.content);
  if (
    content === null ||
    content.status !== 'pending' ||
    proposalIdOfCard(content) !== row.id ||
    cardDigest(content.questions) !== digest
  ) {
    throw new HttpError(409, `approval card for proposal ${row.id} does not match it`);
  }
}

const ENDING_KEYS: Record<Exclude<ProposalStatus, 'pending'>, UiKey> = {
  refused: 'card.ending.refused',
  executed: 'card.ending.executed',
  failed: 'card.ending.failed',
  expired: 'card.ending.expired',
  superseded: 'card.ending.superseded',
};

function endingText(locale: Locale, status: ProposalStatus): string {
  return status === 'pending' ? '' : uiText(locale, ENDING_KEYS[status]);
}

export const CARD_ENDINGS: Record<ProposalStatus, string> = {
  pending: '',
  refused: uiText('zh', 'card.ending.refused'),
  executed: uiText('zh', 'card.ending.executed'),
  failed: uiText('zh', 'card.ending.failed'),
  expired: uiText('zh', 'card.ending.expired'),
  superseded: uiText('zh', 'card.ending.superseded'),
};

const hashInput = (input: unknown) =>
  createHash('sha256').update(JSON.stringify(input)).digest('hex');
const wakeId = (proposalId: string, threadId: string) => `wake:${proposalId}:${threadId}`;

function pendingFor(tx: ProjectTx, teamId: string, actionId: string, targetId: string) {
  return tx
    .select()
    .from(actionProposal)
    .where(
      and(
        eq(actionProposal.teamId, teamId),
        eq(actionProposal.actionId, actionId),
        eq(actionProposal.targetId, targetId),
        eq(actionProposal.status, 'pending'),
      ),
    )
    .get();
}

function addSubscriber(
  tx: ProjectTx,
  proposalId: string,
  threadId: string,
  scopeProjectId: string | null,
) {
  const existing = tx
    .select({ id: actionSubscriber.id })
    .from(actionSubscriber)
    .where(
      and(eq(actionSubscriber.proposalId, proposalId), eq(actionSubscriber.threadId, threadId)),
    )
    .get();
  if (existing) {
    tx.update(actionSubscriber)
      .set({ scopeProjectId })
      .where(eq(actionSubscriber.id, existing.id))
      .run();
    return;
  }
  tx.insert(actionSubscriber)
    .values({
      id: newRecordId(),
      proposalId,
      threadId,
      wakeStepId: wakeId(proposalId, threadId),
      scopeProjectId,
    })
    .run();
}

function writeWakes(tx: ProjectTx, proposalId: string, outcome: ProposalStatus) {
  for (const subscriber of tx
    .select()
    .from(actionSubscriber)
    .where(eq(actionSubscriber.proposalId, proposalId))
    .all()) {
    const existing = tx
      .select({ id: actionWakeOutbox.id })
      .from(actionWakeOutbox)
      .where(
        and(
          eq(actionWakeOutbox.proposalId, proposalId),
          eq(actionWakeOutbox.threadId, subscriber.threadId),
        ),
      )
      .get();
    if (existing) continue;
    tx.insert(actionWakeOutbox)
      .values({
        id: newRecordId(),
        proposalId,
        threadId: subscriber.threadId,
        outcome,
        state: 'pending',
      })
      .run();
  }
}

function cardRow(tx: ProjectTx, proposalId: string) {
  return tx
    .select()
    .from(chiefMessage)
    .where(eq(chiefMessage.id, proposalCardId(proposalId)))
    .get();
}

function choiceOf(actionId: string, decision: Decision, locale: Locale): string {
  if (isConnectorActionId(actionId))
    return uiText(
      locale,
      decision === 'allow-once' ? 'card.choice.send' : 'card.choice.declineSend',
    );
  if (decision === 'allow-once') return uiText(locale, 'card.choice.approve');
  if (decision === 'always') return uiText(locale, 'card.choice.always');
  return uiText(locale, 'card.choice.refuse');
}

function settledCardCreatedAt(
  tx: ProjectTx,
  row: typeof chiefMessage.$inferSelect,
  decision: Decision | null,
  now: number,
): number {
  if (decision !== null) {
    const latest = tx
      .select({ createdAt: chiefMessage.createdAt })
      .from(chiefMessage)
      .where(and(eq(chiefMessage.threadId, row.threadId), ne(chiefMessage.id, row.id)))
      .orderBy(desc(chiefMessage.createdAt))
      .limit(1)
      .get();
    return Math.max(now, row.createdAt, latest === undefined ? 0 : latest.createdAt + 1);
  }
  const nextUser = tx
    .select({ createdAt: chiefMessage.createdAt })
    .from(chiefMessage)
    .where(
      and(
        eq(chiefMessage.threadId, row.threadId),
        eq(chiefMessage.role, 'user'),
        gt(chiefMessage.createdAt, row.createdAt),
      ),
    )
    .orderBy(asc(chiefMessage.createdAt))
    .limit(1)
    .get();
  const turnEnd = tx
    .select({ createdAt: chiefMessage.createdAt })
    .from(chiefMessage)
    .where(
      and(
        eq(chiefMessage.threadId, row.threadId),
        ne(chiefMessage.id, row.id),
        eq(chiefMessage.role, 'assistant'),
        gte(chiefMessage.createdAt, row.createdAt),
        nextUser === undefined ? undefined : lt(chiefMessage.createdAt, nextUser.createdAt),
      ),
    )
    .orderBy(desc(chiefMessage.createdAt))
    .limit(1)
    .get();
  if (turnEnd === undefined) return row.createdAt;
  return turnEnd.createdAt + 1;
}

function settleCard(
  tx: ProjectTx,
  proposalId: string,
  actionId: string,
  status: ProposalStatus,
  decision: Decision | null,
  now: number,
  locale: Locale,
): { threadId: string; requestId: string } | null {
  const row = cardRow(tx, proposalId);
  const content = row === undefined ? null : askQuestionContentOf(row.content);
  if (row === undefined || content === null || content.status !== 'pending') return null;
  const ending = endingText(locale, status);
  const next: AskUserQuestionContent =
    decision === null
      ? { ...content, status: 'cancelled', cancelReason: ending }
      : {
          ...content,
          status: 'answered',
          answers: content.questions.map((question) => ({
            header: question.header,
            choices: [choiceOf(actionId, decision, locale)],
          })),
          answeredAt: now,
          answeredBy: 'person',
          cancelReason: ending,
        };
  const createdAt = settledCardCreatedAt(tx, row, decision, now);
  tx.update(chiefMessage)
    .set({ content: JSON.stringify(next), createdAt })
    .where(eq(chiefMessage.id, row.id))
    .run();
  return { threadId: row.threadId, requestId: row.id };
}

function insertCard(
  tx: ProjectTx,
  proposalId: string,
  threadId: string,
  scopeProjectId: string | null,
  questions: readonly AskUserQuestion[],
  now: number,
) {
  const content: AskUserQuestionContent = {
    kind: ASK_USER_QUESTION_KIND,
    requestId: proposalCardId(proposalId),
    status: 'pending',
    questions: stripAllRecommendations(questions),
    answers: null,
    parkedAt: now,
    askedFor: [`${ACTION_PROPOSAL_CARD_MARKER}${proposalId}`],
  };
  tx.insert(chiefMessage)
    .values({
      id: content.requestId,
      threadId,
      role: 'assistant',
      content: JSON.stringify(content),
      projectId: scopeProjectId,
      createdAt: now,
    })
    .run();
}

function journal(tx: ProjectTx, row: ProposalRow, kind: 'run' | 'error', now: number) {
  tx.insert(actionJournal)
    .values({
      id: newRecordId(),
      teamId: row.teamId,
      actionId: row.actionId,
      targetId: row.targetId,
      actor: 'user',
      surface: 'web',
      kind,
      inputHash: row.inputHash,
      createdAt: now,
    })
    .run();
}

function closeProposal(
  tx: ProjectTx,
  row: ProposalRow,
  status: ProposalStatus,
  decision: Decision | null,
  decidedBy: string | null,
  now: number,
  locale: Locale,
) {
  tx.update(actionProposal)
    .set({ status, decision, decidedBy, decidedAt: now })
    .where(eq(actionProposal.id, row.id))
    .run();
  const card = settleCard(tx, row.id, row.actionId, status, decision, now, locale);
  writeWakes(tx, row.id, status);
  return card;
}

export function settlePendingProposal(
  tx: ProjectTx,
  teamId: string,
  actionId: string,
  targetId: string,
  locale: Locale,
) {
  const pending = pendingFor(tx, teamId, actionId, targetId);
  if (pending) closeProposal(tx, pending, 'executed', 'allow-once', null, nowMs(), locale);
}

export function proposeAction(
  db: Db,
  input: ProposeInput,
): { proposalId: string; created: boolean } {
  const now = input.now ?? nowMs();
  const locale = input.locale ?? localeOfTeam(db);
  const card = input.card === undefined ? undefined : stripAllRecommendations(input.card);
  const carded =
    card === undefined
      ? input.input
      : { ...(input.input as Record<string, unknown>), cardDigest: cardDigest(card) };
  const stored =
    input.untrusted === true
      ? { ...(carded as Record<string, unknown>), untrustedTurn: true }
      : carded;
  const inputHash = hashInput(stored);
  return db.transaction(
    (tx) => {
      const pending = pendingFor(tx, input.teamId, input.actionId, input.targetId);
      const cardLost =
        pending !== undefined && card !== undefined && cardRow(tx, pending.id) === undefined;
      if (pending && pending.inputHash === inputHash && !cardLost) {
        if (input.subscribe !== false)
          addSubscriber(tx, pending.id, input.threadId, input.scopeProjectId);
        return { proposalId: pending.id, created: false };
      }
      if (pending) closeProposal(tx, pending, 'superseded', null, null, now, locale);
      const proposalId = newRecordId();
      tx.insert(actionProposal)
        .values({
          id: proposalId,
          teamId: input.teamId,
          actionId: input.actionId,
          targetId: input.targetId,
          inputJson: JSON.stringify(stored),
          inputHash,
          status: 'pending',
          decision: null,
          expiresAt: now + ACTION_PROPOSAL_TTL_MS,
          createdAt: now,
          decidedBy: null,
          decidedAt: null,
        })
        .run();
      if (input.subscribe !== false)
        addSubscriber(tx, proposalId, input.threadId, input.scopeProjectId);
      if (card !== undefined) {
        insertCard(tx, proposalId, input.threadId, input.scopeProjectId, card, now);
      }
      return { proposalId, created: true };
    },
    { behavior: 'immediate' },
  );
}

function parseProposalInputOrThrow(row: ProposalRow): unknown {
  const parsed = safeParseJson(row.inputJson);
  if (!parsed.ok) {
    throw new HttpError(409, `proposal ${row.id} has corrupted input payload`);
  }
  return parsed.value;
}

function runTodoDelete(deps: AnswerDeps, tx: ProjectTx, row: ProposalRow, now: number) {
  const raw = safeParseJsonObject(row.inputJson);
  if (
    raw === null ||
    !Array.isArray(raw.todoIds) ||
    !raw.todoIds.every((id) => typeof id === 'string') ||
    typeof raw.versions !== 'object' ||
    raw.versions === null ||
    Array.isArray(raw.versions)
  ) {
    throw new HttpError(409, `proposal ${row.id} has corrupted input payload`);
  }
  const bound = raw as {
    todoIds: string[];
    versions: Record<string, number>;
  };
  const present = tx
    .select({
      id: todo.id,
      v: todo.v,
      latestBuildId: todo.latestBuildId,
      archivedAt: project.archivedAt,
    })
    .from(todo)
    .innerJoin(project, eq(project.id, todo.projectId))
    .where(and(inArray(todo.id, bound.todoIds), eq(todo.teamId, row.teamId)))
    .all();
  for (const current of present) {
    if (bound.versions[current.id] !== current.v) {
      throw new HttpError(409, `todo ${current.id} changed after the approval was asked`);
    }
    if (current.archivedAt !== null) {
      throw new HttpError(409, `todo ${current.id} is in an archived project`);
    }
  }
  const sessionIds = present
    .map((current) => current.latestBuildId)
    .filter((id): id is string => id !== null);
  if (sessionIds.length > 0) {
    const running = tx
      .select({ id: session.id })
      .from(session)
      .where(
        and(
          inArray(session.id, sessionIds),
          inArray(session.status, ['opening', 'active', 'stopping', 'warm_idle', 'disposed']),
        ),
      )
      .all();
    if (running.length > 0) {
      throw new HttpError(409, 'todo has an active OAR worker session');
    }
  }
  for (const current of present) deleteTodo(deps, current.id);
  journal(tx, row, 'run', now);
}

function runHandler(deps: AnswerDeps, tx: ProjectTx, row: ProposalRow, now: number) {
  if (row.actionId === OAR_METERED_DISPATCH_ACTION) {
    const plan = parseMeteredDispatchPlan(parseProposalInputOrThrow(row));
    const current = tx
      .select({ status: session.status })
      .from(session)
      .where(eq(session.id, plan.sessionId))
      .get();
    if (current === undefined || current.status !== 'rate_limited') {
      throw new HttpError(409, `OAR session ${plan.sessionId} is not rate limited`);
    }
    return;
  }
  if (row.actionId === BROWSER_SECRET_AUTHORIZE_ACTION) {
    validateBrowserSecretApproval(tx, row.teamId, parseProposalInputOrThrow(row));
    return;
  }
  if (sendsOutside(deps, row.actionId)) return;
  if (row.actionId === 'todo.delete') {
    runTodoDelete(deps, tx, row, now);
    return;
  }
  if (row.actionId !== 'project.delete') throw new HttpError(400, `no handler for ${row.actionId}`);
  const removed = deleteProject(
    deps,
    row.targetId,
    (inner) => {
      journal(inner, row, 'run', now);
    },
    tx,
  );
  if (!removed) throw notFound(`project ${row.targetId}`);
}

export function answerProposal(deps: AnswerDeps, input: AnswerInput): { status: ProposalStatus } {
  const now = input.now ?? nowMs();
  const locale: Locale = deps.user.locale ?? 'zh';
  const pending = proposalById(deps.db, input.proposalId);
  if (pending?.actionId === OAR_METERED_DISPATCH_ACTION && deps.oarWorkers === undefined) {
    throw new HttpError(503, 'OAR worker dispatch is unavailable.');
  }
  const outcome: {
    status: ProposalStatus;
    expired: boolean;
    actionId: string | null;
    deletedProjectId?: string;
    switchedSessionId?: string;
  } = {
    status: 'pending',
    expired: false,
    actionId: null,
  };
  deps.db.transaction(
    (tx) => {
      const row = tx
        .select()
        .from(actionProposal)
        .where(
          and(eq(actionProposal.id, input.proposalId), eq(actionProposal.teamId, input.teamId)),
        )
        .get();
      if (row?.status !== 'pending') {
        throw new HttpError(409, `proposal ${input.proposalId} is not pending`);
      }
      if (
        row.actionId === BROWSER_SECRET_AUTHORIZE_ACTION &&
        !isPersonDecider(tx, input.decidedBy, input.teamId)
      ) {
        throw new HttpError(
          403,
          'only a signed-in person in the app can approve filling a secret into a browser page',
        );
      }
      const digest = storedCardDigest(row);
      if (digest !== null && input.viaCard !== true) {
        throw new HttpError(409, `proposal ${input.proposalId} is answered on its card`);
      }
      if (digest !== null) requireIntactCard(tx, row, digest);
      outcome.actionId = row.actionId;
      if (row.actionId === 'project.delete' && row.targetId !== null) {
        outcome.deletedProjectId = row.targetId;
      }
      if (row.expiresAt <= now) {
        closeProposal(tx, row, 'expired', null, null, now, locale);
        outcome.expired = true;
        return;
      }
      if (
        input.decision !== 'refuse' &&
        input.interactive === undefined &&
        approvedOnlyInteractively(deps, row.actionId)
      ) {
        throw new HttpError(
          403,
          `proposal ${input.proposalId} must be approved by a person on its card`,
        );
      }
      const standing =
        input.decision === 'always' &&
        (row.actionId === BROWSER_SECRET_AUTHORIZE_ACTION ||
          entryOf(deps, row.actionId)?.standingGrant === true);
      if (input.decision === 'always' && !standing)
        throw new HttpError(409, 'standing grant not offered');
      if (input.decision === 'refuse') {
        closeProposal(tx, row, 'refused', 'refuse', input.decidedBy, now, locale);
        outcome.status = 'refused';
        return;
      }
      let handlerFailed = false;
      try {
        tx.transaction((savepoint) => {
          runHandler(deps, savepoint, row, now);
        });
      } catch {
        handlerFailed = true;
      }
      const granted = standing ? input.decision : 'allow-once';
      if (handlerFailed) {
        journal(tx, row, 'error', now);
        closeProposal(tx, row, 'failed', granted, input.decidedBy, now, locale);
        outcome.status = 'failed';
        return;
      }
      if (row.actionId === OAR_METERED_DISPATCH_ACTION && deps.oarWorkers !== undefined) {
        // A send that fails throws out of the transaction: the approval rolls back, the
        // card stays pending, and the owner can retry once the runner is back.
        const plan = parseMeteredDispatchPlan(parseProposalInputOrThrow(row));
        redispatchMeteredWorker(deps.oarWorkers(), plan);
        releaseOarQuotaWaitForHandoff(
          { db: deps.db, hub: deps.hub, user: deps.user },
          plan.sessionId,
        );
        outcome.switchedSessionId = plan.sessionId;
      }
      closeProposal(tx, row, 'executed', granted, input.decidedBy, now, locale);
      outcome.status = 'executed';
    },
    { behavior: 'immediate' },
  );
  if (outcome.expired) throw new HttpError(409, `proposal ${input.proposalId} expired`);
  if (outcome.status === 'executed' && outcome.actionId === 'project.delete') {
    if (outcome.deletedProjectId !== undefined) {
      cleanupProjectMemoryDir(
        deps.dataDir ?? dirname(deps.reposDir),
        input.teamId,
        outcome.deletedProjectId,
      );
    }
    dispatchHostedCleanup(deps.db, deps.reposDir);
  }
  if (outcome.switchedSessionId !== undefined) {
    deps.hub.publish(input.teamId, () => ({ type: 'session.updated' }));
  }
  return { status: outcome.status };
}

export function sweepExpiredActionProposals(
  db: Db,
  now = nowMs(),
  convHub?: ConversationStreamHub,
): number {
  const settled: { threadId: string; requestId: string }[] = [];
  const locale = localeOfTeam(db);
  const count = db.transaction((tx) => {
    const due = tx
      .select()
      .from(actionProposal)
      .where(and(eq(actionProposal.status, 'pending'), lte(actionProposal.expiresAt, now)))
      .all();
    for (const row of due) {
      const card = closeProposal(tx, row, 'expired', null, null, now, locale);
      if (card !== null) settled.push(card);
    }
    return due.length;
  });
  for (const card of settled) {
    publishQuestion({ db, convHub }, card.threadId, card.requestId);
  }
  return count;
}

function markWake(db: Db, id: string, state: 'delivered' | 'undeliverable') {
  db.update(actionWakeOutbox).set({ state }).where(eq(actionWakeOutbox.id, id)).run();
}

function approvedArguments(row: ProposalRow | undefined): unknown {
  if (row === undefined) return null;
  const parsed = safeParseJson(row.inputJson);
  if (!parsed.ok) return null;
  const stored = parsed.value;
  if (stored === null || typeof stored !== 'object' || Array.isArray(stored)) return stored;
  const {
    cardDigest: _card,
    untrustedTurn: _untrusted,
    ...arguments_
  } = stored as Record<string, unknown>;
  return arguments_;
}

export function dispatchActionWakes(deps: ChiefDeps & { registry?: readonly ActionEntry[] }): {
  delivered: number;
  undeliverable: number;
} {
  let delivered = 0;
  let undeliverable = 0;
  for (const row of deps.db
    .select()
    .from(actionWakeOutbox)
    .where(eq(actionWakeOutbox.state, 'pending'))
    .all()) {
    const subscriber = deps.db
      .select()
      .from(actionSubscriber)
      .where(
        and(
          eq(actionSubscriber.proposalId, row.proposalId),
          eq(actionSubscriber.threadId, row.threadId),
        ),
      )
      .get();
    if (!subscriber) {
      markWake(deps.db, row.id, 'undeliverable');
      undeliverable += 1;
      continue;
    }
    const approved = row.outcome === 'executed';
    const proposal = deps.db
      .select()
      .from(actionProposal)
      .where(eq(actionProposal.id, row.proposalId))
      .get();
    const actionId = proposal?.actionId;
    let prompt: string;
    if (actionId === BROWSER_SECRET_AUTHORIZE_ACTION && proposal !== undefined) {
      let binding = null;
      try {
        binding = parseBrowserSecretBinding(JSON.parse(proposal.inputJson));
      } catch {}
      prompt = browserSecretWakePrompt(row.outcome, binding, row.proposalId);
    } else {
      const entry =
        actionId === undefined
          ? undefined
          : ((deps.registry ?? SLICE1_ACTIONS).find((item) => item.id === actionId) ??
            connectorActionForId(actionId));
      prompt = approved
        ? entry !== undefined && isExternalActionClass(entry.class)
          ? agentProposalApprovedWithArguments(
              row.proposalId,
              JSON.stringify(approvedArguments(proposal)),
            )
          : agentProposalExecuted(row.proposalId)
        : agentProposalRejected(row.proposalId, row.outcome);
    }
    try {
      enqueueChiefStep(deps, subscriber.threadId, {
        id: subscriber.wakeStepId,
        prompt,
        scopeProjectId: subscriber.scopeProjectId,
        ownerMessageIds: [],
        turnOrigin: 'woken',
        trigger: 'wake',
        provenance: `action-proposal:${row.proposalId}`,
      });
      markWake(deps.db, row.id, 'delivered');
      delivered += 1;
    } catch (error) {
      if (error instanceof Error && /UNIQUE|PRIMARY KEY/.test(error.message)) {
        markWake(deps.db, row.id, 'delivered');
        delivered += 1;
      } else if (error instanceof HttpError && error.status === 404) {
        markWake(deps.db, row.id, 'undeliverable');
        undeliverable += 1;
      }
    }
  }
  return { delivered, undeliverable };
}

export function proposalById(db: Db, id: string) {
  return db.select().from(actionProposal).where(eq(actionProposal.id, id)).get();
}
