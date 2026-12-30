import { DISPATCH_REJECT_CODES, type RouteOverride, SSE_EVENT_TYPES } from '@cairn/shared';
import { and, eq, isNull } from 'drizzle-orm';
import { machine, todo } from '../../db/schema.js';
import { HttpError } from '../../lib/errors.js';
import { nowMs } from '../../lib/ids.js';
import { getTodo } from '../../runtime/tasks/todo-read.js';
import type { AppContext } from '../../system/context.js';
import { linkWorkerTodoAndWatch } from '../coordinator/oar-coordinator-mcp-todo-link.js';
import { inheritTodoRequestState } from './dispatch-request-lineage.js';
import { dispatchOarWorker, isRunnerEligibleForDispatch } from './oar-worker-dispatch.js';
import { oarStreamStoreOf, oarWorkerDispatchOf } from './oar-worker-dispatch-context.js';

const inFlightDeferredClaimsByDb = new WeakMap<object, Set<string>>();

function inFlightClaimsFor(db: object): Set<string> {
  let set = inFlightDeferredClaimsByDb.get(db);
  if (set === undefined) {
    set = new Set<string>();
    inFlightDeferredClaimsByDb.set(db, set);
  }
  return set;
}

function isRunnerMemoryLowError(err: unknown): boolean {
  return (
    err instanceof HttpError &&
    err.status === 409 &&
    (err.reason === DISPATCH_REJECT_CODES.runnerMemoryLow ||
      err.fields?.code === DISPATCH_REJECT_CODES.runnerMemoryLow)
  );
}

function stripDeferredStart(routeOverride: RouteOverride | null): RouteOverride | null {
  if (routeOverride === null || routeOverride.deferredStart === undefined) return routeOverride;
  const { deferredStart: _removed, ...rest } = routeOverride;
  return Object.keys(rest).length > 0 ? rest : null;
}

function sortDeferredCandidates<T extends typeof todo.$inferSelect>(rows: T[]): T[] {
  return rows.sort((a, b) => {
    const aAt = a.routeOverride?.deferredStart?.requestedAt ?? 0;
    const bAt = b.routeOverride?.deferredStart?.requestedAt ?? 0;
    if (aAt !== bAt) return aAt - bAt;
    if (a.seqNum !== b.seqNum) return a.seqNum - b.seqNum;
    return a.id.localeCompare(b.id);
  });
}

