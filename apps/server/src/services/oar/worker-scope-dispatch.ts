import {
  assertNoServerFilesystemPathInRemoteDispatch,
  MIN_SUPPORTED_RUNNER_PROTOCOL,
  runnerOutOfWindow,
} from '@cairn/shared';
import { and, asc, eq, isNull } from 'drizzle-orm';
import { machine, project, todo } from '../../db/schema.js';
import { HttpError } from '../../lib/errors.js';
import { nowMs } from '../../lib/ids.js';
import { writeTodoPhase } from '../tasks/todo-writers.js';
import type { OarWorkerDispatchDeps } from './oar-worker-dispatch-deps.js';
import { writeSessionStatus } from './session-writers.js';
import { buildOarWorkerEvent, workspaceOnRunner } from './worker-dispatch-event-plan.js';
import {
  isRunnerEligibleForDispatch,
  sessionRow,
  workerAccountOnRunner,
} from './worker-dispatch-runner-selection.js';
import {
  acquireWorkerScopeLease,
  clearPendingScopeWait,
  isSessionWaitingOnScopeLease,
  readPendingScopeWait,
  releaseWorkerScopeLease,
} from './worker-scope-leases.js';

export { clearPendingScopeWait, isSessionWaitingOnScopeLease };

export async function dispatchOrParkWithScopeLease(
  deps: OarWorkerDispatchDeps,
  row: NonNullable<ReturnType<typeof sessionRow>>,
  projectId: string | null,
  body: {
    readonly issueId?: string | null;
    readonly plannedScopes?: readonly string[];
    readonly readOnly?: boolean;
    readonly allowUnscoped?: boolean;
    readonly todoId?: string | null;
  },
  runner: { readonly id: string; readonly kind: string } | null,
  event: ReturnType<typeof buildOarWorkerEvent>,
): Promise<{
  readonly row: NonNullable<ReturnType<typeof sessionRow>>;
  readonly dispatched: boolean;
}> {
  if (runner === null) {
    const parked = await deps.store.updateSessionStatus({
      sessionId: row.id,
      status: 'parked_offline',
    });
    return { row: parked, dispatched: false };
  }
  if (runner.kind === 'remote') {
    assertNoServerFilesystemPathInRemoteDispatch(event, [deps.dataDir]);
  }
  const scope = await reserveWorkerScopeAtDispatch(deps, {
    sessionId: row.id,
    projectId,
    issueId: body.issueId,
    plannedScopes: body.plannedScopes,
    readOnly: body.readOnly,
    allowUnscoped: body.allowUnscoped,
    todoId: body.todoId,
    preferredMachineId: runner.id,
  });
  if (!scope.reserved) return { row: scope.parkedRow, dispatched: false };
  if (!deps.machineHub.sendToMachine(runner.id, event)) {
    releaseWorkerScopeLease(deps.db, row.id);
    await deps.store.updateSessionStatus({ sessionId: row.id, status: 'failed' });
    throw new HttpError(409, 'Runner is offline.');
  }
  return { row, dispatched: true };
}

async function reserveWorkerScopeAtDispatch(
  deps: OarWorkerDispatchDeps,
  input: {
    readonly sessionId: string;
    readonly projectId: string | null;
    readonly issueId?: string | null;
    readonly plannedScopes?: readonly string[];
    readonly readOnly?: boolean;
    readonly allowUnscoped?: boolean;
    readonly todoId?: string | null;
    readonly preferredMachineId: string | null;
  },
): Promise<
  | { readonly reserved: true }
  | {
      readonly reserved: false;
      readonly parkedRow: NonNullable<ReturnType<typeof sessionRow>>;
    }
