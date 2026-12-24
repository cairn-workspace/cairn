import {
  ACCOUNT_VENDOR_NAMES,
  accountVendorOfHarnessRuntime,
  type ModelRef,
  type QuotaBlock,
  type QuotaWait,
  SSE_EVENT_TYPES,
  SYSTEM_INPUT,
  type UserRecord,
} from '@cairn/shared';
import { and, eq, isNull, like, sql } from 'drizzle-orm';
import type { Db } from '../../db/client.js';
import {
  build,
  chiefMessage,
  machine,
  project,
  providerCredentialState,
  type QuotaWaitRow,
  session,
  todo,
  todoRun,
} from '../../db/schema.js';
import { nowMs } from '../../lib/ids.js';
import { meteredDispatchCard, oarMeteredDispatchAction } from '../actions/action-registry.js';
import { proposalCardId, proposeAction } from '../actions/proposal-store.js';
import { earliestResumeAt } from '../coordinator/coordinator-account.js';
import { announceQuestion } from '../coordinator/coordinator-questions.js';
import { coordinatorThreadRow, ensureChief } from '../coordinator/coordinator-store.js';
import { machineRowDisplayName } from '../machines/machine-display.js';
import type { MachineWakeHub } from '../machines/machine-wake-hub.js';
import {
  isRunnerVendorAccountUsable,
  runnerHasUsableVendorAccount,
} from '../machines/runner-account-eligibility.js';
import type { VapidKeys } from '../notifications/push.js';
import {
  oarLifecycleTargetOf,
  resolveOarTargetThread,
  routeOarLifecycleOutcome,
} from '../oar/oar-control-plane-hooks.js';
import type { OarStreamStore } from '../oar/oar-stream-store.js';
import {
  meteredDispatchPlanSchema,
  type OarWorkerDispatchDeps,
  resolveMeteredFallback,
  resumeQuotaParkedWorker,
} from '../oar/oar-worker-dispatch.js';
import { isSupersededWorkerSession } from '../oar/superseded-session.js';
import type { ConversationStreamHub, TeamStreamHub } from '../system/events.js';
import { localeOfTeam } from '../system/user-locale.js';
import { isEndedOarSessionStatus } from '../tasks/queued-send.js';
import { getTodo } from '../tasks/todo-read.js';
import {
  isTeamAutomaticAccountSwitchingEnabled,
  writeCoordinatorQuotaExhaustedNotice,
} from './account-switch-effects.js';
import {
  OAR_QUOTA_CONTROL_KIND,
  OAR_QUOTA_CONTROL_PREFIX,
  TERMINAL_QUOTA_PHASES,
} from './quota-classifier.js';
import {
  buildAccountQuotaRecap,
  formatQuotaRecapNotificationSnippet,
} from './quota-usage-recap.js';

export { isQuotaOrRateLimitError, quotaResetsAtOf } from './quota-classifier.js';

export interface QuotaWaitDeps {
  db: Db;
  hub: TeamStreamHub;
  convHub?: ConversationStreamHub;
  machineHub?: MachineWakeHub;
  user: UserRecord;
  vapidKeys?: VapidKeys | null;
  /** Dispatch metadata is the only place the parked session's model is recorded. */
  store?: OarStreamStore | undefined;
  /** Worker dispatcher used to re-dispatch parked sessions at runEpoch+1 on release. */
  oarWorkers?: (() => OarWorkerDispatchDeps) | undefined;
}

export const QUOTA_PROBE_BASE_MS = 60_000;
export const QUOTA_PROBE_MAX_MS = 30 * 60_000;
const CONTROL_PREFIX = OAR_QUOTA_CONTROL_PREFIX;
const CONTROL_KIND = OAR_QUOTA_CONTROL_KIND;

interface OarQuotaControl {
  kind: typeof CONTROL_KIND;
  sessionId: string;
  teamId: string;
  state: 'waiting' | 'resumed' | 'switched' | 'cancelled';
  userOptedOut?: boolean;
  quota: QuotaWaitRow;
  createdAt: number;
  updatedAt: number;
}

