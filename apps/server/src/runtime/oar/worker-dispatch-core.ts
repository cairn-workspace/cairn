import { createHash } from 'node:crypto';
import { isWorkspaceTaskRole } from '@cairn/oar-runtime';
import {
  accountVendorOfHarnessRuntime,
  canonicalHarnessWireModel,
  DISPATCH_REJECT_CODES,
  isFastModeServiceTier,
  MIN_SUPPORTED_RUNNER_PROTOCOL,
  type OarWorkerDispatchResponse,
  oarWorkerDispatchResponseSchema,
  type RequiredCapabilities,
  runnerOutOfWindow,
} from '@cairn/shared';
import { and, asc, eq, inArray, isNull, or, sql } from 'drizzle-orm';
import { machine, project, session, todo } from '../../db/schema.js';
import { HttpError, notFound } from '../../lib/errors.js';
import { nowMs } from '../../lib/ids.js';
import { acquireAccountDispatchReservation } from '../../machines/account-pool-routing.js';
import { schedulePreParkAntigravityQuotaProbe } from '../../machines/machine-account-quota-ensure-fresh.js';
import { coalesceClientMessage } from '../../runtime/conversations/client-message.js';
import type { OarWorkerDispatchDeps } from './oar-worker-dispatch-deps.js';
import { writeSessionStatus } from './session-writers.js';

import {
  buildOarWorkerEvent,
  buildOarWorkerEventPlan,
  grantWorkerAttachments,
  preserveContinuationPrompt,
  resolveLocalProjectDispatchTarget,
  workspaceOnRunner,
} from './worker-dispatch-event-plan.js';
import {
  emitFollowupEpochRestartUserEcho,
  resolveFollowupEpochRestartInTransaction,
} from './worker-dispatch-followup-store.js';
import {
  type MeteredDispatchPlan,
  resolveWorkerRouteCandidates,
  type WorkerRouteCandidate,
} from './worker-dispatch-routing.js';
import {
  isRunnerEligibleForDispatch,
  MACHINE_HOLDING_SESSION_STATUSES,
  type OarWorkerDispatchInput,
  providerKeyOf,
  sessionRow,
  teamWideProviderQuotaCooldownUntil,
  workerAccountOnRunner,
  workerDispatchRunner,
} from './worker-dispatch-runner-selection.js';
import {
  claimAndSendParkedWorker,
  dispatchOrParkWithScopeLease,
  isSessionWaitingOnScopeLease,
} from './worker-scope-dispatch.js';

export type WorkerModelFallback = NonNullable<OarWorkerDispatchResponse['modelFallback']>;

type DispatchTarget = Awaited<ReturnType<typeof resolveLocalProjectDispatchTarget>>;

const UNAVAILABLE_DISPATCH_REASONS: ReadonlySet<string> = new Set([
  DISPATCH_REJECT_CODES.noSignedInRunner,
  DISPATCH_REJECT_CODES.runtimeUnsupported,
]);

function unavailableForRoute(error: unknown): boolean {
  return (
    error instanceof HttpError &&
    error.reason !== undefined &&
    UNAVAILABLE_DISPATCH_REASONS.has(error.reason)
  );
}