async function launchDeferredCandidates(
  ctx: AppContext,
  teamId: string,
  candidates: ReadonlyArray<typeof todo.$inferSelect>,
  opts: {
    readonly fallbackMachineId?: string;
    readonly convertToMemoryDeferredOnLowMemory: boolean;
  },
): Promise<number> {
  if (candidates.length === 0) return 0;
  const store = oarStreamStoreOf(ctx);
  const dispatchDeps = oarWorkerDispatchOf({ ...ctx, team: { id: teamId } });
  const inFlightDeferredTodoClaims = inFlightClaimsFor(ctx.db);
  let resumed = 0;

  for (const row of candidates) {
    if (inFlightDeferredTodoClaims.has(row.id)) continue;
    inFlightDeferredTodoClaims.add(row.id);
    try {
      const claimed = ctx.db
        .update(todo)
        .set({ v: row.v + 1 })
        .where(
          and(
            eq(todo.id, row.id),
            eq(todo.teamId, teamId),
            eq(todo.v, row.v),
            isNull(todo.latestBuildId),
            eq(todo.phase, 'todo'),
            isNull(todo.archivedAt),
          ),
        )
        .run();
      if (claimed.changes !== 1) continue;

      const deferred = row.routeOverride?.deferredStart;
      const savedModel = row.routeOverride?.model;
      const requiredCapabilities = row.routeOverride?.requiredCapabilities;
      const resolved = inheritTodoRequestState({ db: ctx.db, store, teamId }, row, {
        turnOrigin: { turnOrigin: row.turnOrigin ?? 'typed' },
      });
      const targetMachineId = row.routeOverride?.machineId ?? opts.fallbackMachineId;

      let dispatched: Awaited<ReturnType<typeof dispatchOarWorker>>;
      try {
        dispatched = await dispatchOarWorker(dispatchDeps, {
          prompt: resolved.workerPrompt,
          parentChiefThreadId: deferred?.threadId ?? null,
          title: row.title,
          ...(row.projectId !== null ? { projectId: row.projectId } : {}),
          ...(targetMachineId !== undefined ? { machineId: targetMachineId } : {}),
          ...(deferred?.accountId !== undefined ? { accountId: deferred.accountId } : {}),
          ...(savedModel !== undefined ? { routeOverrideModel: savedModel } : {}),
          ...(savedModel?.thinkingLevel != null
            ? { overrideEffort: savedModel.thinkingLevel }
            : {}),
          ...(requiredCapabilities !== undefined ? { requiredCapabilities } : {}),
          grantPromptAttachments: false,
          ...(resolved.ownerAttachmentTexts.length > 0
            ? { grantAttachmentTexts: [...resolved.ownerAttachmentTexts] }
            : {}),
          ...(resolved.inheritedAttachmentIds.length > 0
            ? { grantAttachmentIds: resolved.inheritedAttachmentIds }
            : {}),
        });
      } catch (err) {
        if (isRunnerMemoryLowError(err)) {
          if (opts.convertToMemoryDeferredOnLowMemory) {
            const fresh = ctx.db
              .select()
              .from(todo)
              .where(
                and(
                  eq(todo.id, row.id),
                  eq(todo.teamId, teamId),
                  isNull(todo.latestBuildId),
                  eq(todo.phase, 'todo'),
                  isNull(todo.archivedAt),
                ),
              )
              .get();
            if (fresh !== undefined) {
              const nextRoute: RouteOverride = {
                ...(fresh.routeOverride ?? {}),
                deferredStart: {
                  reason: 'runner_memory_low',
                  message: err instanceof Error ? err.message : 'Runner memory critically low',
                  requestedAt: nowMs(),
                  ...(deferred?.threadId !== undefined ? { threadId: deferred.threadId } : {}),
                  ...(deferred?.accountId !== undefined ? { accountId: deferred.accountId } : {}),
                },
              };
              ctx.db
                .update(todo)
                .set({ routeOverride: nextRoute, v: fresh.v + 1 })
                .where(and(eq(todo.id, fresh.id), eq(todo.v, fresh.v)))
                .run();
              const preserved = getTodo({ db: ctx.db, user: ctx.user }, fresh.id);
              if (preserved) ctx.hub.publishTodoDoc(teamId, preserved);
            }
            continue;
          }
          break;
        }
        ctx.logger?.warn(
          { err, todoId: row.id, machineId: targetMachineId },
          'failed to auto-start deferred todo; preserving todo in Up next',
        );
        const fresh = ctx.db
          .select()
          .from(todo)
          .where(
            and(
              eq(todo.id, row.id),
              eq(todo.teamId, teamId),
              isNull(todo.latestBuildId),
              eq(todo.phase, 'todo'),
              isNull(todo.archivedAt),
            ),
          )
          .get();
        if (fresh !== undefined) {
          ctx.db
            .update(todo)
            .set({ routeOverride: stripDeferredStart(fresh.routeOverride), v: fresh.v + 1 })
            .where(and(eq(todo.id, fresh.id), eq(todo.v, fresh.v)))
            .run();
          const preserved = getTodo({ db: ctx.db, user: ctx.user }, fresh.id);
          if (preserved) ctx.hub.publishTodoDoc(teamId, preserved);
        }
        continue;
      }

      linkWorkerTodoAndWatch(
        {
          db: ctx.db,
          store,
          machineHub: ctx.machineHub,
          secretBox: ctx.secretBox,
          githubAppIdentity: ctx.githubAppIdentity,
          convHub: ctx.convHub,
          hub: ctx.hub,
          user: ctx.user,
          dataDir: ctx.dataDir,
          homeDir: ctx.homeDir,
          skillsDir: ctx.skillsDir,
          teamId,
          sessionId: `deferred-resume-${row.id}`,
          threadId: deferred?.threadId ?? null,
          projectId: row.projectId,
          attachmentsDir: ctx.attachmentsDir,
          reposDir: ctx.reposDir,
          logger: ctx.logger,
        },
        {
          workerSessionId: dispatched.workerSessionId,
          prompt: resolved.storedPrompt,
          title: row.title,
          projectId: row.projectId,
          parked: dispatched.status === 'parked_offline' || dispatched.status === 'rate_limited',
          origin: resolved.origin,
          targetTodoId: row.id,
          mode: row.mode,
        },
      );
      resumed += 1;
    } finally {
      inFlightDeferredTodoClaims.delete(row.id);
    }
  }

  if (resumed > 0) {
    ctx.hub.publish(teamId, () => ({ type: SSE_EVENT_TYPES.sessionUpdated }));
  }
  return resumed;
}

export async function resumeMemoryDeferredTodosForMachine(
  ctx: AppContext,
  teamId: string,
  machineId: string,
): Promise<number> {
  const runner = ctx.db
    .select()
    .from(machine)
    .where(and(eq(machine.id, machineId), eq(machine.teamId, teamId), isNull(machine.retiredAt)))
    .get();
  if (!runner) return 0;
  if (!isRunnerEligibleForDispatch({ db: ctx.db, machineHub: ctx.machineHub, teamId }, runner)) {
    return 0;
  }

  const candidates = sortDeferredCandidates(
    ctx.db
      .select()
      .from(todo)
      .where(
        and(
          eq(todo.teamId, teamId),
          eq(todo.phase, 'todo'),
          isNull(todo.latestBuildId),
          isNull(todo.archivedAt),
        ),
      )
      .all()
      .filter((row) => {
        if (row.routeOverride?.deferredStart?.reason !== 'runner_memory_low') return false;
        const pinnedMachineId = row.routeOverride.machineId;
        if (pinnedMachineId !== undefined) return pinnedMachineId === machineId;
        return runner.acceptsAutoDispatch !== false;
      }),
  );

  return launchDeferredCandidates(ctx, teamId, candidates, {
    fallbackMachineId: machineId,
    convertToMemoryDeferredOnLowMemory: false,
  });
}

export async function resumePrerequisiteDeferredTodos(
  ctx: AppContext,
  teamId: string,
  completedTodoId: string,
): Promise<number> {
  const candidates = sortDeferredCandidates(
    ctx.db
      .select()
      .from(todo)
      .where(
        and(
          eq(todo.teamId, teamId),
          eq(todo.phase, 'todo'),
          isNull(todo.latestBuildId),
          isNull(todo.archivedAt),
        ),
      )
      .all()
      .filter(
        (row) =>
          row.routeOverride?.deferredStart?.reason === 'prerequisite_todo' &&
          row.routeOverride.deferredStart.afterTodoId === completedTodoId,
      ),
  );

  return launchDeferredCandidates(ctx, teamId, candidates, {
    convertToMemoryDeferredOnLowMemory: true,
  });
}