export function toQuotaWait(row: QuotaWaitRow, modelId: string | null = null): QuotaWait {
  return {
    kind: row.kind,
    providerId: row.providerId,
    label: row.label,
    modelId,
    retryAfterMs: row.retryAfterMs,
    probeAt: row.probeAt,
    userResumeAt: row.userResumeAt ?? null,
  };
}

// The legacy worker-step table is retired; OAR sessions are controlled through
// `applyOarQuotaWait` below. This export remains only so legacy callers fail closed.
export function publishStepRow(_deps: Pick<QuotaWaitDeps, 'db' | 'convHub'>, _row: unknown): void {}

export interface QuotaWaitApplied {
  firstAttempt: boolean;
}

function controlId(sessionId: string): string {
  return `${CONTROL_PREFIX}${sessionId}`;
}

function controlOf(row: typeof chiefMessage.$inferSelect | undefined): OarQuotaControl | null {
  if (row === undefined || typeof row.content !== 'string') return null;
  try {
    const parsed = JSON.parse(row.content) as Partial<OarQuotaControl>;
    if (
      parsed.kind !== CONTROL_KIND ||
      typeof parsed.sessionId !== 'string' ||
      typeof parsed.teamId !== 'string' ||
      typeof parsed.quota !== 'object' ||
      parsed.quota === null
    )
      return null;
    return parsed as OarQuotaControl;
  } catch {
    return null;
  }
}

function readControl(deps: Pick<QuotaWaitDeps, 'db'>, sessionId: string): OarQuotaControl | null {
  return controlOf(
    deps.db
      .select()
      .from(chiefMessage)
      .where(eq(chiefMessage.id, controlId(sessionId)))
      .get(),
  );
}

function writeControl(deps: QuotaWaitDeps, control: OarQuotaControl): void {
  const thread = coordinatorThreadRow(deps, ensureChief(deps, control.teamId));
  deps.db
    .insert(chiefMessage)
    .values({
      id: controlId(control.sessionId),
      threadId: thread.id,
      role: 'system',
      content: JSON.stringify(control),
      createdAt: control.createdAt,
    })
    .onConflictDoUpdate({
      target: chiefMessage.id,
      set: { content: JSON.stringify(control) },
    })
    .run();
}

function publishWaitingTask(deps: QuotaWaitDeps, sessionId: string): void {
  const linked = deps.db
    .select({ id: todo.id })
    .from(todo)
    .where(eq(todo.latestBuildId, sessionId))
    .get();
  if (linked === undefined) return;
  const record = getTodo({ db: deps.db }, linked.id);
  if (record !== null) deps.hub.publishTodoDoc(record.teamId, record);
}

const inFlightReleasesByDb = new WeakMap<Db, Set<string>>();

function inFlightReleasesFor(db: Db): Set<string> {
  let set = inFlightReleasesByDb.get(db);
  if (set === undefined) {
    set = new Set<string>();
    inFlightReleasesByDb.set(db, set);
  }
  return set;
}

function isSameWaitingSnapshot(
  current: OarQuotaControl | null,
  expected: OarQuotaControl,
): boolean {
  return (
    current !== null &&
    current.state === 'waiting' &&
    current.updatedAt === expected.updatedAt &&
    current.quota.attempts === expected.quota.attempts &&
    current.quota.lastAt === expected.quota.lastAt &&
    current.quota.providerId === expected.quota.providerId
  );
}

function settleControl(deps: QuotaWaitDeps, control: OarQuotaControl): void {
  writeControl(deps, control);
  publishWaitingTask(deps, control.sessionId);
}

function settleControlIfUnchanged(
  deps: QuotaWaitDeps,
  expected: OarQuotaControl,
  state: 'resumed' | 'switched' | 'cancelled',
  updatedAt: number,
): boolean {
  let settled = false;
  deps.db.transaction(() => {
    const latest = readControl(deps, expected.sessionId);
    if (!isSameWaitingSnapshot(latest, expected)) return;
    writeControl(deps, { ...expected, state, updatedAt });
    settled = true;
  });
  if (settled) publishWaitingTask(deps, expected.sessionId);
  return settled;
}