async function selectWorkerDispatchRoute(
  deps: Pick<OarWorkerDispatchDeps, 'db' | 'store' | 'machineHub' | 'teamId'>,
  candidates: readonly WorkerRouteCandidate[],
  input: {
    projectId: string | null;
    requestedMachineId: string | undefined;
    explicitAccountId?: string | undefined;
    requiredCapabilities?: RequiredCapabilities | null | undefined;
  },
): Promise<{
  route: WorkerRouteCandidate;
  target: DispatchTarget;
  modelFallback?: WorkerModelFallback;
}> {
  const first = candidates[0];
  if (first === undefined) throw new Error('worker routing produced no candidate');
  const attempt = async (route: WorkerRouteCandidate): Promise<DispatchTarget> => {
    const guardPrePark = (target: DispatchTarget): DispatchTarget => {
      if (
        target.rateLimited !== undefined &&
        input.explicitAccountId === undefined &&
        accountVendorOfHarnessRuntime(route.runtime) === 'antigravity'
      ) {
        try {
          schedulePreParkAntigravityQuotaProbe(deps, {
            teamId: deps.teamId,
            ...(route.model !== undefined ? { model: route.model } : {}),
          });
        } catch {
          // Narrow probe is advisory only; dispatch must return its original rate-limited result.
        }
      }
      return target;
    };
    if (input.explicitAccountId === undefined) {
      const providerKey = providerKeyOf(route.runtime, route.model);
      const cooldownUntil = teamWideProviderQuotaCooldownUntil(
        deps.db,
        deps.teamId,
        providerKey,
        nowMs(),
        route.runtime,
      );
      if (cooldownUntil !== null) {
        return guardPrePark({
          runner: null,
          rateLimited: {
            vendor: accountVendorOfHarnessRuntime(route.runtime),
            limitedUntil: cooldownUntil,
          },
        });
      }
    }
    return guardPrePark(
      await resolveLocalProjectDispatchTarget(deps, {
        ...input,
        runtime: route.runtime,
        model: route.model,
      }),
    );
  };
  const movable = candidates.length > 1 && candidates.every((c) => c.source === 'top_models');
  if (!movable) return { route: first, target: await attempt(first) };
  let firstReason: WorkerModelFallback['reason'] | undefined;
  let firstOutcome: { target: DispatchTarget } | { error: unknown } | undefined;
  for (const route of candidates) {
    let target: DispatchTarget;
    try {
      target = await attempt(route);
    } catch (error) {
      if (!unavailableForRoute(error)) throw error;
      firstReason ??= 'unavailable';
      firstOutcome ??= { error };
      continue;
    }
    if (target.rateLimited !== undefined) {
      firstReason ??= 'rate_limited';
      firstOutcome ??= { target };
      continue;
    }
    if (route === first || firstReason === undefined) return { route, target };
    return {
      route,
      target,
      modelFallback: {
        from: first.ref ?? first.runtime,
        to: route.ref ?? route.runtime,
        reason: firstReason,
      },
    };
  }
  if (firstOutcome !== undefined && 'error' in firstOutcome) throw firstOutcome.error;
  return { route: first, target: firstOutcome?.target ?? (await attempt(first)) };
}

const DETERMINISTIC_DISPATCH_ERROR_PATTERNS: readonly RegExp[] = [
  /invalid\s+params/i,
  /session\/set_config_option/i,
  /unknown\s+(?:or\s+invalid\s+)?model/i,
  /(?:unsupported|invalid)\s+model/i,
  /model\s+[^\n]{1,120}\s+not\s+found/i,
  /validation\s+(?:error|failed)/i,
  /invalid_request_error|invalid\s+argument/i,
  /error\s+-32602/i,
];

const DETERMINISTIC_CIRCUIT_BREAKER_WINDOW_MS = 5 * 60_000;
const ACTIVE_DISPATCH_DEDUP_WINDOW_MS = 2 * 60_000;
const ACTIVE_DEDUP_STATUSES: readonly string[] = [
  'opening',
  'active',
  'queued',
  'starting',
  'running',
];

interface DeterministicFailureEntry {
  readonly teamId: string;
  readonly sessionId: string;
  readonly error: string;
  readonly recordedAt: number;
  readonly count: number;
}

interface ActiveDispatchEntry {
  readonly teamId: string;
  readonly sessionId: string;
  readonly recordedAt: number;
}

interface DispatchGuardStore {
  readonly deterministicFailureBreaker: Map<string, DeterministicFailureEntry>;
  readonly activeDispatchIndex: Map<string, ActiveDispatchEntry>;
}

const dispatchGuardStores = new WeakMap<object, DispatchGuardStore>();

function dispatchGuardStoreOf(db: object): DispatchGuardStore {
  let store = dispatchGuardStores.get(db);
  if (store === undefined) {
    store = {
      deterministicFailureBreaker: new Map<string, DeterministicFailureEntry>(),
      activeDispatchIndex: new Map<string, ActiveDispatchEntry>(),
    };
    dispatchGuardStores.set(db, store);
  }
  return store;
}

export function isDeterministicDispatchError(errorText: string): boolean {
  const trimmed = errorText.trim();
  if (!trimmed) return false;
  return DETERMINISTIC_DISPATCH_ERROR_PATTERNS.some((re) => re.test(trimmed));
}

function normalizePromptForDedup(prompt: string): string {
  return prompt.trim().replace(/\s+/g, ' ');
}

