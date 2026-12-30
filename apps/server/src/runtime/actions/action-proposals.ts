import {
  ACTION_PROPOSAL_CARD_MARKER,
  type ActionEntry,
  agentProposalApprovedWithArguments,
  agentProposalExecuted,
  agentProposalRejected,
  connectorActionForId,
  isConnectorActionId,
  isExternalActionClass,
  type Locale,
  NON_ENDED_OAR_SESSION_STATUSES,
  SLICE1_ACTIONS,
  SSE_EVENT_TYPES,
  type UserRecord,
} from '@cairn/shared';
import { and, eq, inArray, lte } from 'drizzle-orm';
import type { Db } from '../../db/client.js';
import {
  actionProposal,
  actionSubscriber,
  actionWakeOutbox,
  project,
  session,
  todo,
} from '../../db/schema.js';
import { HttpError, notFound } from '../../lib/errors.js';
import { nowMs } from '../../lib/ids.js';
import { safeParseJson, safeParseJsonObject } from '../../lib/safe-json.js';
import {
  BROWSER_SECRET_AUTHORIZE_ACTION,
  browserSecretWakePrompt,
  parseBrowserSecretBinding,
  validateBrowserSecretApproval,
} from '../../machines/browser-vault.js';
import type { MachineWakeHub } from '../../machines/machine-wake-hub.js';
import {
  askQuestionContentOf,
  proposalIdOfCard,
  publishQuestion,
} from '../../services/coordinator/coordinator-question-store.js';
import { isPersonDecider } from '../../services/coordinator/person-decider.js';
import { type ChiefDeps, enqueueChiefStep } from '../../services/coordinator/service.js';
import {
  OAR_METERED_DISPATCH_ACTION,
  type OarWorkerDispatchDeps,
  parseMeteredDispatchPlan,
  redispatchMeteredWorker,
} from '../../services/oar/oar-worker-dispatch.js';
import { releaseOarQuotaWaitForHandoff } from '../../services/providers/quota-wait.js';
import { deleteTodo } from '../../services/tasks/todos.js';
import {
  deleteProjectInTx,
  finalizeProjectDelete,
  type LiveProjectTaskApp,
  type ProjectTx,
} from '../../state/projects/projects.js';
import type { ConversationStreamHub, TeamStreamHub } from '../../system/events.js';
import { localeOfTeam } from '../../system/user-locale.js';
import {
  cardDigest,
  cardRow,
  closeProposal,
  type Decision,
  journal,
  type ProposalRow,
  type ProposalStatus,
  type ProposeInput,
  proposalCardId,
} from './proposal-store.js';

export { type Decision, type ProposalStatus, type ProposeInput, proposalCardId };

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
  machineHub?: MachineWakeHub;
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
    .leftJoin(project, eq(project.id, todo.projectId))
    .where(and(inArray(todo.id, bound.todoIds), eq(todo.teamId, row.teamId)))
    .all();
  for (const current of present) {
    if (bound.versions[current.id] !== current.v) {
      throw new HttpError(409, `todo ${current.id} changed after the approval was asked`);
    }
    if (current.archivedAt != null) {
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
          inArray(session.status, NON_ENDED_OAR_SESSION_STATUSES),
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

function runHandler(
  deps: AnswerDeps,
  tx: ProjectTx,
  row: ProposalRow,
  now: number,
): { id: string; teamId: string; liveTaskApps: readonly LiveProjectTaskApp[] } | undefined {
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
  let liveTaskApps: readonly LiveProjectTaskApp[] = [];
  const removed = deleteProjectInTx(
    deps,
    tx,
    row.targetId,
    (inner) => {
      journal(inner, row, 'run', now);
    },
    (apps) => {
      liveTaskApps = apps;
    },
  );
  if (removed === null) throw notFound(`project ${row.targetId}`);
  return { id: removed.id, teamId: removed.teamId, liveTaskApps };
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
    deletedProject?: { id: string; teamId: string; liveTaskApps: readonly LiveProjectTaskApp[] };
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
          outcome.deletedProject = runHandler(deps, savepoint, row, now);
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
  if (outcome.status === 'executed' && outcome.deletedProject !== undefined) {
    const deletedProject = outcome.deletedProject;
    finalizeProjectDelete(deps, deletedProject, deletedProject.liveTaskApps);
    deps.hub.publish(deletedProject.teamId, () => ({
      type: SSE_EVENT_TYPES.projectUpdated,
      projectId: deletedProject.id,
    }));
  }
  if (outcome.switchedSessionId !== undefined) {
    deps.hub.publish(input.teamId, () => ({ type: SSE_EVENT_TYPES.sessionUpdated }));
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
      } catch (err) {
        console.warn('[action-proposals] failed to parse browser secret binding', {
          proposalId: row.proposalId,
          err: err instanceof Error ? err.message : String(err),
        });
      }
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
        provenance: `${ACTION_PROPOSAL_CARD_MARKER}${row.proposalId}`,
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