function sessionRow(deps: QuotaWaitDeps, sessionId: string) {
  return deps.db.select().from(session).where(eq(session.id, sessionId)).get();
}

function isQuotaWaitIneligibleSession(
  db: Db,
  row: typeof session.$inferSelect | undefined,
  sessionId: string,
): boolean {
  if (row === undefined) return true;
  if (row.status === 'stopping' || isEndedOarSessionStatus(row.status)) return true;
  if (isSupersededWorkerSession(db, sessionId)) return true;
  const linkedTodo = db.select().from(todo).where(eq(todo.latestBuildId, sessionId)).get();
  if (linkedTodo?.archivedAt != null) return true;
  if (isProjectArchived(db, linkedTodo?.projectId ?? row.projectId)) return true;
  if (linkedTodo !== undefined && TERMINAL_QUOTA_PHASES.has(linkedTodo.phase)) return true;
  return false;
}

function markSession(
  deps: QuotaWaitDeps,
  sessionId: string,
  status: 'active' | 'rate_limited' | 'parked_offline',
): void {
  deps.db
    .update(session)
    .set({ status, updatedAt: nowMs(), closedAt: status === 'active' ? null : undefined })
    .where(eq(session.id, sessionId))
    .run();
}

/**
 * After a subscription hits its quota, ask before the parked worker continues on
 * a metered key. Only fires when no other flat-rate subscription serves the same
 * model (s48 keeps failover inside subscriptions); nothing is dispatched here.
 */
function proposeMeteredFallback(
  deps: QuotaWaitDeps,
  input: { sessionId: string; teamId: string; row: typeof session.$inferSelect },
): void {
  if (input.row.kind !== 'worker') return;
  const metadata = deps.store?.readSessionMetadata(input.sessionId);
  const prompt = metadata?.prompt?.trim();
  if (metadata === null || metadata === undefined || prompt === undefined || prompt === '') return;
  const model = metadata.model ?? null;
  const fallback = resolveMeteredFallback(deps.db, input.teamId, {
    runtime: input.row.runtime,
    model,
    ...(input.row.runtime === 'pi' && model !== null
      ? { excludeProvider: model.split('/')[0] }
      : {}),
  });
  if (fallback === null) return;
  const plan = meteredDispatchPlanSchema.safeParse({
    sessionId: input.sessionId,
    runtime: fallback.runtime,
    provider: fallback.provider,
    modelId: fallback.modelId,
    prompt,
    ...(metadata.projectId !== undefined ? { projectId: metadata.projectId } : {}),
  });
  if (!plan.success) return;
  const thread = resolveOarTargetThread(
    { db: deps.db, hub: deps.hub, user: deps.user },
    { teamId: input.teamId, sessionId: input.sessionId },
  );
  const locale = localeOfTeam(deps.db);
  const proposed = proposeAction(deps.db, {
    teamId: input.teamId,
    actionId: oarMeteredDispatchAction.id,
    targetId: input.sessionId,
    input: plan.data,
    threadId: thread.id,
    scopeProjectId: thread.projectId ?? null,
    locale,
    card: meteredDispatchCard(locale, fallback.provider, fallback.modelId),
  });
  if (proposed.created) {
    announceQuestion(deps, thread.id, proposalCardId(proposed.proposalId));
  }
}

function isProjectArchived(db: Db, projectId: string | null | undefined): boolean {
  if (projectId == null) return false;
  const r = db
    .select({ archivedAt: project.archivedAt })
    .from(project)
    .where(eq(project.id, projectId))
    .get();
  return r?.archivedAt != null;
}

