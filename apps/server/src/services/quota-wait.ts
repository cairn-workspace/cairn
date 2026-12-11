import {
  type ModelRef,
  machineOarWorkerInputEventSchema,
  type QuotaBlock,
  type QuotaWait,
  type UserRecord,
} from '@cairn/shared';
import { eq, like, sql } from 'drizzle-orm';
import type { Db } from '../db/client.js';
import { build, chiefMessage, type QuotaWaitRow, session } from '../db/schema.js';
import { nowMs } from '../lib/ids.js';
import { proposalCardId, proposeAction } from './action-proposals.js';
import { meteredDispatchCard, oarMeteredDispatchAction } from './action-registry.js';
import { announceQuestion } from './chief-questions.js';
import { coordinatorThreadRow, ensureChief } from './chief-store.js';
import type { ConversationStreamHub, TeamStreamHub } from './events.js';
import type { MachineWakeHub } from './machine-wake-hub.js';
import {
  oarLifecycleTargetOf,
  resolveOarTargetThread,
  routeOarLifecycleOutcome,
} from './oar-control-plane-hooks.js';
import type { OarStreamStore } from './oar-stream-store.js';
import { meteredDispatchPlanSchema, resolveMeteredFallback } from './oar-worker-dispatch.js';
import type { VapidKeys } from './push.js';
import { isEndedOarSessionStatus } from './queued-send.js';
import { localeOfTeam } from './user-locale.js';

export interface QuotaWaitDeps {
  db: Db;
  hub: TeamStreamHub;
  convHub?: ConversationStreamHub;
  machineHub?: MachineWakeHub;
  user: UserRecord;
  vapidKeys?: VapidKeys | null;
  /** Dispatch metadata is the only place the parked session's model is recorded. */
  store?: OarStreamStore | undefined;
}

export const QUOTA_PROBE_BASE_MS = 60_000;
export const QUOTA_PROBE_MAX_MS = 30 * 60_000;
const CONTROL_PREFIX = 'oar-quota-wait-';
const CONTROL_KIND = 'oar_quota_wait';

const QUOTA_OR_RATE_LIMIT_TEXT = /quota|rate.?limit|usage limit|too many requests/i;

function epochOf(value: unknown): number | null {
  if (typeof value === 'number' && Number.isFinite(value)) return Math.trunc(value);
  if (typeof value === 'string') {
    const parsed = Date.parse(value);
    if (Number.isFinite(parsed)) return parsed;
  }
  return null;
}

/**
 * Single classifier for quota and rate-limit error payloads across stream append,
 * provider failure recording, and todo read derivation. Auth failures always keep
 * their own verdict; plain words containing "rate" (such as "generate") never match.
 */
export function isQuotaOrRateLimitError(payload: Record<string, unknown>): boolean {
  if (payload.failure === 'auth') return false;
  if (
    payload.failure === 'quota' ||
    payload.failure === 'rate_limited' ||
    payload.outcome === 'rate_limited' ||
    payload.code === 'quota' ||
    payload.code === 'rate_limited'
  ) {
    return true;
  }
  if (payload.status === 429) return true;
  const haystack = [payload.reason, payload.message, payload.error, payload.code]
    .filter((value): value is string => typeof value === 'string')
    .join('\n');
  return haystack !== '' && QUOTA_OR_RATE_LIMIT_TEXT.test(haystack);
}

/** Extract OAR's reset/retry timestamp (epoch ms) from an error or lifecycle payload. */
export function quotaResetsAtOf(payload: Record<string, unknown>): number | null {
  return (
    epochOf(payload.resetsAt) ??
    epochOf(payload.retryAt) ??
    epochOf(payload.resumesAt) ??
    epochOf(payload.resetAt) ??
    epochOf(payload.retry_at)
  );
}

