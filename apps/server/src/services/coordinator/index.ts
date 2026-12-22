import { join } from 'node:path';
import {
  canonicalHarnessWireModel,
  classifyQuietNoop,
  isChiefSideThreadId,
  isHarnessRuntime,
  redactSecrets,
} from '@cairn/shared';
import {
  type PromptCacheAuditEntry,
  type PromptCacheAuditSummary,
  summarizePromptCacheAudit,
} from '@cairn/shared/prompt-cache-audit';
import { and, asc, desc, eq, inArray, isNull, notLike, sql } from 'drizzle-orm';
import {
  chiefThread,
  coordinatorInput,
  type MessageFileSource,
  project,
  session,
  todo,
} from '../../db/schema.js';
import { nowMs } from '../../lib/ids.js';
import { messageFileReferences } from '../conversations/message-file-references.js';
import {
  CONNECTOR_TOOL_HYDRATE_BOUND_MS,
  connectorSlugs,
  hydrateMissingConnectorTools,
  mcpConnectorDepsOf,
} from '../integrations/mcp-servers.js';
import {
  type MachineDeps,
  publishStepStatus,
  type StepRow,
  upsertChiefRow,
  withFencedTransaction,
} from '../machines/machine-deps.js';
import { settleCoordinatorTurn } from '../oar/agent-turn-kernel.js';
import { syncCoordinatorPiAgentDir } from '../oar/oar-pi-agent-dir.js';
import { OarStreamStore } from '../oar/oar-stream-store.js';
import { generateAndStoreSuggestedReplies } from '../oar/oar-suggested-replies.js';
import { coordinatorPiProviderIds, resolveHarnessEffort } from '../oar/oar-worker-dispatch.js';
import { turnProvenance } from '../oar/turn-provenance.js';
import { stepScopeProjectId } from '../projects/picked-project.js';
import { ProviderCredentialStateMachine } from '../providers/provider-state-machine.js';
import { readDeployLease } from '../system/deploy-lease.js';
import { harnessRuntimeForTeamProvider } from '../tasks/dispatch-eligibility.js';
import {
  consumeCoordinatorInput,
  coordinatorTurnRow,
  promoteOrphanedPendingSteers,
  promoteUndeliveredSteers,
  releasePendingInitialInputs,
  steerQueuedCoordinatorTurns,
} from './coordinator-inputs.js';
import {
  type CoordinatorRouteRefusal,
  coordinatorRoute,
  coordinatorRouteVerdict,
} from './coordinator-route.js';
import { claimPendingChiefStep, scheduleRowOfStep, serverTurnModel } from './coordinator-steps.js';
import { parseChiefTrigger } from './coordinator-store.js';
import { normalizeTeamCoordinatorTaskLinks } from './coordinator-task-links.js';
import { hasQueuedChiefInput, STEER_HOLDS, settleChiefActiveRun } from './coordinator-turns.js';
import {
  COORDINATOR_WORKSPACE_GC_INTERVAL_MS,
  ensureCoordinatorWorkspace,
  sweepCoordinatorWorkspaces,
} from './coordinator-workspace.js';
import { coordinatorProviders, scrubProviderError, suggestedRepliesRoute } from './credentials.js';
import {
  coordinatorRuntimeBlock,
  installMissingCoordinatorRuntime,
  runtimeBlockMessage,
} from './host-runtime-block.js';
import {
  type CoordinatorRuntimeRegistry,
  createCoordinatorLifecycleStore,
  createCoordinatorRuntimeRegistry,
} from './oar-coordinator-runtime.js';
import {
  type CoordinatorTurnKind,
  OarCoordinatorSupervisor,
} from './oar-coordinator-supervisor.js';
import { requeueParkedTurnsAhead } from './retry.js';
import { eventReplyUnseen } from './steps.js';
import { renderWakeState } from './wake-state.js';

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
  disableAutoSuggestions?: boolean;
  prewarmMainThreads?: boolean;
  now?: () => number;
}