function announceQuotaExhausted(
  deps: QuotaWaitDeps,
  input: { row: typeof session.$inferSelect; resetsAt: number | null; now: number },
): string | null {
  const { row, now } = input;
  const vendor = accountVendorOfHarnessRuntime(row.runtime);
  if (vendor === null) return null;
  try {
    const owner = row.machineId
      ? deps.db.select().from(machine).where(eq(machine.id, row.machineId)).get()
      : undefined;
    const pool = owner?.capabilities?.accounts?.[vendor];
    const accounts = pool?.accounts ?? [];
    const metadata = deps.store?.readSessionMetadata(row.id);
    const failedId = metadata?.accountId?.trim() || pool?.activeAccountId?.trim() || '';
    const failed = accounts.find((account) => account.id === failedId);
    const scope = { vendor, model: metadata?.model };
    const othersHaveQuota = accounts.some(
      (account) => account.id !== failedId && isRunnerVendorAccountUsable(account, now, scope),
    );
    const resumable =
      !othersHaveQuota && isTeamAutomaticAccountSwitchingEnabled(deps, row.teamId)
        ? accounts
        : failed !== undefined
          ? [failed]
          : [];
    const resets = [
      input.resetsAt,
      earliestResumeAt(resumable, now, scope, pool?.activeAccountId ?? null),
    ].filter((at): at is number => at !== null && at > now);
    const recap = buildAccountQuotaRecap(deps.db, {
      teamId: row.teamId,
      vendor,
      accountIds:
        !othersHaveQuota && accounts.length > 0
          ? accounts.map((account) => account.id)
          : [failedId],
      machineRow: owner ?? null,
      now,
    });
    const paused = deps.db
      .select({ id: session.id })
      .from(session)
      .where(
        and(
          eq(session.teamId, row.teamId),
          eq(session.kind, 'worker'),
          eq(session.status, 'rate_limited'),
          eq(session.runtime, row.runtime),
          row.machineId === null ? isNull(session.machineId) : eq(session.machineId, row.machineId),
        ),
      )
      .all().length;
    writeCoordinatorQuotaExhaustedNotice(deps, {
      teamId: row.teamId,
      ...(owner !== undefined
        ? { machineId: owner.id, machineName: machineRowDisplayName(owner) }
        : {}),
      vendor,
      ...(othersHaveQuota
        ? {
            exhaustedAccountLabel:
              failed?.label?.trim() || failedId || ACCOUNT_VENDOR_NAMES[vendor],
          }
        : {}),
      pausedTasks: paused,
      ...(resets.length > 0
        ? { earliestResetAt: new Date(Math.min(...resets)).toISOString() }
        : {}),
      recap,
      now,
    });
    return formatQuotaRecapNotificationSnippet(recap, localeOfTeam(deps.db));
  } catch (err) {
    deps
      .oarWorkers?.()
      .logger?.warn(
        { component: 'quota-wait', event: 'quota_recap_failed', sessionId: row.id, err },
        'quota recap could not be written; the task still waits for quota',
      );
    return null;
  }
}