function dispatchFingerprint(input: {
  teamId: string;
  parentChiefThreadId: string | null | undefined;
  projectId: string | null | undefined;
  runtime: string;
  model: string | undefined;
  prompt: string;
}): string {
  return createHash('sha256')
    .update(
      JSON.stringify([
        input.teamId,
        input.parentChiefThreadId ?? null,
        input.projectId ?? null,
        input.runtime,
        input.model ?? null,
        normalizePromptForDedup(input.prompt),
      ]),
    )
    .digest('hex');
}

function activeDispatchDedupFingerprint(input: {
  teamId: string;
  parentChiefThreadId: string | null | undefined;
  projectId: string | null | undefined;
  runtime: string;
  model: string | undefined;
  prompt: string;
  title?: string | undefined;
}): string {
  return createHash('sha256')
    .update(
      JSON.stringify([dispatchFingerprint(input), normalizePromptForDedup(input.title ?? '')]),
    )
    .digest('hex');
}

export function recordDeterministicDispatchFailure(input: {
  db: object;
  teamId: string;
  sessionId: string;
  parentChiefThreadId: string | null | undefined;
  projectId: string | null | undefined;
  runtime: string;
  model?: string | undefined;
  prompt: string;
  error: string;
  now?: number;
}): void {
  if (!isDeterministicDispatchError(input.error)) return;
  const store = dispatchGuardStoreOf(input.db);
  const key = dispatchFingerprint({
    teamId: input.teamId,
    parentChiefThreadId: input.parentChiefThreadId,
    projectId: input.projectId,
    runtime: input.runtime,
    model: input.model,
    prompt: input.prompt,
  });
  const recordedAt = input.now ?? nowMs();
  const prev = store.deterministicFailureBreaker.get(key);
  store.deterministicFailureBreaker.set(key, {
    teamId: input.teamId,
    sessionId: input.sessionId,
    error: input.error.trim().slice(0, 400),
    recordedAt,
    count: (prev?.count ?? 0) + 1,
  });
  store.activeDispatchIndex.delete(key);
}