export interface Coordinator {
  readonly supervisor: OarCoordinatorSupervisor;
  isThreadActive(threadId: string): boolean;
  prewarmThread(threadId: string): void;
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

export function resolveCoordinatorReplyFileSource(
  db: MachineDeps['db'],
  store: OarStreamStore,
  row: StepRow,
  assistantText: string,
): MessageFileSource | null {
  const fromSession = (sessionId: string): MessageFileSource | null => {
    const s = db
      .select({ id: session.id, machineId: session.machineId })
      .from(session)
      .where(eq(session.id, sessionId))
      .get();
    if (s === undefined || s.machineId === null) return null;
    const workspace = store.readSessionMetadata(s.id)?.workspaceFileInstance;
    if (workspace === undefined) return null;
    return {
      stepId: s.id,
      machineId: s.machineId,
      generation: null,
      workspace,
    };
  };

  const threadWorkers = db
    .select({ id: session.id, machineId: session.machineId })
    .from(session)
    .where(and(eq(session.kind, 'worker'), eq(session.parentChiefThreadId, row.buildId)))
    .orderBy(desc(session.updatedAt))
    .limit(10)
    .all();
  for (const worker of threadWorkers) {
    const source = fromSession(worker.id);
    if (source !== null) return source;
  }

  if (messageFileReferences(assistantText).length > 0) {
    const scopeProjectId = stepScopeProjectId(row);
    const candidates = db
      .select({
        id: session.id,
        machineId: session.machineId,
        projectId: todo.projectId,
      })
      .from(session)
      .leftJoin(todo, eq(todo.latestBuildId, session.id))
      .where(eq(session.kind, 'worker'))
      .orderBy(desc(session.updatedAt))
      .limit(20)
      .all();
    const scoped =
      scopeProjectId !== null
        ? candidates.filter((c) => c.projectId === scopeProjectId)
        : candidates;
    for (const candidate of scoped.length > 0 ? scoped : candidates) {
      if (candidate.machineId === null) continue;
      const workspace = store.readSessionMetadata(candidate.id)?.workspaceFileInstance;
      if (workspace !== undefined) {
        return {
          stepId: candidate.id,
          machineId: candidate.machineId,
          generation: null,
          workspace,
        };
      }
    }
  }

  return null;
}

function turnKindForStep(row: StepRow): CoordinatorTurnKind {
  const trigger = parseChiefTrigger(row.prompt);
  if (trigger === 'user') return 'user';
  if (trigger === 'settle' || trigger === 'failed') return 'worker_completion';
  return 'automation_wake';
}

function isUnseenWakeTurn(db: MachineDeps['db'], row: StepRow): boolean {
  return (
    eventReplyUnseen(db, row) &&
    !turnProvenance(row.prompt)?.startsWith('schedule:') &&
    scheduleRowOfStep(db, row) === undefined
  );
}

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
      ...(machine.dataDir !== undefined ? { dataDir: machine.dataDir } : {}),
      ...(machine.skillsDir !== undefined ? { skillsDir: machine.skillsDir } : {}),
      connectorBroker: {
        deps: {
          db,
          mcp: mcpConnectorDepsOf(machine),
          hub: machine.hub,
          ...(machine.convHub !== undefined ? { convHub: machine.convHub } : {}),
          user: machine.user,
          ...(machine.vapidKeys !== undefined ? { vapidKeys: machine.vapidKeys } : {}),
          reposDir: machine.reposDir,
        },
      },
      registry,
      stateMachine,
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
  const dirty = new Set<string>();
  const inflightSuggestions = new Set<Promise<void>>();

  const threadTeam = (threadId: string): string | null =>
    db
      .select({ teamId: chiefThread.teamId })
      .from(chiefThread)
      .where(eq(chiefThread.id, threadId))
      .get()?.teamId ?? null;

  const threadProject = (threadId: string): string | null =>
    db
      .select({ projectId: chiefThread.projectId })
      .from(chiefThread)
      .where(eq(chiefThread.id, threadId))
      .get()?.projectId ?? null;