export function applyOarQuotaWait(
  deps: QuotaWaitDeps,
  input: {
    sessionId: string;
    teamId: string;
    block: QuotaBlock;
    resetsAt?: number | null;
    firstSeenAt?: number;
    attempts?: number;
  },
): QuotaWaitApplied | null {
  const row = sessionRow(deps, input.sessionId);
  if (row === undefined || row.teamId !== input.teamId) return null;
  if (isQuotaWaitIneligibleSession(deps.db, row, input.sessionId)) return null;
  const now = nowMs();
  const prior = readControl(deps, input.sessionId);
  const sameLane = prior?.quota.providerId === input.block.providerId;
  const attempts = input.attempts ?? (sameLane ? prior.quota.attempts + 1 : 1);
  const explicitResetsAt =
    typeof input.resetsAt === 'number' && Number.isFinite(input.resetsAt)
      ? Math.trunc(input.resetsAt)
      : null;
  const retryAfterMs =
    input.block.retryAfterMs ??
    (explicitResetsAt !== null ? Math.max(0, explicitResetsAt - now) : null);
  const probeAt =
    explicitResetsAt !== null
      ? explicitResetsAt
      : retryAfterMs !== null
        ? now + retryAfterMs
        : now + Math.min(QUOTA_PROBE_BASE_MS * 2 ** Math.max(0, attempts - 1), QUOTA_PROBE_MAX_MS);
  const optedOut = prior?.state === 'waiting' && sameLane && prior.userOptedOut === true;
  const control: OarQuotaControl = {
    kind: CONTROL_KIND,
    sessionId: input.sessionId,
    teamId: input.teamId,
    state: 'waiting',
    userOptedOut: optedOut,
    quota: {
      kind: input.block.kind,
      providerId: input.block.providerId,
      label: input.block.label ?? null,
      reason: input.block.reason,
      retryAfterMs,
      firstSeenAt: input.firstSeenAt ?? prior?.quota.firstSeenAt ?? now,
      lastAt: now,
      attempts,
      probeAt,
      userResumeAt: optedOut ? null : probeAt,
    },
    createdAt: prior?.createdAt ?? now,
    updatedAt: now,
  };
  deps.db.transaction(() => {
    markSession(deps, input.sessionId, 'rate_limited');
    writeControl(deps, control);
  });
  if (attempts === 1) {
    const recapSnippet =
      input.block.kind === 'quota'
        ? announceQuotaExhausted(deps, { row, resetsAt: explicitResetsAt, now })
        : null;
    routeOarLifecycleOutcome(
      deps,
      oarLifecycleTargetOf(deps.db, {
        sessionId: input.sessionId,
        teamId: input.teamId,
        kind: 'worker',
      }),
      'rate_limited',
      now,
      recapSnippet,
    );
    proposeMeteredFallback(deps, { sessionId: input.sessionId, teamId: input.teamId, row });
  }
  publishWaitingTask(deps, input.sessionId);
  deps.hub.publish(input.teamId, () => ({ type: SSE_EVENT_TYPES.sessionUpdated }));
  return { firstAttempt: attempts === 1 };
}

export function applyQuotaWaitStep(
  deps: QuotaWaitDeps,
  stepRow: unknown,
  block: QuotaBlock,
): QuotaWaitApplied | null {
  if (typeof stepRow !== 'object' || stepRow === null) return null;
  const candidate = stepRow as { sessionId?: unknown; id?: unknown; teamId?: unknown };
  const sessionId =
    typeof candidate.sessionId === 'string'
      ? candidate.sessionId
      : typeof candidate.id === 'string'
        ? candidate.id
        : null;
  if (sessionId === null) return null;
  const row = sessionRow(deps, sessionId);
  if (row === undefined) return null;
  return applyOarQuotaWait(deps, { sessionId, teamId: row.teamId, block });
}

export function quotaWaitForSession(
  deps: Pick<QuotaWaitDeps, 'db'>,
  sessionId: string,
): QuotaWait | null {
  const control = readControl({ db: deps.db } as QuotaWaitDeps, sessionId);
  return control?.state === 'waiting' ? toQuotaWait(control.quota) : null;
}

/**
 * Owner-triggered workspace handoff ends the parked quota wait: the control
 * records `switched` so sweeps never resume the parked run underneath the
 * handoff's new runEpoch.
 */
export function releaseOarQuotaWaitForHandoff(deps: QuotaWaitDeps, sessionId: string): boolean {
  const control = readControl(deps, sessionId);
  if (control === null || control.state !== 'waiting') return false;
  writeControl(deps, { ...control, state: 'switched', updatedAt: nowMs() });
  return true;
}

export function setQuotaResume(
  deps: QuotaWaitDeps,
  buildId: string,
  resume: boolean,
): { userResumeAt: number | null } | null {
  const control = readControl(deps, buildId);
  if (control === null || control.state !== 'waiting') {
    if (!resume)
      deps.db.update(build).set({ quotaResumeArmed: false }).where(eq(build.id, buildId)).run();
    return resume ? null : { userResumeAt: null };
  }
  const next: OarQuotaControl = {
    ...control,
    userOptedOut: !resume,
    quota: { ...control.quota, userResumeAt: resume ? control.quota.probeAt : null },
    updatedAt: nowMs(),
  };
  settleControl(deps, next);
  return { userResumeAt: resume ? control.quota.probeAt : null };
}

