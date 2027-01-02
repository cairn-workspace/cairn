import { join } from 'node:path';
import { formatAttachmentToken, isChiefSideThreadId, redactSecrets } from '@cairn/shared';
import type {
  PromptCacheAuditEntry,
  PromptCacheAuditSummary,
} from '@cairn/shared/prompt-cache-audit';
import { and, desc, eq, inArray, isNull, ne, notLike } from 'drizzle-orm';
import { ProviderCredentialStateMachine } from '../../accounts/providers/provider-state-machine.js';
import {
  attachment,
  chiefMessage,
  chiefThread,
  coordinatorInput,
  project,
  todo,
} from '../../db/schema.js';
import {
  CONNECTOR_TOOL_HYDRATE_BOUND_MS,
  hydrateMissingConnectorTools,
  mcpConnectorDepsOf,
} from '../../integrations/mcp-servers.js';
import { nowMs } from '../../lib/ids.js';
import {
  type MachineDeps,
  type StepRow,
  upsertChiefRow,
  withFencedTransaction,
} from '../../machines/machine-deps.js';
import { settleCoordinatorTurn } from '../../runtime/oar/agent-turn-kernel.js';
import { OarStreamStore } from '../../runtime/oar/oar-stream-store.js';
import { fallbackUnresolvedWakeTodosToConfirm } from '../../runtime/tasks/todos.js';
import { stepScopeProjectId } from '../../state/projects/picked-project.js';
import { relayAutomationResultToTarget } from '../../state/schedules/automation-conversation.js';
import { readDeployLease } from '../../system/deploy-lease.js';
import { isThreadAuthorizedAttachment } from './coordinator-attachment-tool.js';
import {
  consumeCoordinatorInput,
  promoteOrphanedPendingSteers,
  promoteUndeliveredSteers,
  releasePendingInitialInputs,
  steerQueuedCoordinatorTurns,
} from './coordinator-inputs.js';
import {
  askQuestionContentOf,
  hasPendingTaskCardInThread,
  pendingQuestionInThread,
} from './coordinator-question-store.js';
import { postProcessCoordinatorReply } from './coordinator-quick-replies.js';
import { coordinatorRouteVerdict } from './coordinator-route.js';
import { CHIEF_MSG_ID_PREFIX, chiefTurnTokenUsageByStep } from './coordinator-rows.js';
import { parseChiefTrigger } from './coordinator-store.js';
import { hasQueuedChiefInput, placeWaitedMessagesLast } from './coordinator-turns.js';
import { scrubProviderError } from './credentials.js';
import {
  buildPrewarmInput,
  coordinatorRuntimeBlock,
  createPrewarmUnavailableGuard,
} from './host-runtime-block.js';
import type { CoordinatorMcpToolEvent } from './oar-coordinator-mcp.js';
import {
  type CoordinatorRuntimeRegistry,
  createCoordinatorRuntimeRegistry,
} from './oar-coordinator-runtime.js';
import { DEFAULT_COORDINATOR_IDLE_CLOSE_MS } from './oar-coordinator-supervisor/idle-eviction.js';
import { OarCoordinatorSupervisor } from './oar-coordinator-supervisor.js';
import { restrictedTurnKind } from './report-turn.js';
import { planOwnerTurnDelivery, readTurnOutcome, recordAbsentTurnOutcome } from './turn-outcome.js';
import { buildSettleFallbackNotice, renderWakeState } from './wake-state.js';

const COORDINATOR_SHUTDOWN_GRACE_MS = 5_000;

const TICK_MS = 5_000;

export interface CoordinatorLogger {
  info(obj: object, message: string): void;
  warn(obj: object, message: string): void;
  error(obj: object, message: string): void;
}

export interface CoordinatorOptions {
  machine: MachineDeps;
  storageDir: string;
  logger: CoordinatorLogger;
  oarStreamStore?: OarStreamStore;
  oarRegistry?: CoordinatorRuntimeRegistry;
  supervisor?: OarCoordinatorSupervisor;
  stateMachine?: ProviderCredentialStateMachine;
  routerTools?: boolean;
  heartbeatMs?: number;
  tickMs?: number;
  idleCloseMs?: number;
  stopPollMs?: number;
  streamIdleTimeoutMs?: number;
  prewarmMainThreads?: boolean;
  onMcpToolCall?: (event: CoordinatorMcpToolEvent) => void;
  now?: () => number;
}