export async function dispatchOarWorker<T extends OarWorkerDispatchInput>(
  deps: OarWorkerDispatchDeps,
  body: T,
) {
  let dispatchedFallback: WorkerModelFallback | undefined;
  const dispatch = await coalesceClientMessage(
    deps.db,
    `oar-worker-dispatch:${deps.teamId}`,
    body.clientMessageId,
    async () => {
      const dispatchRole = 'worker' as const;
      const existing =
        body.clientMessageId === undefined
          ? undefined
          : deps.store.sessionByDispatchClientMessageId(
              deps.teamId,
              dispatchRole,
              body.clientMessageId,
            );
      if (existing !== undefined) return { row: existing, created: false };

      const projectId = body.projectId?.trim() ? body.projectId : null;
      if (projectId !== null) {
        const projectRow = deps.db
          .select({ id: project.id, name: project.name, maxConcurrent: project.maxConcurrent })
          .from(project)
          .where(and(eq(project.id, projectId), eq(project.teamId, deps.teamId)))
          .get();
        if (projectRow === undefined) throw notFound(`project ${projectId}`);
        if (projectRow.maxConcurrent !== null && projectRow.maxConcurrent > 0) {
          const activeRow = deps.db
            .select({ count: sql<number>`count(*)` })
            .from(session)
            .where(
              and(
                eq(session.teamId, deps.teamId),
                eq(session.projectId, projectId),
                eq(session.kind, 'worker'),
                inArray(session.status, [...MACHINE_HOLDING_SESSION_STATUSES]),
              ),
            )
            .get();
          const activeCount = Number(activeRow?.count ?? 0);
          if (activeCount >= projectRow.maxConcurrent) {
            throw new HttpError(
              409,
              `Project "${projectRow.name}" reached its maxConcurrent limit (${projectRow.maxConcurrent}).`,
              DISPATCH_REJECT_CODES.projectMaxConcurrent,
            );
          }
        }
      }
      const requestedAccountId = body.accountId?.trim() || undefined;
      const candidates = resolveWorkerRouteCandidates(deps.db, deps.teamId, {
        ...(body.runtime !== undefined ? { explicitRuntime: body.runtime } : {}),
        overrideModel: body.routeOverrideModel ?? null,
        ...(body.overrideEffort !== undefined ? { overrideEffort: body.overrideEffort } : {}),
        machineId: body.machineId,
      });
      const pinned = candidates[0];
      if (
        requestedAccountId !== undefined &&
        pinned !== undefined &&
        accountVendorOfHarnessRuntime(pinned.runtime) === null
      ) {
        throw new HttpError(
          400,
          `Runtime ${pinned.runtime} does not support runner account pinning`,
        );
      }
      const { route, target, modelFallback } = await selectWorkerDispatchRoute(
        deps,
        candidates.slice(0, requestedAccountId === undefined ? candidates.length : 1),
        {
          projectId,
          requestedMachineId: body.machineId,
          ...(requestedAccountId !== undefined ? { explicitAccountId: requestedAccountId } : {}),
          requiredCapabilities: body.requiredCapabilities,
        },
      );
      const { runner, rateLimited } = target;
      const fingerprintInput = {
        teamId: deps.teamId,
        parentChiefThreadId: body.parentChiefThreadId ?? null,
        projectId,
        runtime: route.runtime,
        model: route.model,
        prompt: body.prompt,
      };
      const breakerKey = dispatchFingerprint(fingerprintInput);
      const activeDedupKey = activeDispatchDedupFingerprint({
        ...fingerprintInput,
        title: body.title,
      });
      const guardStore = dispatchGuardStoreOf(deps.db);
      const currentTime = nowMs();
      const breaker = guardStore.deterministicFailureBreaker.get(breakerKey);
      if (breaker !== undefined) {
        if (currentTime - breaker.recordedAt <= DETERMINISTIC_CIRCUIT_BREAKER_WINDOW_MS) {
          throw new HttpError(
            400,
            `Circuit breaker open: identical dispatch already failed with a deterministic validation/parameter error (${breaker.error}). Call list_models to verify valid model IDs or change the task parameters before retrying.`,
          );
        }
        guardStore.deterministicFailureBreaker.delete(breakerKey);
      }
      if (body.clientMessageId === undefined && body.parentChiefThreadId) {
        const activeEntry = guardStore.activeDispatchIndex.get(activeDedupKey);
        if (activeEntry !== undefined) {
          if (currentTime - activeEntry.recordedAt <= ACTIVE_DISPATCH_DEDUP_WINDOW_MS) {
            const activeRow = sessionRow(deps.db, activeEntry.sessionId);
            if (activeRow !== undefined && ACTIVE_DEDUP_STATUSES.includes(activeRow.status)) {
              return { row: activeRow, created: false };
            }
          }
          guardStore.activeDispatchIndex.delete(activeDedupKey);
        }
      }
      if (modelFallback !== undefined) {
        deps.logger?.warn(
          { event: 'oar_worker_top_model_fallback', teamId: deps.teamId, ...modelFallback },
          'unnamed-model worker moved to the next top model',
        );
      }
      const created = await deps.store.createSessionIfAbsent({
        teamId: deps.teamId,
        kind: dispatchRole,
        runtime: route.runtime,
        ...(runner !== null ? { machineId: runner.id } : {}),
        projectId,
        ...(body.parentChiefThreadId !== undefined
          ? { parentChiefThreadId: body.parentChiefThreadId }
          : {}),
        ...(body.clientMessageId !== undefined
          ? { dispatchClientMessageId: body.clientMessageId }
          : {}),
      });
      if (!created.created) return { row: created.session, created: false };
      const row = created.session;
      dispatchedFallback = modelFallback;
      const requestId = body.clientMessageId ?? row.id;
      const grantTexts = [
        ...(body.grantPromptAttachments === false ? [] : [body.prompt]),
        ...(body.grantAttachmentTexts ?? []),
      ];
      try {
        grantWorkerAttachments(deps, row.id, {
          texts: grantTexts,
          attachmentIds: body.grantAttachmentIds ?? [],
          verify: true,
        });
      } catch (err) {
        deps.logger?.warn({ err, sessionId: row.id }, 'failed to grant worker attachments');
      }
      const runnerAccountId =
        runner === null ? undefined : workerAccountOnRunner(deps, runner, row.runtime, route.model);
      const effectiveAccountId = requestedAccountId ?? route.accountId ?? runnerAccountId;
      const event = buildOarWorkerEvent(deps, {
        sessionId: row.id,
        runtime: row.runtime,
        runEpoch: row.runEpoch,
        clientMessageId: requestId,
        prompt: body.prompt,
        promptOrigin:
          body.promptOrigin ??
          (body.parentChiefThreadId
            ? { kind: 'user', source: 'coordinator' }
            : { kind: 'user', source: 'owner' }),
        projectId,
        runner,
        model: route.model,
        ...(route.choice !== undefined ? { modelChoice: route.choice } : {}),
        ...(route.effort !== undefined ? { effort: route.effort } : {}),
        ...(body.serviceTier !== undefined
          ? { serviceTier: body.serviceTier }
          : route.serviceTier !== undefined
            ? { serviceTier: route.serviceTier }
            : {}),
        accountId: effectiveAccountId,
        ...(body.helperPolicy !== undefined ? { helperPolicy: body.helperPolicy } : {}),
      });
      if (rateLimited !== undefined) {
        if (deps.applyQuotaWait !== undefined && rateLimited.vendor !== null) {
          deps.applyQuotaWait({
            sessionId: row.id,
            teamId: deps.teamId,
            vendor: rateLimited.vendor,
            limitedUntil: rateLimited.limitedUntil,
          });
          const refreshed = sessionRow(deps.db, row.id) ?? {
            ...row,
            status: 'rate_limited' as const,
          };
          return { row: refreshed, created: true };
        }
        const parked = await deps.store.updateSessionStatus({
          sessionId: row.id,
          status: 'rate_limited',
        });
        return { row: parked, created: true };
      }
      const effectiveVendor = accountVendorOfHarnessRuntime(row.runtime);
      const releaseAccountReservation =
        runner !== null && effectiveVendor !== null && effectiveAccountId !== undefined
          ? acquireAccountDispatchReservation({
              teamId: deps.teamId,
              machineId: runner.id,
              vendor: effectiveVendor,
              accountId: effectiveAccountId,
            })
          : undefined;
      try {
        const delivery = await dispatchOrParkWithScopeLease(
          deps,
          row,
          projectId,
          body,
          runner,
          event,
        );
        if (!delivery.dispatched) return { row: delivery.row, created: true };
        if (body.parentChiefThreadId) {
          guardStore.activeDispatchIndex.set(activeDedupKey, {
            teamId: deps.teamId,
            sessionId: row.id,
            recordedAt: nowMs(),
          });
        }
        return { row, created: true };
      } finally {
        releaseAccountReservation?.();
      }
    },
  );
  const row = dispatch.row;
  if (row.machineId === null && row.status !== 'parked_offline' && row.status !== 'rate_limited') {
    throw new Error(`OAR worker session ${row.id} has no runner`);
  }
  const dispatchedVendor = accountVendorOfHarnessRuntime(row.runtime);
  const dispatchedMeta = deps.store.readSessionMetadata(row.id);
  const dispatchedAccountId =
    dispatchedVendor !== null ? dispatchedMeta?.accountId?.trim() : undefined;
  const dispatchedServiceTier = dispatchedMeta?.serviceTier;
  const dispatchedFastMode =
    dispatchedServiceTier !== undefined
      ? (dispatchedMeta?.fastMode ?? isFastModeServiceTier(dispatchedServiceTier))
      : undefined;
  return oarWorkerDispatchResponseSchema.parse({
    requestId: body.clientMessageId ?? row.id,
    workerSessionId: row.id,
    machineId: row.machineId,
    status: row.status,
    deduplicated: !dispatch.created,
    ...(dispatchedFallback !== undefined ? { modelFallback: dispatchedFallback } : {}),
    session: {
      ...row,
      ...(dispatchedVendor !== null && dispatchedAccountId
        ? { account: { vendor: dispatchedVendor, accountId: dispatchedAccountId } }
        : {}),
      ...(dispatchedServiceTier !== undefined
        ? { serviceTier: dispatchedServiceTier, fastMode: dispatchedFastMode }
        : {}),
    },
  });
}