  const threadProviders = (
    teamId: string,
    threadId: string,
    stepModel: Parameters<typeof coordinatorProviders>[3] = null,
  ) =>
    coordinatorProviders(
      { db, box: machine.box },
      teamId,
      threadProject(threadId),
      stepModel,
      threadId,
    );

  const liveSteps = (threadId: string) => {
    const thread = db
      .select({ projectId: chiefThread.projectId })
      .from(chiefThread)
      .where(eq(chiefThread.id, threadId))
      .get();
    return db
      .select()
      .from(coordinatorInput)
      .where(
        and(
          eq(coordinatorInput.threadId, threadId),
          eq(coordinatorInput.kind, 'initial'),
          eq(coordinatorInput.state, 'pending'),
        ),
      )
      .orderBy(asc(coordinatorInput.createdAt), sql`rowid`)
      .all()
      .map((input) => coordinatorTurnRow(input, thread));
  };

  const refusalMessage = (
    refusal: CoordinatorRouteRefusal,
    providerId: string | null | undefined,
  ): string => {
    if (refusal === 'no-api-key-provider') {
      return 'No Coordinator model provider is configured';
    }
    if (refusal === 'rule-provider-has-no-key') {
      return `Coordinator provider "${providerId ?? 'unknown'}" has no API key`;
    }
    return `Coordinator provider "${providerId ?? 'unknown'}" is missing or unavailable`;
  };

  const settleRuntimeBlocked = (teamId: string, head: StepRow): boolean => {
    const verdict = coordinatorRouteVerdict(db, teamId, threadProject(head.buildId), head.buildId);
    const block = installMissingCoordinatorRuntime(machine, teamId, verdict.rule?.provider);
    if (block === null) return false;
    withFencedTransaction(machine, (txDeps) => {
      releasePendingInitialInputs(txDeps.db, head.id);
      settleCoordinatorTurn(
        txDeps,
        head,
        {
          status: 'failed',
          errorMessage: runtimeBlockMessage(block),
          failureCode: block.reason,
          sessionId: '',
        },
        { runtimeBlock: block },
      );
    });
    return true;
  };

  const claimHead = (threadId: string): StepRow | null => {
    if (readDeployLease(db).status === 'draining') return null;
    const head = liveSteps(threadId)[0];
    if (head === undefined) return null;
    if (head.status === 'claimed') return head.machineId === null ? head : null;
    if (STEER_HOLDS.includes(head.holdReason ?? '')) return null;
    if (head.holdUntil !== null && head.holdUntil > nowMs()) return null;
    const teamId = threadTeam(threadId);
    if (teamId === null) return null;
    if (head.kind === 'chief' && settleRuntimeBlocked(teamId, head)) return null;
    if (
      head.kind === 'chief' &&
      db.transaction((tx) => requeueParkedTurnsAhead(tx, threadId, head.id)) > 0
    ) {
      return claimHead(threadId);
    }
    const model = serverTurnModel(db, teamId, head);
    if (model === null) {
      if (head.kind === 'chief') {
        const verdict = coordinatorRouteVerdict(
          db,
          teamId,
          threadProject(head.buildId),
          head.buildId,
        );
        const errorMessage =
          verdict !== null && 'refusal' in verdict
            ? refusalMessage(verdict.refusal, verdict.rule?.provider)
            : 'Coordinator model is not configured';
        withFencedTransaction(machine, (txDeps) => {
          releasePendingInitialInputs(txDeps.db, head.id);
          settleCoordinatorTurn(txDeps, head, {
            status: 'failed',
            errorMessage,
            sessionId: '',
          });
        });
      }
      return null;
    }
    const claimed = claimPendingChiefStep(db, head, {
      machineId: null,
      model,
      mcpGrant: connectorSlugs(db, teamId),
    });
    if (claimed === null) return null;
    publishStepStatus(machine, head.id);
    machine.hub.publish(teamId, () => ({ type: 'chief.updated' }));
    return claimed;
  };

