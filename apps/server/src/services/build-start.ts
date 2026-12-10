import type { BuildRecord, TaskRequest, TriggerSource } from '@cairn/shared';
import { isRegisteredMachine, type RouteOverride } from '@cairn/shared';
import { and, eq, isNull } from 'drizzle-orm';
import { build, machine, project, schedule } from '../db/schema.js';
import { HttpError, NotFoundError, taskArchived } from '../lib/errors.js';
import { newRecordId, newUuidv7, nowMs } from '../lib/ids.js';
import { type BuildDeps, publishBuild } from './build-core.js';
import { enqueueStep } from './build-step-enqueue.js';
import { recordEffectKindOutcome } from './external-effects.js';
import { withPublishFencedTransaction } from './machine-deps.js';
import { teamDefaultMachineId } from './machine-routing.js';
import { assertPhaseTransition } from './phase.js';
import { assertAutomaticRetryAllowed } from './retry-parking.js';
import { carriedRetryStreak, nextRetryAttempt } from './retry-policy.js';
import { profileForStep } from './routing-rules.js';
import { assertSplitProposalExecutable } from './split-proposal.js';
import { childrenOfTodo, getTodo, setTodoPhase } from './todos.js';
import { insertMessageRow } from './transcript.js';

function namedMachineForStart(
  deps: BuildDeps,
  todoRecord: {
    teamId: string;
    projectId?: string;
    routeOverride?: RouteOverride | null;
    request?: TaskRequest | null;
  },
  routeOverride: RouteOverride | undefined,
): { machineId: string; pin: boolean } | null {
  const profile = profileForStep(deps.db, todoRecord, 'session');
  const named =
    routeOverride?.machineId ?? todoRecord.routeOverride?.machineId ?? profile?.machineId ?? null;
  if (named !== null) return { machineId: named, pin: false };
  if (
    (routeOverride?.requiredCapabilities?.os ?? profile?.requiredCapabilities?.os) !== undefined
  ) {
    return null;
  }
  if (teamDefaultMachineId(deps.db, todoRecord.teamId) !== null) return null;
  const registered = deps.db
    .select({
      id: machine.id,
      online: machine.online,
      kind: machine.kind,
      lastSeenAt: machine.lastSeenAt,
    })
    .from(machine)
    .where(and(eq(machine.teamId, todoRecord.teamId), isNull(machine.retiredAt)))
    .all()
    .filter(isRegisteredMachine);
  const online = registered.filter((row) => row.online);
  const onlyOnline = online[0];
  if (online.length === 1 && onlyOnline !== undefined)
    return { machineId: onlyOnline.id, pin: true };
  const onlyRegistered = registered[0];
  if (registered.length === 1 && onlyRegistered !== undefined) {
    return { machineId: onlyRegistered.id, pin: true };
  }
  return null;
}

