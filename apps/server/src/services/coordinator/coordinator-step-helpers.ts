import { canonicalHarnessWireModel, isHarnessRuntime } from '@cairn/shared';
import { and, asc, eq, inArray, isNull, sql } from 'drizzle-orm';
import { chiefThread, coordinatorInput, session } from '../../db/schema.js';
import { connectorSlugs } from '../../integrations/mcp-servers.js';
import { nowMs } from '../../lib/ids.js';
import {
  type MachineDeps,
  publishStepStatus,
  type StepRow,
  withFencedTransaction,
} from '../../machines/machine-deps.js';
import { settleCoordinatorTurn } from '../../runtime/oar/agent-turn-kernel.js';
import { resolveHarnessEffort } from '../../runtime/oar/oar-worker-dispatch.js';
import { writeSessionStatus } from '../../runtime/oar/session-writers.js';
import { harnessRuntimeForTeamProvider } from '../../runtime/tasks/dispatch-eligibility.js';
import { reconcileSupersededFailedTodosOnStartup } from '../../runtime/tasks/todo-archive-cleanup.js';
import { readDeployLease } from '../../system/deploy-lease.js';
import {
  coordinatorTurnRow,
  promoteOrphanedPendingSteers,
  releasePendingInitialInputs,
} from './coordinator-inputs.js';
import {
  type CoordinatorRouteRefusal,
  coordinatorRoute,
  coordinatorRouteVerdict,
} from './coordinator-route.js';
import { claimPendingChiefStep, serverTurnModel } from './coordinator-steps.js';
import { STEER_HOLDS, settleChiefActiveRun } from './coordinator-turns.js';
import {
  COORDINATOR_WORKSPACE_GC_INTERVAL_MS,
  sweepCoordinatorWorkspaces,
} from './coordinator-workspace.js';
import { coordinatorProviders } from './credentials.js';
import { isStepHeldBySmartBatch, sweepSmartPresenceAwayThresholds } from './holding-updates.js';
import { installMissingCoordinatorRuntime, runtimeBlockMessage } from './host-runtime-block.js';
import { createCoordinatorLifecycleStore } from './oar-coordinator-runtime.js';
import type { OarCoordinatorSupervisor } from './oar-coordinator-supervisor.js';
import { requeueParkedTurnsAhead } from './retry.js';
import { pruneStaleChiefWatches } from './watch-store.js';

export interface CoordinatorLoggerLike {
  info(obj: object, message: string): void;
  warn(obj: object, message: string): void;
  error(obj: object, message: string): void;
}

export interface CoordinatorStepHelpersDeps {
  db: MachineDeps['db'];
  machine: MachineDeps;
  storageDir: string;
  logger: CoordinatorLoggerLike;
  runningSteps: Map<string, string>;
  supervisor: Pick<OarCoordinatorSupervisor, 'hasActiveTurn'>;
  now: () => number;
  hasActiveDrain: (threadId: string) => boolean;
  wake: (threadId: string) => void;
}

export function createCoordinatorStepHelpers(h: CoordinatorStepHelpersDeps) {
  const { db, machine, storageDir, logger, runningSteps, supervisor } = h;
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
    const now = h.now();
    const steps = liveSteps(threadId);
    const head = steps.find(
      (candidate) =>
        candidate.status === 'claimed' || !isStepHeldBySmartBatch(db, threadId, candidate.id, now),
    );
    if (head === undefined) return null;
    if (head.status === 'claimed') return head.machineId === null ? head : null;
    if (STEER_HOLDS.includes(head.holdReason ?? '')) return null;
    if (head.holdUntil !== null && head.holdUntil > now) return null;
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

  const liveThreads = (): string[] => {
    sweepSmartPresenceAwayThresholds(db, h.now());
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
    const now = (h.now ?? nowMs)();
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
          streamsDir: storageDir,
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
    const lifecycleStore = createCoordinatorLifecycleStore({ db, streamsDir: storageDir });
    const now = (h.now ?? nowMs)();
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
      writeSessionStatus(db, {
        sessionId: orphan.id,
        status: 'disposed',
        closedAt: now,
        updatedAt: now,
      });
      const persisted = lifecycleStore.load(orphan.id);
      if (persisted !== undefined && persisted.phase !== 'disposed') {
        lifecycleStore.save({ ...persisted, phase: 'disposed' });
      }
    }
    reconcileSupersededFailedTodosOnStartup(db, now);
    pruneStaleChiefWatches(db);
    for (const threadId of liveThreads()) {
      promoteOrphanedPendingSteers(db, threadId);
      settleStaleActiveRunIfIdle(threadId);
    }
  };

  return {
    threadTeam,
    threadProject,
    threadProviders,
    liveSteps,
    refusalMessage,
    settleRuntimeBlocked,
    claimHead,
    resolveThreadLaunchConfig,
    settleStaleActiveRunIfIdle,
    liveThreads,
    sweepWorkspaces,
    recoverOrphanedThreadsOnStartup,
  };
}