export function resumeParkedOarWorkersForMachine(
  deps: OarWorkerDispatchDeps,
  machineId: string,
): number {
  if (!deps.machineHub.isConnected(machineId)) return 0;
  const runner = deps.db
    .select()
    .from(machine)
    .where(
      and(eq(machine.id, machineId), eq(machine.teamId, deps.teamId), isNull(machine.retiredAt)),
    )
    .get();
  if (runner === undefined || !runner.online || !runner.acceptsAutoDispatch) return 0;
  if (runnerOutOfWindow(runner.capabilities, MIN_SUPPORTED_RUNNER_PROTOCOL)) return 0;

  const parkedRows = deps.db
    .select()
    .from(session)
    .where(
      and(
        eq(session.teamId, deps.teamId),
        eq(session.kind, 'worker'),
        eq(session.status, 'parked_offline'),
        or(isNull(session.machineId), eq(session.machineId, machineId)),
      ),
    )
    .orderBy(asc(session.createdAt))
    .all();

  let resumed = 0;
  for (const row of parkedRows) {
    if (isSessionWaitingOnScopeLease(deps.db, row.id)) continue;
    const meta = deps.store.readSessionMetadata(row.id);
    if (meta === null || typeof meta.prompt !== 'string' || meta.prompt.trim() === '') continue;
    const projectId = meta.projectId ?? null;
    if (projectId !== null) {
      const proj = deps.db
        .select({ repoKind: project.repoKind, localMachineId: project.localMachineId })
        .from(project)
        .where(eq(project.id, projectId))
        .get();
      if (
        proj?.repoKind === 'local' &&
        (proj.localMachineId !== null ? proj.localMachineId !== runner.id : runner.kind !== 'local')
      ) {
        continue;
      }
    }
    const linkedTodo = deps.db
      .select({ routeOverride: todo.routeOverride })
      .from(todo)
      .where(eq(todo.latestBuildId, row.id))
      .get();
    if (
      !isRunnerEligibleForDispatch(deps, runner, {
        runtime: row.runtime,
        model: meta.model,
        explicitAccountId: meta.accountId,
        requiredCapabilities: linkedTodo?.routeOverride?.requiredCapabilities ?? null,
      })
    ) {
      continue;
    }
    if (
      workspaceOnRunner(deps, { sessionId: row.id, projectId, runnerId: runner.id }) ===
      'unreachable'
    ) {
      continue;
    }
    const outcome = claimAndSendParkedWorker(deps, {
      row,
      prompt: meta.prompt,
      meta,
      projectId,
      runner,
    });
    if (outcome !== 'sent') continue;
    resumed += 1;
  }
  return resumed;
}