export function reconcileTeamLiveRunnerQuotaStates(
  db: Db,
  teamId?: string,
  now: number = nowMs(),
): boolean {
  let healed = false;
  const switchingByTeam = new Map<string, boolean>();
  const onlineMachines = db
    .select({
      id: machine.id,
      teamId: machine.teamId,
      capabilities: machine.capabilities,
      acceptsAutoDispatch: machine.acceptsAutoDispatch,
    })
    .from(machine)
    .where(
      teamId !== undefined
        ? and(eq(machine.teamId, teamId), eq(machine.online, true), isNull(machine.retiredAt))
        : and(eq(machine.online, true), isNull(machine.retiredAt)),
    )
    .all();

  for (const row of onlineMachines) {
    const accounts = row.capabilities?.accounts;
    if (accounts === undefined) continue;
    let switchesAccounts = switchingByTeam.get(row.teamId);
    if (switchesAccounts === undefined) {
      switchesAccounts = isTeamAutomaticAccountSwitchingEnabled({ db }, row.teamId);
      switchingByTeam.set(row.teamId, switchesAccounts);
    }
    for (const vendor of Object.keys(ACCOUNT_VENDOR_NAMES) as Array<
      keyof typeof ACCOUNT_VENDOR_NAMES
    >) {
      if (runnerHasUsableVendorAccount(accounts, vendor, { switchesAccounts, now }) !== true) {
        continue;
      }
      if (row.acceptsAutoDispatch) healed = true;
      for (const fingerprint of [`${row.teamId}:${vendor}:${row.id}`, `${row.teamId}:${vendor}`]) {
        const existing = db
          .select()
          .from(providerCredentialState)
          .where(
            and(
              eq(providerCredentialState.provider, vendor),
              eq(providerCredentialState.credentialFingerprint, fingerprint),
            ),
          )
          .get();
        if (existing === undefined || existing.state !== 'usage_limit') continue;
        if (existing.detail?.failure === 'billing') continue;
        if (
          fingerprint === `${row.teamId}:${vendor}` &&
          existing.detail?.machineId != null &&
          existing.detail.machineId !== row.id
        ) {
          continue;
        }
        db.update(providerCredentialState)
          .set({
            state: 'healthy',
            resetAt: null,
            appealUrl: null,
            verificationUrl: null,
            detail: null,
            updatedAt: now,
          })
          .where(
            and(
              eq(providerCredentialState.provider, vendor),
              eq(providerCredentialState.credentialFingerprint, fingerprint),
            ),
          )
          .run();
        healed = true;
      }
    }
  }
  return healed;
}