> {
  if (input.projectId === null) return { reserved: true };
  const projectRow = deps.db
    .select({ repoKind: project.repoKind })
    .from(project)
    .where(and(eq(project.id, input.projectId), eq(project.teamId, deps.teamId)))
    .get();
  const isNonRepoProject =
    projectRow !== undefined &&
    projectRow.repoKind === null &&
    input.issueId === undefined &&
    input.plannedScopes === undefined;
  const readOnly = input.readOnly === true || isNonRepoProject;
  if (readOnly) return { reserved: true };

  const result = acquireWorkerScopeLease(deps.db, {
    sessionId: input.sessionId,
    teamId: deps.teamId,
    repo: input.projectId,
    ...(input.todoId !== undefined ? { todoId: input.todoId } : {}),
    ...(input.issueId !== undefined ? { issueId: input.issueId } : {}),
    ...(input.plannedScopes !== undefined ? { plannedScopes: input.plannedScopes } : {}),
    ...(input.allowUnscoped === true ? { allowUnscoped: true } : {}),
    preferredMachineId: input.preferredMachineId,
  });
  if (result.acquired) return { reserved: true };

  const now = nowMs();
  writeSessionStatus(deps.db, {
    sessionId: input.sessionId,
    status: 'parked_offline',
    updatedAt: now,
    extra: { machineId: null },
  });
  deps.logger?.warn(
    {
      event: 'worker_scope_serialized',
      sessionId: input.sessionId,
      blockerSessionId: result.conflict.blockerSessionId,
      conflictKind: result.conflict.kind,
      repo: result.conflict.repo,
    },
    'serialized colliding worker dispatch behind active scope lease',
  );
  const parkedRow = sessionRow(deps.db, input.sessionId);
  if (parkedRow === undefined) {
    throw new Error(`OAR worker session ${input.sessionId} missing after scope park`);
  }
  return { reserved: false, parkedRow };
}

function selectRunnerForUnblockedWorker(
  deps: OarWorkerDispatchDeps,
  input: {
    readonly sessionId: string;
    readonly projectId: string;
    readonly preferredMachineId: string | null;
    readonly runtime: NonNullable<ReturnType<typeof sessionRow>>['runtime'];
    readonly model?: string;
    readonly accountId?: string;
  },
) {
  const candidates = deps.db
    .select()
    .from(machine)
    .where(and(eq(machine.teamId, deps.teamId), isNull(machine.retiredAt)))
    .orderBy(asc(machine.id))
    .all();
  const ordered =
    input.preferredMachineId === null
      ? candidates
      : [
          ...candidates.filter((m) => m.id === input.preferredMachineId),
          ...candidates.filter((m) => m.id !== input.preferredMachineId),
        ];
  const proj = deps.db
    .select({ repoKind: project.repoKind, localMachineId: project.localMachineId })
    .from(project)
    .where(eq(project.id, input.projectId))
    .get();
  const linkedTodo = deps.db
    .select({ routeOverride: todo.routeOverride })
    .from(todo)
    .where(eq(todo.latestBuildId, input.sessionId))
    .get();
  for (const runner of ordered) {
    if (!runner.online || !runner.acceptsAutoDispatch) continue;
    if (!deps.machineHub.isConnected(runner.id)) continue;
    if (runnerOutOfWindow(runner.capabilities, MIN_SUPPORTED_RUNNER_PROTOCOL)) continue;
    if (
      proj?.repoKind === 'local' &&
      (proj.localMachineId !== null ? proj.localMachineId !== runner.id : runner.kind !== 'local')
    ) {
      continue;
    }
    if (
      !isRunnerEligibleForDispatch(deps, runner, {
        runtime: input.runtime,
        model: input.model,
        explicitAccountId: input.accountId,
        requiredCapabilities: linkedTodo?.routeOverride?.requiredCapabilities ?? null,
      })
    ) {
      continue;
    }
    if (
      workspaceOnRunner(deps, {
        sessionId: input.sessionId,
        projectId: input.projectId,
        runnerId: runner.id,
      }) === 'unreachable'
    ) {
      continue;
    }
    return runner;
  }
  return null;
}