export function redispatchMeteredWorker(
  deps: OarWorkerDispatchDeps,
  plan: MeteredDispatchPlan,
): { runEpoch: number } {
  const row = sessionRow(deps.db, plan.sessionId);
  if (row === undefined || row.teamId !== deps.teamId) {
    throw notFound(`OAR session ${plan.sessionId}`);
  }
  if (!isWorkspaceTaskRole(row.kind)) {
    throw new HttpError(409, 'Only worker sessions can switch to a metered API key.');
  }
  if (row.status !== 'rate_limited') {
    throw new HttpError(409, `OAR session is ${row.status}.`);
  }
  const runner = workerDispatchRunner(deps, row.machineId ?? undefined);
  const priorMetadata = deps.store.readSessionMetadata(row.id);
  const runEpoch = row.runEpoch + 1;
  const committed = deps.db.transaction(
    () => {
      writeSessionStatus(deps.db, {
        sessionId: row.id,
        status: 'opening',
        closedAt: null,
        extra: {
          runtime: plan.runtime,
          runEpoch,
          machineId: runner.id,
          runtimeSessionId: null,
        },
      });
      const epochRestart = resolveFollowupEpochRestartInTransaction(deps, {
        sessionId: row.id,
        fromEpoch: row.runEpoch,
        nextEpoch: runEpoch,
      });
      const eventPlan = buildOarWorkerEventPlan(deps, {
        sessionId: row.id,
        runtime: plan.runtime,
        prompt: epochRestart?.prompt ?? plan.prompt,
        runEpoch,
        clientMessageId: epochRestart?.clientMessageId ?? `oar-metered-${row.id}-${runEpoch}`,
        projectId: plan.projectId ?? null,
        runner,
        model: canonicalHarnessWireModel(plan.runtime, plan.modelId, plan.provider),
        ...(epochRestart?.ship !== undefined ? { ship: epochRestart.ship } : {}),
      });
      return { epochRestart, eventPlan };
    },
    { behavior: 'immediate' },
  );
  emitFollowupEpochRestartUserEcho(deps, {
    sessionId: row.id,
    runEpoch: row.runEpoch,
    restart: committed.epochRestart,
  });
  committed.eventPlan.recordMetadata();
  preserveContinuationPrompt(deps, row.id, priorMetadata?.prompt);
  deps.machineHub.sendToMachine(runner.id, committed.eventPlan.event);
  return { runEpoch };
}