  const resolveThreadLaunchConfig = (
    teamId: string,
    threadId: string,
    projectId: string | null,
  ) => {
    const route = coordinatorRoute(db, teamId, projectId, threadId);
    const providers = threadProviders(teamId, threadId, null);
    const resolvedProvider = route?.provider ?? providers?.router.provider;
    const resolvedModelId = route?.modelId ?? providers?.router.modelId;
    const resolvedThinkingLevel = route?.thinkingLevel ?? providers?.router.thinkingLevel ?? null;
    const resolvedRuntime =
      resolvedProvider !== undefined
        ? harnessRuntimeForTeamProvider(db, teamId, resolvedProvider)
        : undefined;
    const runtime =
      resolvedRuntime !== undefined && isHarnessRuntime(resolvedRuntime)
        ? resolvedRuntime
        : undefined;
    const formattedModel =
      resolvedProvider !== undefined && resolvedModelId !== undefined
        ? canonicalHarnessWireModel(runtime ?? 'pi', resolvedModelId, resolvedProvider)
        : undefined;
    const effort = resolveHarnessEffort(runtime ?? 'pi', resolvedThinkingLevel);
    return {
      providers,
      resolvedProvider,
      runtime,
      formattedModel,
      effort,
    };
  };

  const runStep = async (row: StepRow): Promise<void> => {
    const teamId = threadTeam(row.buildId);
    if (teamId === null) {
      if (!closing) releasePendingInitialInputs(db, row.id);
      return;
    }
    const projectId = threadProject(row.buildId);
    const { providers, resolvedProvider, runtime, formattedModel, effort } =
      resolveThreadLaunchConfig(teamId, row.buildId, projectId);
    const keyed = [providers?.router.provider, providers?.summary.provider].filter(
      (id): id is string => id !== undefined,
    );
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
      const result = await supervisor.runTurn({
        teamId,
        threadId: row.buildId,
        kind,
        prompt: renderWakeState(db, row.prompt ?? ''),
        ...(row.ownerMessageIds !== undefined && row.ownerMessageIds !== null
          ? { ownerMessageIds: row.ownerMessageIds }
          : {}),
        messageId: row.id,
        projectId: turnProjectId,
        ...(unseenWakeBeforeRun ? { suppressTextStream: true } : {}),
        ...(runtime !== undefined ? { runtime } : {}),
        ...(resolvedProvider !== undefined ? { provider: resolvedProvider } : {}),
        ...(formattedModel !== undefined ? { model: formattedModel } : {}),
        effort: effort ?? null,
      });

      if (closing) return;

      const sealedSegments = result.sealedSegments ?? [];
      let unseenWakeAfterRun = unseenWakeBeforeRun;
      let assistantText = result.assistantText;
      let combinedAssistantText = result.assistantText;
      let settledDirectUserTurn = kind === 'user';

      withFencedTransaction(machine, (txDeps) => {
        consumeCoordinatorInput(txDeps.db, row.id);
        const { settledRow, mergedOwners } = resolveSettledRow(txDeps.db, row);
        settledDirectUserTurn = kind === 'user' || mergedOwners.length > 0;
        const noop = classifyQuietNoop({
          text: result.assistantText,
          isDirectUserTurn: settledDirectUserTurn,
        });
        const buildCombinedAssistantText = (trailingText: string): string =>
          sealedSegments.length === 0
            ? trailingText
            : [
                ...sealedSegments,
                ...(!noop.suppress && trailingText.trim() !== '' ? [trailingText] : []),
              ].join('\n\n');
        combinedAssistantText = buildCombinedAssistantText(assistantText);
        unseenWakeAfterRun = isUnseenWakeTurn(txDeps.db, settledRow);
        if (
          !noop.suppress &&
          !unseenWakeAfterRun &&
          result.status === 'completed' &&
          result.assistantText.trim() !== ''
        ) {
          const scopeProjectId = stepScopeProjectId(settledRow);
          assistantText = normalizeTeamCoordinatorTaskLinks(
            txDeps.db,
            teamId,
            result.assistantText.trim(),
            scopeProjectId ?? projectId,
          );
          combinedAssistantText = buildCombinedAssistantText(assistantText);
          const fileSource = resolveCoordinatorReplyFileSource(
            txDeps.db,
            store,
            settledRow,
            assistantText,
          );
          upsertChiefRow(
            txDeps,
            {
              id: `chief-msg-${row.id}`,
              threadId: row.buildId,
              role: 'assistant',
              content: [{ type: 'text', text: assistantText }],
              createdAt: Math.max(nowMs(), result.minReplyCreatedAt ?? 0),
              projectId: scopeProjectId,
              ...(fileSource !== null ? { fileSource } : {}),
            },
            !hasQueuedChiefInput(txDeps.db, row.buildId),
          );
        }
        const block =
          result.status === 'failed'
            ? coordinatorRuntimeBlock(txDeps.db, teamId, resolvedProvider)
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
      const combinedNoop = classifyQuietNoop({
        text: combinedAssistantText,
        isDirectUserTurn: settledDirectUserTurn,
      });

      if (!closing && !options.disableAutoSuggestions) {
        try {
          const suggestionRoute = suggestedRepliesRoute(
            { db, box: machine.box },
            teamId,
            projectId,
            providers?.summary,
          );
          if (suggestionRoute !== null) {
            const piEnv = syncCoordinatorPiAgentDir({
              db,
              box: machine.box,
              dataDir: options.storageDir,
              teamId,
              allowedProviderIds: coordinatorPiProviderIds(db, teamId, suggestionRoute.provider),
            });
            const suggestionTask = generateAndStoreSuggestedReplies(
              { db, convHub: machine.convHub, registry, logger },
              {
                threadId: row.buildId,
                stepId: row.id,
                kind,
                status: result.status,
                suppressNoop: combinedNoop.suppress || unseenWakeAfterRun,
                userPrompt: renderWakeState(db, row.prompt ?? ''),
                assistantText: combinedAssistantText,
                model: `${suggestionRoute.provider}/${suggestionRoute.modelId}`,
                env: piEnv,
                cwd: ensureCoordinatorWorkspace(options.storageDir, 'ephemeral-helpers'),
              },
            )
              .then(() => undefined)
              .catch((error: unknown) => {
                logger.warn(
                  { stepId: row.id, error: String(error) },
                  'post-turn suggested replies failed',
                );
              });
            inflightSuggestions.add(suggestionTask);
            void suggestionTask.finally(() => inflightSuggestions.delete(suggestionTask));
          }
        } catch (error) {
          logger.warn(
            { stepId: row.id, error: String(error) },
            'post-turn suggested replies failed to schedule',
          );
        }
      }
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
            const block = coordinatorRuntimeBlock(txDeps.db, teamId, resolvedProvider);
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

  const settleStaleActiveRunIfIdle = (threadId: string): void => {
    if (runningSteps.has(threadId) || supervisor.hasActiveTurn(threadId)) return;
    const hasPending =
      db
        .select({ id: coordinatorInput.id })
        .from(coordinatorInput)
        .where(and(eq(coordinatorInput.threadId, threadId), eq(coordinatorInput.state, 'pending')))
        .limit(1)
        .get() !== undefined;
    if (hasPending) return;
    const thread = db
      .select({ teamId: chiefThread.teamId, activeRun: chiefThread.activeRun })
      .from(chiefThread)
      .where(eq(chiefThread.id, threadId))
      .get();
    if (thread?.activeRun != null) {
      settleChiefActiveRun(db, threadId);
      machine.hub.publish(thread.teamId, () => ({ type: 'chief.updated' }));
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
      try {
        await runStep(row);
      } finally {
        if (runningSteps.get(threadId) === row.id) runningSteps.delete(threadId);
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
      if (runningStepId !== undefined && supervisor.hasActiveTurn(threadId)) {
        steerQueuedCoordinatorTurns(db, threadId, runningStepId);
        void supervisor.deliverPendingSteers(threadId, runningStepId).catch(() => {});
      }
      return;
    }
    queueMicrotask(() => startDrain(threadId));
  };

  const liveThreads = (): string[] => {
    const active = db
      .select({ threadId: chiefThread.id, activeRun: chiefThread.activeRun })
      .from(chiefThread)
      .where(isNull(chiefThread.archivedAt))
      .all()
      .filter((row) => row.activeRun != null)
      .map((row) => row.threadId);
    const pending = db
      .select({ threadId: coordinatorInput.threadId })
      .from(coordinatorInput)
      .where(eq(coordinatorInput.state, 'pending'))
      .all();
    return [...new Set([...active, ...pending.map((row) => row.threadId)])];
  };

  let lastWorkspaceGcAt: number | null = null;
  const sweepWorkspaces = (): void => {
    const now = (options.now ?? nowMs)();
    if (
      lastWorkspaceGcAt !== null &&
      now - lastWorkspaceGcAt < COORDINATOR_WORKSPACE_GC_INTERVAL_MS
    ) {
      return;
    }
    lastWorkspaceGcAt = now;
    try {
      sweepCoordinatorWorkspaces(
        {
          db: machine.db,
          streamsDir: options.storageDir,
          isActiveThread: (threadId) => supervisor.hasActiveTurn(threadId),
          logger,
        },
        { now },
      );
    } catch (error) {
      logger.warn({ error: String(error) }, 'coordinator workspace gc failed');
    }
  };

  const recoverOrphanedThreadsOnStartup = (): void => {
    const lifecycleStore = createCoordinatorLifecycleStore({ db, streamsDir: options.storageDir });
    const now = (options.now ?? nowMs)();
    const orphanedSessions = db
      .select({ id: session.id })
      .from(session)
      .where(
        and(
          eq(session.kind, 'coordinator'),
          inArray(session.status, ['opening', 'active', 'stopping']),
        ),
      )
      .all();
    for (const orphan of orphanedSessions) {
      db.update(session)
        .set({ status: 'disposed', closedAt: now, updatedAt: now })
        .where(eq(session.id, orphan.id))
        .run();
      const persisted = lifecycleStore.load(orphan.id);
      if (persisted !== undefined && persisted.phase !== 'disposed') {
        lifecycleStore.save({ ...persisted, phase: 'disposed' });
      }
    }
    for (const threadId of liveThreads()) {
      promoteOrphanedPendingSteers(db, threadId);
      settleStaleActiveRunIfIdle(threadId);
    }
  };

  const tick = (): void => {
    if (closing) return;
    for (const threadId of liveThreads()) wake(threadId);
    sweepWorkspaces();
  };

  const launchPrewarmTarget = (
    target: { id: string; teamId: string; projectId: string | null },
    logMessage: string,
  ): void => {
    const verdict = coordinatorRouteVerdict(db, target.teamId, target.projectId, target.id);
    if (verdict === null || 'refusal' in verdict) return;
    const launch = resolveThreadLaunchConfig(target.teamId, target.id, target.projectId);
    if (launch.resolvedProvider === undefined || launch.formattedModel === undefined) return;
    void supervisor
      .prewarmThread({
        teamId: target.teamId,
        threadId: target.id,
        projectId: target.projectId,
        ...(launch.runtime !== undefined ? { runtime: launch.runtime } : {}),
        provider: launch.resolvedProvider,
        model: launch.formattedModel,
        ...(launch.effort !== undefined ? { effort: launch.effort } : {}),
      })
      .catch((error: unknown) => {
        logger.warn({ threadId: target.id, error: String(error) }, logMessage);
      });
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
    wake,
    signalSteer: (threadId: string) => {
      const runningStepId = runningSteps.get(threadId);
      if (runningStepId !== undefined) {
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
    cacheAuditSnapshot: () => ({
      summary: summarizePromptCacheAudit([]),
      recent: [],
    }),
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
            const t = setTimeout(resolve, 5_000);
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