export function claimAndSendParkedWorker(
  deps: OarWorkerDispatchDeps,
  input: {
    readonly row: NonNullable<ReturnType<typeof sessionRow>>;
    readonly prompt: string;
    readonly meta: NonNullable<ReturnType<OarWorkerDispatchDeps['store']['readSessionMetadata']>>;
    readonly projectId: string | null;
    readonly runner: typeof machine.$inferSelect;
  },
): 'sent' | 'taken' | 'unsent' {
  const { row, meta, runner } = input;
  const now = nowMs();
  const claimed = writeSessionStatus(deps.db, {
    sessionId: row.id,
    status: 'opening',
    allowedFromStatuses: ['parked_offline'],
    expectedMachineId: null,
    updatedAt: now,
    extra: { machineId: runner.id },
  });
  if (claimed !== 1) return 'taken';
  const accountId = meta.accountId ?? workerAccountOnRunner(deps, runner, row.runtime, meta.model);
  const event = buildOarWorkerEvent(deps, {
    sessionId: row.id,
    runtime: row.runtime,
    runEpoch: row.runEpoch,
    clientMessageId: row.dispatchClientMessageId ?? row.id,
    prompt: input.prompt,
    projectId: input.projectId,
    runner,
    ...(meta.model !== undefined ? { model: meta.model } : {}),
    ...(meta.serviceTier !== undefined ? { serviceTier: meta.serviceTier } : {}),
    ...(accountId !== undefined ? { accountId } : {}),
  });
  if (!deps.machineHub.sendToMachine(runner.id, event)) {
    writeSessionStatus(deps.db, {
      sessionId: row.id,
      status: 'parked_offline',
      expectedMachineId: runner.id,
      extra: { machineId: null },
    });
    return 'unsent';
  }
  writeTodoPhase(deps.db, {
    target: { latestBuildId: row.id, allowedFromPhases: ['queued'] },
    phase: 'building',
    phaseAt: now,
    lastRunAt: now,
    incrementVersion: false,
  });
  return 'sent';
}

export function resumeScopeUnblockedWorkers(
  deps: OarWorkerDispatchDeps,
  sessionIds: readonly string[],
): number {
  let resumed = 0;
  for (const sessionId of sessionIds) {
    const pending = readPendingScopeWait(deps.db, sessionId);
    if (pending === null) continue;
    const row = sessionRow(deps.db, sessionId);
    if (row === undefined || row.status !== 'parked_offline' || row.machineId !== null) {
      clearPendingScopeWait(deps.db, sessionId);
      continue;
    }
    const meta = deps.store.readSessionMetadata(row.id);
    if (meta === null || typeof meta.prompt !== 'string' || meta.prompt.trim() === '') {
      clearPendingScopeWait(deps.db, sessionId);
      continue;
    }
    const lease = acquireWorkerScopeLease(deps.db, {
      sessionId: row.id,
      teamId: deps.teamId,
      repo: pending.projectId,
      ...(pending.issueId !== null ? { issueId: pending.issueId } : {}),
      ...(pending.plannedScopes !== null ? { plannedScopes: pending.plannedScopes } : {}),
      preferredMachineId: pending.preferredMachineId,
    });
    if (!lease.acquired) continue;

    const runner = selectRunnerForUnblockedWorker(deps, {
      sessionId: row.id,
      projectId: pending.projectId,
      preferredMachineId: pending.preferredMachineId,
      runtime: row.runtime,
      model: meta.model,
      accountId: meta.accountId,
    });
    if (runner === null) {
      releaseWorkerScopeLease(deps.db, row.id);
      clearPendingScopeWait(deps.db, sessionId);
      continue;
    }
    const outcome = claimAndSendParkedWorker(deps, {
      row,
      prompt: meta.prompt,
      meta,
      projectId: pending.projectId,
      runner,
    });
    if (outcome !== 'sent') releaseWorkerScopeLease(deps.db, row.id);
    if (outcome !== 'unsent') clearPendingScopeWait(deps.db, sessionId);
    if (outcome !== 'sent') continue;
    resumed += 1;
  }
  return resumed;
}