async function releaseOne(
  deps: QuotaWaitDeps,
  control: OarQuotaControl,
  text: string,
  state: 'resumed' | 'switched',
  now: number = nowMs(),
  opts?: { liveProbedOnly?: boolean },
): Promise<boolean> {
  const inFlight = inFlightReleasesFor(deps.db);
  if (inFlight.has(control.sessionId)) return false;
  inFlight.add(control.sessionId);
  try {
    const promptOrigin =
      state === 'resumed' ? SYSTEM_INPUT.quotaResumed : SYSTEM_INPUT.quotaSwitched;
    const current = readControl(deps, control.sessionId);
    if (current?.state !== 'waiting') return false;
    const row = sessionRow(deps, control.sessionId);
    if (isQuotaWaitStaleForSession(deps, control.sessionId, row)) {
      settleControlIfUnchanged(deps, current, 'cancelled', nowMs());
      return false;
    }
    if (row === undefined) return false;
    if (row.status !== 'rate_limited' && row.status !== 'parked_offline') return false;
    const dispatchDeps = deps.oarWorkers?.();
    if (dispatchDeps === undefined) return false;
    try {
      const outcome = await resumeQuotaParkedWorker(dispatchDeps, {
        sessionId: row.id,
        prompt: text,
        promptOrigin,
        clientMessageId: `quota-resume-${row.id}-${now}`,
        now,
        ...(opts?.liveProbedOnly ? { liveProbedOnly: true } : {}),
      });
      if (outcome.kind === 'resumed') {
        settleControlIfUnchanged(deps, current, state, now);
        return true;
      }
      if (outcome.kind === 'still_limited' && !opts?.liveProbedOnly) {
        const nextProbeAt =
          outcome.retryAt !== null && outcome.retryAt > now
            ? outcome.retryAt
            : now +
              Math.min(
                QUOTA_PROBE_BASE_MS * 2 ** Math.min(current.quota.attempts, 5),
                QUOTA_PROBE_MAX_MS,
              );
        let updated = false;
        deps.db.transaction(() => {
          const latest = readControl(deps, current.sessionId);
          if (!isSameWaitingSnapshot(latest, current)) return;
          writeControl(deps, {
            ...current,
            quota: {
              ...current.quota,
              lastAt: now,
              attempts: current.quota.attempts + 1,
              probeAt: nextProbeAt,
              userResumeAt: current.userOptedOut === true ? null : nextProbeAt,
            },
            updatedAt: now,
          });
          updated = true;
        });
        if (updated) publishWaitingTask(deps, current.sessionId);
        return false;
      }
      if (
        outcome.kind === 'offline' &&
        !opts?.liveProbedOnly &&
        row.machineId !== null &&
        deps.machineHub?.isConnected(row.machineId) !== true
      ) {
        markSession(deps, control.sessionId, 'parked_offline');
      }
      return false;
    } catch (err) {
      dispatchDeps.logger?.warn(
        { component: 'quota-wait', event: 'quota_resume_failed', sessionId: row.id, err },
        'quota resume left the session waiting',
      );
      return false;
    }
  } finally {
    inFlight.delete(control.sessionId);
  }
}

function linkedTodoForSession(db: Db, sessionId: string) {
  const byLatest = db.select().from(todo).where(eq(todo.latestBuildId, sessionId)).get();
  if (byLatest !== undefined) return byLatest;
  const run = db
    .select({ todoId: todoRun.todoId })
    .from(todoRun)
    .where(eq(todoRun.runId, sessionId))
    .get();
  if (run === undefined) return undefined;
  return db.select().from(todo).where(eq(todo.id, run.todoId)).get();
}

function isQuotaWaitStaleForSession(
  deps: QuotaWaitDeps,
  sessionId: string,
  sessionData: ReturnType<typeof sessionRow>,
): boolean {
  if (isQuotaWaitIneligibleSession(deps.db, sessionData, sessionId)) return true;
  const linkedTodo = linkedTodoForSession(deps.db, sessionId);
  return (
    linkedTodo?.archivedAt != null ||
    isProjectArchived(deps.db, linkedTodo?.projectId ?? sessionData?.projectId) ||
    (linkedTodo !== undefined &&
      (TERMINAL_QUOTA_PHASES.has(linkedTodo.phase) ||
        (linkedTodo.latestBuildId !== null && linkedTodo.latestBuildId !== sessionId)))
  );
}