export function startBuilds(
  deps: BuildDeps,
  input: {
    projectId: string;
    todoIds: string[];
    routeOverride?: RouteOverride;
    triggerSource?: TriggerSource;
    scheduledBy?: string;
    prompt?: string;
    withPlan?: boolean;
    schedule?: {
      id: string;
      expected: number | null;
      at: number;
      next: number | null;
      triggered: boolean;
      cancelConfirmBuildId?: string;
    };
  },
): BuildRecord[] {
  const triggerSource = input.triggerSource ?? 'user';
  const projectRow = deps.db.select().from(project).where(eq(project.id, input.projectId)).get();
  for (const todoId of input.todoIds) {
    const todoRecord = getTodo(deps, todoId);
    if (!todoRecord || todoRecord.projectId !== input.projectId) {
      throw new NotFoundError(`todo ${todoId}`);
    }
    if (projectRow?.teamId !== todoRecord.teamId) {
      throw new NotFoundError(`project ${input.projectId}`);
    }
    const overrideMachine = input.routeOverride?.machineId;
    if (overrideMachine !== undefined) {
      const owned = deps.db
        .select({
          id: machine.id,
          kind: machine.kind,
          online: machine.online,
          lastSeenAt: machine.lastSeenAt,
        })
        .from(machine)
        .where(
          and(
            eq(machine.id, overrideMachine),
            eq(machine.teamId, todoRecord.teamId),
            isNull(machine.retiredAt),
          ),
        )
        .get();
      if (owned === undefined || !isRegisteredMachine(owned)) {
        throw new NotFoundError(`machine ${overrideMachine}`);
      }
    }
    const previous =
      todoRecord.latestBuildId === null
        ? undefined
        : deps.db
            .select({ errorMessage: build.errorMessage })
            .from(build)
            .where(eq(build.id, todoRecord.latestBuildId))
            .get();
    if (todoRecord.archivedAt != null) throw taskArchived();
    if (triggerSource !== 'user') assertAutomaticRetryAllowed(deps, todoId);
    assertSplitProposalExecutable(previous?.errorMessage ?? null);
  }
  const created: BuildRecord[] = [];
  for (const todoId of input.todoIds) {
    const todoRecord = getTodo(deps, todoId);
    if (!todoRecord) throw new NotFoundError(`todo ${todoId}`);
    assertPhaseTransition(todoRecord.phase, 'queued');
    const named = namedMachineForStart(deps, todoRecord, input.routeOverride);
    const chosenModel = todoRecord.routeOverride?.model;
    const routeOverride =
      input.routeOverride === undefined
        ? named?.pin === true
          ? {
              ...(chosenModel !== undefined ? { model: chosenModel } : {}),
              machineId: named.machineId,
            }
          : undefined
        : {
            ...(chosenModel !== undefined ? { model: chosenModel } : {}),
            ...input.routeOverride,
            ...(input.routeOverride.machineId === undefined && named !== null
              ? { machineId: named.machineId }
              : {}),
          };
    const id = newUuidv7();
    const createdAt = nowMs();
    const previousBuild =
      triggerSource !== 'user' && todoRecord.phase === 'failed' && todoRecord.latestBuildId !== null
        ? deps.db.select().from(build).where(eq(build.id, todoRecord.latestBuildId)).get()
        : undefined;
    const retryAttempt = nextRetryAttempt(
      previousBuild?.retryAttempt ?? 0,
      previousBuild !== undefined,
    );
    const retryStreak = carriedRetryStreak(previousBuild, previousBuild !== undefined);
    const createdRow = withPublishFencedTransaction(deps, (fencedDeps) => {
      const scheduledStepId = input.schedule !== undefined ? newRecordId() : undefined;
      if (input.schedule !== undefined && scheduledStepId !== undefined) {
        const wake = input.schedule;
        const marked = fencedDeps.db
          .update(schedule)
          .set({
            lastRunAt: wake.at,
            lastRunStatus: 'started',
            lastRunError: null,
            retryNotBefore: null,
            lastRunStepId: scheduledStepId,
            nextRunAt: wake.next,
          })
          .where(
            and(
              eq(schedule.id, wake.id),
              eq(schedule.enabled, true),
              wake.expected === null
                ? isNull(schedule.nextRunAt)
                : eq(schedule.nextRunAt, wake.expected),
            ),
          )
          .run().changes;
        if (marked === 0) {
          if (!wake.triggered) {
            throw new HttpError(409, 'Scheduled wake is no longer due');
          }
          const queued = fencedDeps.db
            .update(schedule)
            .set({
              lastRunAt: wake.at,
              lastRunStatus: 'started',
              lastRunError: null,
              retryNotBefore: null,
              lastRunStepId: scheduledStepId,
            })
            .where(and(eq(schedule.id, wake.id), eq(schedule.enabled, true)))
            .run().changes;
          if (queued === 0) throw new HttpError(409, 'Scheduled wake is no longer due');
        }
        if (wake.cancelConfirmBuildId !== undefined) {
          fencedDeps.db
            .update(build)
            .set({ errorMessage: 'Cancelled' })
            .where(eq(build.id, wake.cancelConfirmBuildId))
            .run();
          const cancelled = fencedDeps.db
            .select()
            .from(build)
            .where(eq(build.id, wake.cancelConfirmBuildId))
            .get();
          if (cancelled) publishBuild(fencedDeps, cancelled);
        }
      }
      const usePlan = input.withPlan === true && todoRecord.output === 'code';
      fencedDeps.db
        .insert(build)
        .values({
          id,
          todoId,
          withPlan: usePlan,
          prevPhase: todoRecord.phase,
          triggerSource,
          retryAttempt,
          ...retryStreak,
          retryClass: null,
          retryNextAt: null,
          retryParkReason: null,
          scheduledBy: input.scheduledBy ?? null,
          planDocId: null,
          errorMessage: null,
          failureCode: null,
          failureDetail: null,
          prUrl: null,
          prNumber: null,
          changes: null,
          diffHash: null,
          createdAt,
        })
        .run();
      const stepPrompt = input.prompt || undefined;
      const afterCommit: (() => void)[] = [];
      const scheduledStep = enqueueStep(
        fencedDeps,
        id,
        usePlan ? 'plan' : 'session',
        todoRecord.teamId,
        stepPrompt,
        undefined,
        undefined,
        { kind: 'first-task' },
        afterCommit,
        scheduledStepId,
      );
      if (input.schedule !== undefined) {
        const wake = input.schedule;
        insertMessageRow(fencedDeps, id, {
          id: `schedule-wake-${scheduledStep.id}`,
          role: 'system',
          content: JSON.stringify({ kind: 'schedule-wake', stepId: scheduledStep.id }),
          createdAt: wake.at,
        });
      }
      setTodoPhase(fencedDeps, todoId, 'queued', {
        ...(routeOverride !== undefined ? { routeOverride } : {}),
        latestBuildId: id,
        lastRunAt: createdAt,
      });
      const row = fencedDeps.db.select().from(build).where(eq(build.id, id)).get();
      if (!row) throw new Error('build missing after insert');
      const published = publishBuild(fencedDeps, row);
      for (const fn of afterCommit) fn();
      return published;
    });
    created.push(createdRow);
  }
  return created;
}

export function dispatchSplitChildren(deps: BuildDeps, parentId: string): number {
  let dispatched = 0;
  for (const child of childrenOfTodo(deps.db, parentId).filter((c) => c.phase === 'todo')) {
    try {
      startBuilds(deps, {
        projectId: child.projectId,
        todoIds: [child.id],
        triggerSource: 'chief',
      });
      recordEffectKindOutcome(deps.db, 'split-child-dispatch', true);
      dispatched += 1;
    } catch (error) {
      const failures = recordEffectKindOutcome(deps.db, 'split-child-dispatch', false);
      console.warn('Split child not dispatched', {
        kind: 'split-child-dispatch',
        parentId,
        childId: child.id,
        failures,
        error: error instanceof Error ? error.message : String(error),
      });
    }
  }
  return dispatched;
}