export interface Coordinator {
  readonly supervisor: OarCoordinatorSupervisor;
  isThreadActive(threadId: string): boolean;
  prewarmThread(threadId: string): void;
  modelChanging(threadId: string): () => void;
  wake(threadId: string): void;
  signalSteer(threadId: string): void;
  signalStop(threadId: string): void;
  cacheAuditSnapshot(threadId?: string): {
    summary: PromptCacheAuditSummary;
    recent: PromptCacheAuditEntry[];
  };
  tick(): void;
  idle(): Promise<void>;
  close(): Promise<void>;
}

import {
  isUnseenWakeTurn,
  resolveCoordinatorReplyFileSource,
  turnKindForStep,
} from './coordinator-reply-source.js';
import { createCoordinatorStepHelpers } from './coordinator-step-helpers.js';

export { resolveCoordinatorReplyFileSource };

export function startCoordinator(options: CoordinatorOptions): Coordinator {
  const { machine, logger } = options;
  const { db } = machine;
  let closing = false;

  const store =
    options.oarStreamStore ??
    new OarStreamStore({
      db,
      streamsDir: options.storageDir,
    });
  const registry =
    options.oarRegistry ??
    createCoordinatorRuntimeRegistry({
      ...(machine.homeDir !== undefined ? { homeDir: machine.homeDir } : {}),
      ...(machine.dataDir !== undefined ? { dataDir: machine.dataDir } : {}),
    });
  const stateMachine = options.stateMachine ?? new ProviderCredentialStateMachine(db);
  const supervisor =
    options.supervisor ??
    new OarCoordinatorSupervisor({
      db,
      store,
      streamsDir: options.storageDir,
      attachmentsDir: machine.attachmentsDir ?? join(options.storageDir, 'attachments'),
      reposDir: machine.reposDir,
      machineHub: machine.machineHub ?? {
        isConnected: () => false,
        sendToMachine: () => false,
      },
      ...(machine.convHub !== undefined ? { convHub: machine.convHub } : {}),
      hub: machine.hub,
      user: machine.user,
      githubAppIdentity: machine.githubAppIdentity,
      box: machine.box,
      homeDir: machine.homeDir,
      ...(machine.dataDir !== undefined ? { dataDir: machine.dataDir } : {}),
      ...(machine.skillsDir !== undefined ? { skillsDir: machine.skillsDir } : {}),
      ...(options.onMcpToolCall !== undefined ? { onMcpToolCall: options.onMcpToolCall } : {}),
      registry,
      stateMachine,
      idleCloseMs: options.idleCloseMs ?? DEFAULT_COORDINATOR_IDLE_CLOSE_MS,
      now: options.now ?? nowMs,
      isThreadBusy: (threadId) => draining.has(threadId) || runningSteps.has(threadId),
      logger: {
        info: ((obj: unknown, msg?: string) =>
          logger.info(
            typeof obj === 'object' && obj !== null ? obj : { msg: obj },
            msg ?? '',
          )) as never,
        warn: ((obj: unknown, msg?: string) =>
          logger.warn(
            typeof obj === 'object' && obj !== null ? obj : { msg: obj },
            msg ?? '',
          )) as never,
      },
    });

  const draining = new Map<string, Promise<void>>();
  const runningSteps = new Map<string, string>();
  const runningStepRestricted = new Map<string, boolean>();
  const dirty = new Set<string>();

  const stepHelpers = createCoordinatorStepHelpers({
    db,
    machine: options.machine,
    storageDir: options.storageDir,
    logger: options.logger,
    runningSteps,
    supervisor,
    now: options.now ?? nowMs,
    hasActiveDrain: (threadId) => draining.has(threadId),
    wake: (threadId) => wake(threadId),
  });
  const {
    threadTeam,
    threadProject,
    liveSteps,
    claimHead,
    resolveThreadLaunchConfig,
    settleStaleActiveRunIfIdle,
    liveThreads,
    sweepWorkspaces,
    recoverOrphanedThreadsOnStartup,
  } = stepHelpers;
  const runStep = async (row: StepRow): Promise<void> => {
    const teamId = threadTeam(row.buildId);
    if (teamId === null) {
      if (!closing) releasePendingInitialInputs(db, row.id);
      return;
    }
    const projectId = threadProject(row.buildId);
    const { providers, resolvedProvider, runtime, formattedModel, effort } =
      resolveThreadLaunchConfig(teamId, row.buildId, projectId);
    const keyed = providers?.router.provider !== undefined ? [providers.router.provider] : [];
    const resolveSettledRow = (txDb: typeof db, stepRow: StepRow) => {
      const deliveredOwners = txDb
        .select({
          kind: coordinatorInput.kind,
          state: coordinatorInput.state,
          ownerMessageIds: coordinatorInput.ownerMessageIds,
        })
        .from(coordinatorInput)
        .where(eq(coordinatorInput.stepId, stepRow.id))
        .all()
        .flatMap((inputRow) =>
          inputRow.kind === 'initial' || inputRow.state === 'consumed'
            ? (inputRow.ownerMessageIds ?? [])
            : [],
        );
      const mergedOwners = [...new Set([...(stepRow.ownerMessageIds ?? []), ...deliveredOwners])];
      return {
        settledRow: { ...stepRow, ownerMessageIds: mergedOwners },
        mergedOwners,
      };
    };
    try {
      void hydrateMissingConnectorTools(mcpConnectorDepsOf(machine), {
        teamId,
        boundMs: CONNECTOR_TOOL_HYDRATE_BOUND_MS,
      }).catch((error: unknown) => {
        logger.warn({ teamId, error: String(error) }, 'background connector tool hydration failed');
      });
      if (closing) return;

      const kind = turnKindForStep(row);
      const unseenWakeBeforeRun = isUnseenWakeTurn(db, row);
      const turnProjectId = stepScopeProjectId(row) ?? projectId;
      placeWaitedMessagesLast(machine, row.buildId, row.ownerMessageIds ?? []);
      const turnStartedAt = nowMs();
      const renderedWakePrompt = renderWakeState(db, row.prompt ?? '', {
        threadId: row.buildId,
        stepId: row.id,
      });
      const result: Awaited<ReturnType<typeof supervisor.runTurn>> = await supervisor.runTurn({
        teamId,
        threadId: row.buildId,
        kind,
        prompt: renderedWakePrompt,
        ...(row.ownerMessageIds !== undefined && row.ownerMessageIds !== null
          ? { ownerMessageIds: row.ownerMessageIds }
          : {}),
        messageId: row.id,
        projectId: turnProjectId,
        ...(unseenWakeBeforeRun || kind === 'automation_wake' ? { suppressTextStream: true } : {}),
        ...(runtime !== undefined ? { runtime } : {}),
        ...(resolvedProvider !== undefined ? { provider: resolvedProvider } : {}),
        ...(formattedModel !== undefined ? { model: formattedModel } : {}),
        effort: effort ?? null,
      });

      if (closing) return;

      const sealedSegments = result.sealedSegments ?? [];
      let combinedAssistantText = result.assistantText;

      withFencedTransaction(machine, (txDeps) => {
        consumeCoordinatorInput(txDeps.db, row.id);
        const { settledRow, mergedOwners } = resolveSettledRow(txDeps.db, row);
        const settledDirectUserTurn = kind === 'user' || mergedOwners.length > 0;
        const explicitNotifyOnly = kind === 'automation_wake' && !settledDirectUserTurn;
        const turnOutcome = readTurnOutcome(txDeps.db, row.id);
        const hasQuestionCard =
          pendingQuestionInThread(txDeps.db, row.buildId, { sinceCreatedAt: turnStartedAt }) !==
          null;
        const plan = planOwnerTurnDelivery({
          outcomeKind: turnOutcome?.kind ?? null,
          outcomeText: turnOutcome?.text ?? null,
          outcomeReason: turnOutcome?.reason ?? null,
          resultStatus: result.status,
          assistantText: result.assistantText,
          settledDirectUserTurn,
          explicitNotifyOnly,
          failureWake: parseChiefTrigger(settledRow.prompt) === 'failed',
          settleFallbackNotice:
            kind === 'worker_completion' ? buildSettleFallbackNotice(renderedWakePrompt) : null,
          hasOwnerQuestion: hasQuestionCard,
        });
        if (plan.recordAbsentNone) {
          recordAbsentTurnOutcome({ db: txDeps.db, turnId: row.id, threadId: row.buildId });
        }
        if (kind === 'worker_completion') {
          const fallbackTodoIds = fallbackUnresolvedWakeTodosToConfirm({
            db: txDeps.db,
            prompt: renderedWakePrompt,
            outcomeKind: turnOutcome?.kind ?? null,
            resultStatus: result.status,
          });
          for (const fallbackTodoId of fallbackTodoIds) {
            txDeps.hub?.publish(teamId, () => ({ type: 'todo.updated', todoId: fallbackTodoId }));
          }
        }
        combinedAssistantText = plan.historyText;
        const unseenWakeAfterRun = isUnseenWakeTurn(txDeps.db, settledRow);
        if (plan.deliver && !unseenWakeAfterRun) {
          const scopeProjectId = stepScopeProjectId(settledRow);
          const processedReply = postProcessCoordinatorReply(
            { ...txDeps, logger },
            {
              teamId,
              threadId: row.buildId,
              stepId: row.id,
              scopeProjectId: scopeProjectId ?? projectId,
              rawText: plan.text,
              fromClosingTool: plan.fromClosingTool,
              streamSuggestedReplies: result.suggestedReplies,
              streamDroppedCount: result.droppedSuggestedRepliesCount,
              resultStatus: result.status,
            },
          );
          const { answerText: rawAnswerText } = processedReply;
          let answerText = rawAnswerText;
          if (plan.fromClosingTool) {
            const asked = [...new Set(processedReply.attachmentIds ?? [])];
            // The files of a finished task stand in the conversation already (`worker-attach-<id>`).
            const shown =
              kind === 'worker_completion' && asked.length > 0
                ? new Set(
                    txDeps.db
                      .select({ id: chiefMessage.id })
                      .from(chiefMessage)
                      .where(
                        and(
                          eq(chiefMessage.threadId, row.buildId),
                          inArray(
                            chiefMessage.id,
                            asked.map((id) => `worker-attach-${id}`),
                          ),
                        ),
                      )
                      .all()
                      .map((found) => found.id),
                  )
                : new Set<string>();
            const candidateIds = asked.filter((id) => !shown.has(`worker-attach-${id}`));
            if (candidateIds.length > 0) {
              const attRows = txDeps.db
                .select({
                  id: attachment.id,
                  teamId: attachment.teamId,
                  fileName: attachment.fileName,
                  mimeType: attachment.mimeType,
                  storageKey: attachment.storageKey,
                  status: attachment.status,
                })
                .from(attachment)
                .where(inArray(attachment.id, candidateIds))
                .all();
              const rowById = new Map(attRows.map((attRow) => [attRow.id, attRow]));
              const appendedTokens: string[] = [];
              for (const attId of candidateIds) {
                const attRow = rowById.get(attId);
                if (!attRow || attRow.teamId !== teamId || attRow.status !== 'ready') continue;
                if (
                  !isThreadAuthorizedAttachment(
                    { db: txDeps.db, teamId, sessionId: '' },
                    row.buildId,
                    attId,
                  )
                ) {
                  continue;
                }
                if (answerText.includes(attRow.storageKey) || answerText.includes(attRow.id)) {
                  continue;
                }
                const safeName = String(redactSecrets(attRow.fileName).value)
                  .replace(/\[REDACTED\]/g, 'REDACTED')
                  .replace(/[[\]\r\n]/g, ' ');
                appendedTokens.push(formatAttachmentToken(safeName, attRow.storageKey));
                if (appendedTokens.length >= 8) break;
              }
              if (appendedTokens.length > 0) {
                answerText = `${answerText}\n\n${appendedTokens.join('\n')}`;
              }
            }
          }
          const referencedTodoIds = [
            ...new Set(
              [...answerText.matchAll(/\(todo:([^)\s]+)\)/g)]
                .map((m) => m[1] ?? '')
                .filter(Boolean),
            ),
          ];
          const needsInputTodos =
            referencedTodoIds.length > 0
              ? txDeps.db
                  .select({ id: todo.id, latestBuildId: todo.latestBuildId })
                  .from(todo)
                  .where(
                    and(
                      inArray(todo.id, referencedTodoIds),
                      eq(todo.phase, 'needs_input'),
                      ne(todo.mode, 'lookup'),
                    ),
                  )
                  .all()
              : [];
          const needsInputSessionIds = needsInputTodos
            .map((item) => item.latestBuildId)
            .filter((id): id is string => typeof id === 'string' && id.length > 0);
          const relaysNeedsInputDecision =
            needsInputTodos.length > 0 &&
            (() => {
              if (
                needsInputSessionIds.length > 0 &&
                hasPendingTaskCardInThread(txDeps.db, row.buildId, needsInputSessionIds)
              ) {
                return true;
              }
              const needIds = new Set(needsInputTodos.map((t) => t.id));
              return txDeps.db
                .select({ content: chiefMessage.content })
                .from(chiefMessage)
                .where(
                  and(eq(chiefMessage.threadId, row.buildId), eq(chiefMessage.role, 'assistant')),
                )
                .all()
                .some((msgRow) => {
                  const card = askQuestionContentOf(msgRow.content);
                  if (card === null || card.status !== 'pending') return false;
                  return (
                    (card.todoId !== undefined && needIds.has(card.todoId)) ||
                    (card.origin?.kind === 'worker' && needIds.has(card.origin.todoId))
                  );
                });
            })();
          const allowQuickReplies =
            !explicitNotifyOnly &&
            !hasQuestionCard &&
            !plan.fallbackFailClosed &&
            !relaysNeedsInputDecision;
          const finalizedReply = processedReply.finalize(answerText, allowQuickReplies);
          answerText = finalizedReply.answerText;
          combinedAssistantText =
            plan.fromClosingTool || plan.fallbackFailClosed || sealedSegments.length === 0
              ? answerText
              : [...sealedSegments, answerText].join('\n\n');
          const fileSource = resolveCoordinatorReplyFileSource(
            txDeps.db,
            store,
            settledRow,
            answerText,
          );
          const replyId = `${CHIEF_MSG_ID_PREFIX}${row.id}`;
          const tokenUsage = chiefTurnTokenUsageByStep(txDeps.db, row.buildId, [replyId]).get(
            row.id,
          );
          const replyCreatedAt = Math.max(nowMs(), result.minReplyCreatedAt ?? 0);
          upsertChiefRow(
            txDeps,
            {
              id: replyId,
              threadId: row.buildId,
              role: 'assistant',
              content: [{ type: 'text', text: answerText }],
              createdAt: replyCreatedAt,
              projectId: scopeProjectId,
              ...(fileSource !== null ? { fileSource } : {}),
              ...(tokenUsage !== undefined ? { tokenUsage } : {}),
            },
            !hasQueuedChiefInput(txDeps.db, row.buildId),
          );
          relayAutomationResultToTarget(txDeps, {
            runThreadId: row.buildId,
            stepId: row.id,
            answerText,
            suppressed: false,
            createdAt: replyCreatedAt,
            scopeProjectId,
            fileSource,
          });
          finalizedReply.persistQuickReplies(replyCreatedAt);
        }
        const block =
          result.status === 'failed'
            ? coordinatorRuntimeBlock(txDeps.db, teamId, resolvedProvider, result.error)
            : null;
        settleCoordinatorTurn(
          txDeps,
          settledRow,
          {
            status:
              result.status === 'completed'
                ? 'success'
                : result.status === 'aborted'
                  ? 'stopped'
                  : 'failed',
            ...(result.error !== undefined ? { errorMessage: result.error } : {}),
            ...(block !== null ? { failureCode: block.reason } : {}),
            sessionId: result.sessionId,
          },
          {
            assistantText: combinedAssistantText,
            ...(block !== null ? { runtimeBlock: block } : {}),
          },
        );
      });
    } catch (error) {
      const rawMessage = error instanceof Error ? error.message : String(error);
      const scrubbed =
        keyed.length > 0
          ? scrubProviderError({ db, box: machine.box }, teamId, keyed, rawMessage)
          : String(redactSecrets(rawMessage).value);
      logger.error({ stepId: row.id, error: scrubbed }, 'coordinator turn failed');
      if (!closing) {
        try {
          withFencedTransaction(machine, (txDeps) => {
            const { settledRow } = resolveSettledRow(txDeps.db, row);
            releasePendingInitialInputs(txDeps.db, row.id);
            const block = coordinatorRuntimeBlock(txDeps.db, teamId, resolvedProvider, rawMessage);
            settleCoordinatorTurn(
              txDeps,
              settledRow,
              {
                status: 'failed',
                errorMessage: scrubbed,
                ...(block !== null ? { failureCode: block.reason } : {}),
                sessionId: '',
              },
              block !== null ? { runtimeBlock: block } : undefined,
            );
          });
        } catch (settleError) {
          logger.error(
            { stepId: row.id, error: String(settleError) },
            'coordinator failure settlement failed',
          );
        }
      }
    }
  };

  const drain = async (threadId: string): Promise<void> => {
    for (;;) {
      if (closing) return;
      dirty.delete(threadId);
      if (!runningSteps.has(threadId) && !supervisor.hasActiveTurn(threadId)) {
        promoteOrphanedPendingSteers(db, threadId);
      }
      const row = claimHead(threadId);
      if (row === null) {
        if (!dirty.has(threadId)) {
          settleStaleActiveRunIfIdle(threadId);
          return;
        }
        continue;
      }
      runningSteps.set(threadId, row.id);
      runningStepRestricted.set(threadId, restrictedTurnKind(db, row.prompt) !== null);
      try {
        await runStep(row);
      } finally {
        if (runningSteps.get(threadId) === row.id) {
          runningSteps.delete(threadId);
          runningStepRestricted.delete(threadId);
        }
        const promoted =
          promoteUndeliveredSteers(db, threadId, row.id) +
          (!runningSteps.has(threadId) ? promoteOrphanedPendingSteers(db, threadId) : 0);
        if (promoted > 0) dirty.add(threadId);
      }
      if (liveSteps(threadId)[0]?.id === row.id) return;
    }
  };

  const startDrain = (threadId: string): void => {
    if (closing || draining.has(threadId)) return;
    const running = drain(threadId)
      .catch((error: unknown) => {
        logger.error({ threadId, error: String(error) }, 'coordinator drain failed');
      })
      .finally(() => {
        draining.delete(threadId);
        if (!closing && dirty.has(threadId)) queueMicrotask(() => startDrain(threadId));
      });
    draining.set(threadId, running);
  };

  const wake = (threadId: string): void => {
    if (closing) return;
    dirty.add(threadId);
    if (draining.has(threadId)) {
      const runningStepId = runningSteps.get(threadId);
      if (
        runningStepId !== undefined &&
        supervisor.hasActiveTurn(threadId) &&
        runningStepRestricted.get(threadId) !== true
      ) {
        steerQueuedCoordinatorTurns(db, threadId, runningStepId);
        void supervisor.deliverPendingSteers(threadId, runningStepId).catch(() => {});
      }
      return;
    }
    queueMicrotask(() => startDrain(threadId));
  };

  const tick = (): void => {
    if (closing) return;
    for (const threadId of liveThreads()) wake(threadId);
    sweepWorkspaces();
  };

  const prewarmGuard = createPrewarmUnavailableGuard();
  const launchPrewarmTarget = (
    target: { id: string; teamId: string; projectId: string | null },
    logMessage: string,
  ) => {
    const verdict = coordinatorRouteVerdict(db, target.teamId, target.projectId, target.id);
    if (verdict === null || 'refusal' in verdict) return;
    const input = buildPrewarmInput(
      target,
      resolveThreadLaunchConfig(target.teamId, target.id, target.projectId),
    );
    if (!input || coordinatorRuntimeBlock(db, target.teamId, input.provider) !== null) return;
    prewarmGuard.launch(
      `${target.teamId}:${input.runtime ?? input.provider}`,
      () => supervisor.prewarmThread(input),
      (error) => logger.warn({ threadId: target.id, error: String(error) }, logMessage),
    );
  };

  const threadLaunchInput = (threadId: string) => {
    const row = db
      .select({
        id: chiefThread.id,
        teamId: chiefThread.teamId,
        projectId: chiefThread.projectId,
      })
      .from(chiefThread)
      .where(eq(chiefThread.id, threadId))
      .get();
    return row === undefined
      ? undefined
      : buildPrewarmInput(row, resolveThreadLaunchConfig(row.teamId, row.id, row.projectId));
  };

  const modelChanging = (threadId: string): (() => void) => {
    const from = threadLaunchInput(threadId);
    return () => {
      const to = threadLaunchInput(threadId);
      if (from && to) supervisor.noteModelPicked(from, to);
    };
  };

  const prewarmThread = (threadId: string): void => {
    if (closing || readDeployLease(db).status === 'draining') return;
    if (
      isChiefSideThreadId(threadId) ||
      threadId.startsWith('chief-digest-') ||
      threadId.startsWith('chief-memory-') ||
      threadId.startsWith('chief-background-')
    ) {
      return;
    }
    const row = db
      .select({
        id: chiefThread.id,
        teamId: chiefThread.teamId,
        projectId: chiefThread.projectId,
      })
      .from(chiefThread)
      .where(and(eq(chiefThread.id, threadId), isNull(chiefThread.archivedAt)))
      .get();
    if (row === undefined) return;
    if (row.projectId !== null) {
      const proj = db
        .select({ id: project.id })
        .from(project)
        .where(and(eq(project.id, row.projectId), isNull(project.archivedAt)))
        .get();
      if (proj === undefined) return;
    }
    launchPrewarmTarget(row, 'coordinator thread prewarm failed');
  };

  const prewarmMainThreadsOnStartup = (): void => {
    if (options.prewarmMainThreads !== true || closing) return;
    if (readDeployLease(db).status === 'draining') return;
    const mainThreads = db
      .select({
        id: chiefThread.id,
        teamId: chiefThread.teamId,
        projectId: chiefThread.projectId,
      })
      .from(chiefThread)
      .where(
        and(
          isNull(chiefThread.archivedAt),
          isNull(chiefThread.projectId),
          notLike(chiefThread.id, 'chief-digest-%'),
          notLike(chiefThread.id, 'chief-memory-%'),
          notLike(chiefThread.id, 'chief-background-%'),
        ),
      )
      .orderBy(desc(chiefThread.updatedAt), desc(chiefThread.createdAt))
      .all();
    const seenTeams = new Set<string>();
    const targets: typeof mainThreads = [];
    for (const row of mainThreads) {
      if (seenTeams.has(row.teamId)) continue;
      seenTeams.add(row.teamId);
      targets.push(row);
      if (targets.length >= 2) break;
    }
    for (const target of targets) {
      launchPrewarmTarget(target, 'coordinator startup prewarm failed');
    }
  };

  recoverOrphanedThreadsOnStartup();
  prewarmMainThreadsOnStartup();
  const timer = setInterval(tick, options.tickMs ?? TICK_MS);
  timer.unref();
  tick();

  const stopping = new Set<Promise<void>>();

  return {
    supervisor,
    isThreadActive: (threadId: string) =>
      draining.has(threadId) || supervisor.hasActiveTurn(threadId),
    prewarmThread,
    modelChanging,
    wake,
    signalSteer: (threadId: string) => {
      const runningStepId = runningSteps.get(threadId);
      if (runningStepId !== undefined && runningStepRestricted.get(threadId) !== true) {
        void supervisor.deliverPendingSteers(threadId, runningStepId).catch(() => {});
      }
    },
    signalStop: (threadId: string) => {
      const task = supervisor
        .stopTurn(threadId)
        .then(() => undefined)
        .catch(() => undefined)
        .finally(() => {
          stopping.delete(task);
        });
      stopping.add(task);
    },
    cacheAuditSnapshot: (threadId?: string) => supervisor.cacheAuditSnapshot(threadId),
    tick,
    idle: async () => {
      await Promise.resolve();
      while (draining.size > 0 || stopping.size > 0) {
        await Promise.allSettled([...draining.values(), ...stopping.values()]);
      }
    },
    close: async (): Promise<void> => {
      closing = true;
      clearInterval(timer);
      for (const threadId of [...draining.keys()]) {
        await supervisor.stopTurn(threadId).catch(() => {});
      }
      await supervisor.disposeAll();
      if (draining.size > 0) {
        await Promise.race([
          Promise.allSettled([...draining.values()]),
          new Promise<void>((resolve) => {
            const t = setTimeout(resolve, COORDINATOR_SHUTDOWN_GRACE_MS);
            t.unref?.();
          }),
        ]);
      }
    },
  };
}

export function coordinatorStoreDir(dataDir: string): string {
  return join(dataDir, 'coordinator');
}