export async function sweepQuotaWaitSteps(
  deps: QuotaWaitDeps,
  now: number = nowMs(),
): Promise<number> {
  const dispatchDeps = deps.oarWorkers?.();
  reconcileTeamLiveRunnerQuotaStates(deps.db, dispatchDeps?.teamId, now);
  let released = 0;
  const handledSessionIds = new Set<string>();
  for (const row of deps.db
    .select()
    .from(chiefMessage)
    .where(like(chiefMessage.id, `${CONTROL_PREFIX}%`))
    .all()) {
    const control = controlOf(row);
    if (control === null || control.state !== 'waiting') continue;
    handledSessionIds.add(control.sessionId);
    const sessionData = sessionRow(deps, control.sessionId);
    if (isQuotaWaitStaleForSession(deps, control.sessionId, sessionData)) {
      settleControlIfUnchanged(deps, control, 'cancelled', now);
      continue;
    }
    if (control.userOptedOut === true) continue;
    const dueAt = control.quota.userResumeAt ?? control.quota.probeAt;
    const text = `The ${control.quota.providerId} ${control.quota.kind} wait is over. Resume the work you paused for rate limiting; if it still fails, report the new error honestly.`;
    if (dueAt !== null && dueAt !== undefined && dueAt > now) {
      if (await releaseOne(deps, control, text, 'resumed', now, { liveProbedOnly: true })) {
        released += 1;
      }
      continue;
    }
    if (dueAt === null || dueAt === undefined) continue;
    if (await releaseOne(deps, control, text, 'resumed', now)) released += 1;
  }
  if (dispatchDeps !== undefined) {
    const orphanSessions = deps.db
      .select()
      .from(session)
      .where(
        and(
          eq(session.teamId, dispatchDeps.teamId),
          eq(session.kind, 'worker'),
          eq(session.status, 'rate_limited'),
        ),
      )
      .all();
    for (const orphan of orphanSessions) {
      if (handledSessionIds.has(orphan.id)) continue;
      if (readControl(deps, orphan.id)?.state === 'waiting') continue;
      if (isSupersededWorkerSession(deps.db, orphan.id)) continue;
      const linkedTodo = deps.db.select().from(todo).where(eq(todo.latestBuildId, orphan.id)).get();
      if (
        linkedTodo === undefined ||
        linkedTodo.archivedAt != null ||
        isProjectArchived(deps.db, linkedTodo.projectId ?? orphan.projectId) ||
        TERMINAL_QUOTA_PHASES.has(linkedTodo.phase)
      ) {
        continue;
      }
      try {
        const outcome = await resumeQuotaParkedWorker(dispatchDeps, {
          sessionId: orphan.id,
          prompt: 'Quota is available on an online runner; proceed with the task.',
          promptOrigin: SYSTEM_INPUT.quotaResumed,
          clientMessageId: `quota-orphan-resume-${orphan.id}-${now}`,
          now,
          liveProbedOnly: true,
        });
        if (outcome.kind === 'resumed') {
          released += 1;
        } else if (outcome.kind === 'still_limited') {
          const retryAfterMs = outcome.retryAt !== null ? Math.max(0, outcome.retryAt - now) : null;
          applyOarQuotaWait(deps, {
            sessionId: orphan.id,
            teamId: orphan.teamId,
            resetsAt: outcome.retryAt,
            block: {
              kind: 'quota',
              providerId: orphan.runtime,
              label: orphan.runtime,
              reason: `All online runners for ${orphan.runtime} are currently rate limited.`,
              ...(retryAfterMs !== null ? { retryAfterMs } : {}),
            },
          });
        }
      } catch (err) {
        dispatchDeps.logger?.warn(
          {
            component: 'quota-wait',
            event: 'quota_orphan_resume_failed',
            sessionId: orphan.id,
            err,
          },
          'orphan quota resume left the session waiting',
        );
      }
    }
  }
  return released;
}

// Legacy SQL consumers keep a false condition; OAR quota state is queried by session id.
export const parkedStepCondition = sql`1 = 0`;

export async function releaseParkedSteps(
  deps: QuotaWaitDeps,
  _teamId: string,
  ids: string[],
  picked: ModelRef | null,
): Promise<string[]> {
  const released: string[] = [];
  for (const id of ids) {
    const control = readControl(deps, id);
    if (control === null || control.state !== 'waiting') continue;
    const pickedText =
      picked === null ? 'the replacement runtime/profile' : `${picked.provider}/${picked.modelId}`;
    if (
      await releaseOne(
        deps,
        control,
        `The owner switched this work away from ${control.quota.providerId}; continue with ${pickedText} or report clearly if the current runtime cannot switch.`,
        'switched',
        nowMs(),
      )
    )
      released.push(id);
  }
  return released;
}