interface OarQuotaControl {
  kind: typeof CONTROL_KIND;
  sessionId: string;
  teamId: string;
  state: 'waiting' | 'resumed' | 'switched';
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

function sessionRow(deps: QuotaWaitDeps, sessionId: string) {
  return deps.db.select().from(session).where(eq(session.id, sessionId)).get();
}

function sendOarInput(
  deps: QuotaWaitDeps,
  row: typeof session.$inferSelect,
  text: string,
): boolean {
  if (row.machineId === null || deps.machineHub?.isConnected(row.machineId) !== true) return false;
  return deps.machineHub.sendToMachine(
    row.machineId,
    machineOarWorkerInputEventSchema.parse({
      type: 'oar.worker.input',
      sessionId: row.id,
      runEpoch: row.runEpoch,
      text,
      clientMessageId: `quota-resume-${row.id}-${nowMs()}`,
    }),
  );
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

/** Park one OAR worker behind a provider quota window and notify through presence routing. */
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
        ? now + Math.min(retryAfterMs, QUOTA_PROBE_MAX_MS)
        : now + Math.min(QUOTA_PROBE_BASE_MS * 2 ** Math.max(0, attempts - 1), QUOTA_PROBE_MAX_MS);
  const control: OarQuotaControl = {
    kind: CONTROL_KIND,
    sessionId: input.sessionId,
    teamId: input.teamId,
    state: 'waiting',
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
      // A quota wait only resumes after the owner arms it; `probeAt` stays advisory.
      userResumeAt: null,
    },
    createdAt: prior?.createdAt ?? now,
    updatedAt: now,
  };
  deps.db.transaction(() => {
    markSession(deps, input.sessionId, 'rate_limited');
    writeControl(deps, control);
  });
  if (attempts === 1) {
    routeOarLifecycleOutcome(
      deps,
      oarLifecycleTargetOf(deps.db, {
        sessionId: input.sessionId,
        teamId: input.teamId,
        kind: 'worker',
      }),
      'rate_limited',
      now,
    );
    proposeMeteredFallback(deps, { sessionId: input.sessionId, teamId: input.teamId, row });
  }
  deps.hub.publish(input.teamId, () => ({ type: 'session.updated' }));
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
    quota: { ...control.quota, userResumeAt: resume ? control.quota.probeAt : null },
    updatedAt: nowMs(),
  };
  writeControl(deps, next);
  return { userResumeAt: resume ? control.quota.probeAt : null };
}

function releaseOne(
  deps: QuotaWaitDeps,
  control: OarQuotaControl,
  text: string,
  state: 'resumed' | 'switched',
): boolean {
  const row = sessionRow(deps, control.sessionId);
  if (row === undefined) return false;
  if (row.status === 'stopping' || isEndedOarSessionStatus(row.status)) return false;
  if (row.machineId === null || deps.machineHub?.isConnected(row.machineId) !== true) {
    markSession(deps, control.sessionId, 'parked_offline');
    return false;
  }
  if (!sendOarInput(deps, row, text)) return false;
  deps.db.transaction(() => {
    markSession(deps, control.sessionId, 'active');
    writeControl(deps, { ...control, state, updatedAt: nowMs() });
  });
  return true;
}

export function sweepQuotaWaitSteps(deps: QuotaWaitDeps, now: number = nowMs()): number {
  let released = 0;
  for (const row of deps.db
    .select()
    .from(chiefMessage)
    .where(like(chiefMessage.id, `${CONTROL_PREFIX}%`))
    .all()) {
    const control = controlOf(row);
    if (control === null || control.state !== 'waiting') continue;
    const dueAt = control.quota.userResumeAt;
    if (dueAt === null || dueAt === undefined || dueAt > now) continue;
    const text = `The ${control.quota.providerId} ${control.quota.kind} wait is over. Resume the work you paused for rate limiting; if it still fails, report the new error honestly.`;
    if (releaseOne(deps, control, text, 'resumed')) released += 1;
  }
  return released;
}

// Legacy SQL consumers keep a false condition; OAR quota state is queried by session id.
export const parkedStepCondition = sql`1 = 0`;

export function releaseParkedSteps(
  deps: QuotaWaitDeps,
  _teamId: string,
  ids: string[],
  picked: ModelRef | null,
): string[] {
  const released: string[] = [];
  for (const id of ids) {
    const control = readControl(deps, id);
    if (control === null || control.state !== 'waiting') continue;
    const pickedText =
      picked === null ? 'the replacement runtime/profile' : `${picked.provider}/${picked.modelId}`;
    if (
      releaseOne(
        deps,
        control,
        `The owner switched this work away from ${control.quota.providerId}; continue with ${pickedText} or report clearly if the current runtime cannot switch.`,
        'switched',
      )
    )
      released.push(id);
  }
  return released;
}

export function releaseQuotaWaitsForModelSwitch(
  deps: QuotaWaitDeps,
  teamId: string,
  replaced: { provider: string; modelId: string },
): number {
  let count = 0;
  for (const row of deps.db
    .select()
    .from(chiefMessage)
    .where(like(chiefMessage.id, `${CONTROL_PREFIX}%`))
    .all()) {
    const control = controlOf(row);
    if (
      control !== null &&
      control.teamId === teamId &&
      control.state === 'waiting' &&
      control.quota.providerId === replaced.provider &&
      releaseOne(
        deps,
        control,
        `The owner replaced ${replaced.provider}/${replaced.modelId}; resume with the replacement configured for this team.`,
        'switched',
      )
    )
      count += 1;
  }
  return count;
}
