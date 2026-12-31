import {
  CHIEF_NOTICE_KIND,
  type ChiefNoticeContent,
  DISPATCH_REJECT_CODES,
  type RouteOverride,
  SSE_EVENT_TYPES,
} from '@cairn/shared';
import { and, eq, isNull } from 'drizzle-orm';
import { machine, todo } from '../../db/schema.js';
import { HttpError } from '../../lib/errors.js';
import { newRecordId, nowMs } from '../../lib/ids.js';
import { getTodo } from '../../runtime/tasks/todo-read.js';
import type { AppContext } from '../../system/context.js';
import { insertChiefMessageOnce } from '../coordinator/coordinator-store.js';
import { linkWorkerTodoAndWatch } from '../coordinator/oar-coordinator-mcp-todo-link.js';
import { inheritTodoRequestState } from './dispatch-request-lineage.js';
import { dispatchOarWorker, isRunnerEligibleForDispatch } from './oar-worker-dispatch.js';
import { oarStreamStoreOf, oarWorkerDispatchOf } from './oar-worker-dispatch-context.js';

type TodoRow = typeof todo.$inferSelect;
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

function sortDeferredCandidates(rows: TodoRow[]): TodoRow[] {
  return rows.sort((a, b) => {
    const aAt = a.routeOverride?.deferredStart?.requestedAt ?? 0;
    const bAt = b.routeOverride?.deferredStart?.requestedAt ?? 0;
    if (aAt !== bAt) return aAt - bAt;
    if (a.seqNum !== b.seqNum) return a.seqNum - b.seqNum;
    return a.id.localeCompare(b.id);
  });
}

function updatePendingDeferredOverride(
  ctx: AppContext,
  teamId: string,
  todoId: string,
  nextOverride: (current: RouteOverride | null) => RouteOverride | null,
): void {
  const fresh = ctx.db
    .select()
    .from(todo)
    .where(
      and(
        eq(todo.id, todoId),
        eq(todo.teamId, teamId),
        isNull(todo.latestBuildId),
        eq(todo.phase, 'todo'),
        isNull(todo.archivedAt),
      ),
    )
    .get();
  if (fresh === undefined) return;
  ctx.db
    .update(todo)
    .set({ routeOverride: nextOverride(fresh.routeOverride), v: fresh.v + 1 })
    .where(and(eq(todo.id, fresh.id), eq(todo.v, fresh.v)))
    .run();
  const preserved = getTodo({ db: ctx.db, user: ctx.user }, fresh.id);
  if (preserved) ctx.hub.publishTodoDoc(teamId, preserved);
}

async function launchDeferredCandidates(
  ctx: AppContext,
  teamId: string,
  candidates: readonly TodoRow[],
  options: {
    readonly fallbackMachineId?: string | undefined;
    readonly onMemoryLow: 'stop' | 'transition_to_memory_deferred';
    readonly reconnectMachine?: { readonly id: string; readonly name: string } | undefined;
  },
): Promise<number> {
  if (candidates.length === 0) return 0;
  const store = oarStreamStoreOf(ctx);
  const dispatchDeps = oarWorkerDispatchOf({ ...ctx, team: { id: teamId } });
  const inFlightDeferredTodoClaims = inFlightClaimsFor(ctx.db);
  const offlineResumedByThread = new Map<string, Array<{ seqNum: number; title: string }>>();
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
      const targetMachineId = row.routeOverride?.machineId ?? options.fallbackMachineId;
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
          if (options.onMemoryLow === 'stop') break;
          const nextDeferred: NonNullable<RouteOverride['deferredStart']> = {
            reason: 'runner_memory_low',
            message:
              err instanceof Error && err.message.trim() !== ''
                ? err.message.slice(0, 500)
                : 'Runner memory low; deferred for auto-start on recovery.',
            requestedAt: nowMs(),
            ...(deferred?.threadId !== undefined ? { threadId: deferred.threadId } : {}),
            ...(deferred?.accountId !== undefined ? { accountId: deferred.accountId } : {}),
          };
          updatePendingDeferredOverride(ctx, teamId, row.id, (cur) => ({
            ...(cur ?? {}),
            deferredStart: nextDeferred,
          }));
          continue;
        }
        ctx.logger?.warn(
          { err, todoId: row.id, machineId: targetMachineId },
          'failed to auto-start deferred todo; preserving todo in Up next',
        );
        updatePendingDeferredOverride(ctx, teamId, row.id, stripDeferredStart);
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
      const afterLink = ctx.db
        .select({ v: todo.v, routeOverride: todo.routeOverride })
        .from(todo)
        .where(eq(todo.id, row.id))
        .get();
      if (afterLink?.routeOverride?.deferredStart !== undefined) {
        ctx.db
          .update(todo)
          .set({
            routeOverride: stripDeferredStart(afterLink.routeOverride),
            v: afterLink.v + 1,
          })
          .where(and(eq(todo.id, row.id), eq(todo.v, afterLink.v)))
          .run();
      }
      if (deferred?.reason === 'runner_offline' && deferred.threadId) {
        const list = offlineResumedByThread.get(deferred.threadId) ?? [];
        list.push({ seqNum: row.seqNum, title: row.title });
        offlineResumedByThread.set(deferred.threadId, list);
      }
      resumed += 1;
    } finally {
      inFlightDeferredTodoClaims.delete(row.id);
    }
  }
  if (options.reconnectMachine !== undefined) {
    for (const [threadId, items] of offlineResumedByThread.entries()) {
      const summary = items.map((item) => `#${item.seqNum} ${item.title}`).join('、');
      const message = `已自动拉起等待 ${options.reconnectMachine.name} 的任务：${summary}`;
      const stored = insertChiefMessageOnce(ctx.db, {
        id: `notice-offline-resume-${newRecordId()}`,
        threadId,
        role: 'system',
        content: JSON.stringify({
          kind: CHIEF_NOTICE_KIND,
          message,
          provenance: `machine_reconnect:${options.reconnectMachine.id}`,
        } satisfies ChiefNoticeContent),
        createdAt: nowMs(),
      });
      if (stored !== null) {
        ctx.convHub?.publishMessage(threadId, stored);
      }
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
        const reason = row.routeOverride?.deferredStart?.reason;
        if (reason !== 'runner_memory_low' && reason !== 'runner_offline') return false;
        const pinnedMachineId = row.routeOverride?.machineId;
        if (reason === 'runner_offline') return pinnedMachineId === machineId;
        if (pinnedMachineId !== undefined) return pinnedMachineId === machineId;
        return runner.acceptsAutoDispatch !== false;
      }),
  );
  return launchDeferredCandidates(ctx, teamId, candidates, {
    fallbackMachineId: machineId,
    onMemoryLow: 'stop',
    reconnectMachine: { id: runner.id, name: runner.name },
  });
}

export async function resumePrerequisiteDeferredTodos(
  ctx: AppContext,
  teamId: string,
  completedTaskId: string,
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
          row.routeOverride?.deferredStart?.reason === 'prerequisite_task' &&
          row.routeOverride.deferredStart.afterTaskId === completedTaskId,
      ),
  );
  return launchDeferredCandidates(ctx, teamId, candidates, {
    onMemoryLow: 'transition_to_memory_deferred',
  });
}
