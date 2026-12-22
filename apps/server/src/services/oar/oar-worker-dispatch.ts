import { createHash } from 'node:crypto';
import { existsSync } from 'node:fs';
import { join, posix } from 'node:path';
import {
  ACCOUNT_VENDOR_NAMES,
  type AccountVendor,
  AGENT_TURN_END_REASON,
  accountVendorOfHarnessRuntime,
  acpAgentIdFromProvider,
  assertNoServerFilesystemPathInRemoteDispatch,
  canonicalHarnessWireModel,
  capabilityMissingLabels,
  classifyRetryFailureWithCode,
  formatAcpWireModel,
  gitReceiptDelivered,
  gitReceiptOfEpoch,
  type HarnessRuntime,
  type HelperPolicy,
  harnessRuntimeSchema,
  type InputOrigin,
  isAcpHistoryOnlySessionError,
  type MachineOarWorkerEvent,
  MIN_SUPPORTED_RUNNER_PROTOCOL,
  machineOarWorkerDisposeEventSchema,
  machineOarWorkerEventSchema,
  machineOarWorkerInputEventSchema,
  machineStrain,
  type OarWorkerDispatchRequest,
  type OarWorkerDispatchResponse,
  type OarWorkerInputRequest,
  type OarWorkerShipSpec,
  type OarWorkerWorkspace,
  oarWorkerDispatchResponseSchema,
  PROVIDER_OAUTH_PRESET_IDS,
  parseAcpWireModel,
  parseGithubRepoInput,
  projectMergeConfigSchema,
  quotaGroupOfModel,
  RETRY_PARKED_MARK,
  RETRY_STREAK_LIMIT,
  type RequiredCapabilities,
  type RouteOverride,
  RUNNER_OUT_OF_WINDOW,
  runnerOutOfWindow,
  runnerProtocolOf,
  type SecretBox,
  type StreamRecord,
  shipClientMessageId,
  type TodoRecord,
  type TopModel,
} from '@cairn/shared';
import { and, asc, eq, inArray, isNull, sql } from 'drizzle-orm';
import { z } from 'zod';
import type { Db } from '../../db/client.js';
import { skillState } from '../../db/schema/machines.js';
import {
  attachment,
  machine,
  oarSessionFollowup,
  project,
  provider,
  providerCredentialState,
  routingRule,
  session,
  team,
  todo,
} from '../../db/schema.js';
import { HttpError, notFound } from '../../lib/errors.js';
import { newRecordId, nowMs } from '../../lib/ids.js';
import {
  attachmentIdsInUserText,
  normalizeAttachmentIdRef,
} from '../conversations/attachment-authorization.js';
import { coalesceClientMessage } from '../conversations/client-message.js';
import { earliestResumeAt } from '../coordinator/coordinator-account.js';
import {
  ASK_CLOSED_BY_MESSAGE_REASON,
  closeTaskCardsForSession,
} from '../coordinator/coordinator-question-store.js';
import { restoreChiefWatchForWorkerSession } from '../coordinator/watch-store.js';
import { grantedSecretNames, openEnvSecretValues } from '../integrations/secrets.js';
import { scanLocalSkills } from '../integrations/skills.js';
import { machineRowDisplayName } from '../machines/machine-display.js';
import {
  isRunnerVendorAccountUsable,
  resolveNextRunnerVendorAccount,
} from '../machines/runner-account-eligibility.js';
import { activeServerPiProviders } from '../machines/server-host-accounts.js';
import { resolveCommitIdentity } from '../projects/commit-identity.js';
import { githubCloneUrl, projectRepoRef, readLocalCheckoutOriginUrl } from '../projects/git.js';
import { assertProjectWritable } from '../projects/project-writable.js';
import { isTeamAutomaticAccountSwitchingEnabled } from '../providers/account-switch-effects.js';
import { coordinatorRuleRow, workPolicyFor } from '../providers/routing-rules.js';
import {
  listAvailableTopModels,
  listLiveModelCatalog,
  resolveLiveDevinWireModel,
} from '../providers/top-models.js';
import {
  harnessRuntimeForTeamProvider,
  missingCapabilityItems,
  workerToolsRefusal,
} from '../tasks/dispatch-eligibility.js';
import { leaveMergeQueue } from '../tasks/merge-queue.js';
import { DEFAULT_HELPER_POLICY } from './hierarchical-workers.js';
import {
  QUESTION_ANSWER_FOLLOWUP_PREFIX,
  QUESTION_CANCEL_FOLLOWUP_PREFIX,
} from './oar-card-markers.js';
import { buildOarAppendSystemPrompt } from './oar-control-plane-hooks.js';
import type { OarSessionStreamMetadata, OarStreamStore } from './oar-stream-store.js';
import { StreamSequenceConflictError, StreamSequenceGapError } from './oar-stream-store.js';
import type {
  OarWorkerDispatchDeps,
  OarWorkerReconcileScope,
  OarWorkerSessionHub as SessionHub,
} from './oar-worker-dispatch-deps.js';
import { isSupersededWorkerSession } from './superseded-session.js';

export type { OarWorkerDispatchDeps, OarWorkerReconcileScope };

export interface ResolvedWorkerRoute {
  runtime: HarnessRuntime;
  model?: string;
  effort?: string;
  accountId?: string;
}

/**
 * Owner confirmation before a worker falls back to a metered pay-per-token key.
 * The plan is server-built from the parked session's dispatch metadata and carries
 * no secret: the key is opened from the provider row when the owner allows it.
 */
export const OAR_METERED_DISPATCH_ACTION = 'oar.metered-dispatch';

export const meteredDispatchPlanSchema = z
  .object({
    sessionId: z.string().min(1),
    runtime: harnessRuntimeSchema,
    provider: z.string().min(1),
    modelId: z.string().min(1),
    prompt: z.string().min(1).max(100_000),
    projectId: z.string().min(1).nullable().optional(),
  })
  .strict();
export type MeteredDispatchPlan = z.infer<typeof meteredDispatchPlanSchema>;

/** Proposal rows carry `cardDigest` beside the plan; strip the wrapper before parsing. */
export function parseMeteredDispatchPlan(value: unknown): MeteredDispatchPlan {
  if (value !== null && typeof value === 'object' && !Array.isArray(value)) {
    const {
      cardDigest: _cardDigest,
      untrustedTurn: _untrustedTurn,
      ...plan
    } = value as Record<string, unknown>;
    return meteredDispatchPlanSchema.parse(plan);
  }
  return meteredDispatchPlanSchema.parse(value);
}

type ProviderCredentialKind = 'subscription' | 'api_key';

/**
 * Flat-rate OAuth providers (and every non-pi harness) are subscriptions; a DB
 * provider with an API key is metered. Decision 4A only auto-fails over between
 * subscriptions, so this is the boundary the dispatch gate keys on.
 */
function providerCredentialKind(providerId: string): ProviderCredentialKind {
  return (PROVIDER_OAUTH_PRESET_IDS as readonly string[]).includes(providerId)
    ? 'subscription'
    : 'api_key';
}

export function providerIdOfModel(model: string | undefined): string | undefined {
  if (model === undefined) return undefined;
  const slash = model.indexOf('/');
  return slash > 0 ? model.slice(0, slash) : undefined;
}

/**
 * Keys a pi worker may see: every subscription provider (so s48 failover stays
 * inside flat-rate accounts) plus the provider this dispatch routes to. Other
 * metered keys stay out of `auth.json`, so pi cannot silently spend them.
 */
export function allowedPiProviderIds(
  db: Pick<Db, 'select'>,
  teamId: string,
  routedProvider: string | undefined,
): Set<string> {
  const rows = db
    .select({ providerId: provider.providerId })
    .from(provider)
    .where(eq(provider.teamId, teamId))
    .all();
  const allowed = new Set<string>();
  for (const row of rows) {
    if (providerCredentialKind(row.providerId) === 'subscription') {
      allowed.add(row.providerId);
    }
  }
  if (routedProvider !== undefined) allowed.add(routedProvider);
  return allowed;
}

/**
 * Keys the Coordinator's own pi turns may see: every subscription provider plus the
 * provider this turn routes to. Without a known route, the owner's `coordinator`
 * routing rules stand in; `session`/`review` routes belong to workers and never
 * reach the Coordinator.
 */
export function coordinatorPiProviderIds(
  db: Pick<Db, 'select'>,
  teamId: string,
  routedProvider?: string,
): Set<string> {
  const allowed = allowedPiProviderIds(db, teamId, routedProvider);
  for (const srv of activeServerPiProviders(db)) {
    allowed.add(srv.providerId);
  }
  if (routedProvider !== undefined) return allowed;
  const routed = db
    .select({ provider: routingRule.provider })
    .from(routingRule)
    .where(and(eq(routingRule.teamId, teamId), eq(routingRule.use, 'coordinator')))
    .all();
  for (const rule of routed) allowed.add(rule.provider);
  return allowed;
}

interface MeteredFallbackRoute {
  runtime: HarnessRuntime;
  provider: string;
  modelId: string;
}

/**
 * The metered fallback for a parked session: another provider serves the same
 * model id and no other flat-rate subscription does. Returns null when a
 * subscription is still available (s48 failover owns that) or when nothing
 * metered can continue the model.
 */
export function resolveMeteredFallback(
  db: Pick<Db, 'select'>,
  teamId: string,
  input: {
    runtime: HarnessRuntime;
    model: string | null | undefined;
    excludeProvider?: string | undefined;
  },
): MeteredFallbackRoute | null {
  // Only pi routes can be metered here; claude/devin/antigravity are flat-rate
  // subscriptions and their account failover belongs to s48.
  if (input.runtime !== 'pi') return null;
  const model = input.model?.trim();
  if (model === undefined || model === '') return null;
  const slash = model.indexOf('/');
  const modelId = slash > 0 ? model.slice(slash + 1) : model;
  if (modelId === '') return null;
  const rows = db
    .select({
      providerId: provider.providerId,
      keyed: sql<number>`${provider.apiKeyCipher} is not null`,
      models: provider.models,
    })
    .from(provider)
    .where(eq(provider.teamId, teamId))
    .all();
  const serving = rows.filter(
    (row) =>
      row.providerId !== input.excludeProvider && row.models.some((entry) => entry.id === modelId),
  );
  if (
    serving.some(
      (row) => providerCredentialKind(row.providerId) === 'subscription' && row.keyed === 1,
    )
  ) {
    return null;
  }
  const metered = serving.find(
    (row) => providerCredentialKind(row.providerId) === 'api_key' && row.keyed === 1,
  );
  return metered === undefined ? null : { runtime: 'pi', provider: metered.providerId, modelId };
}

export interface TaskModelChoice {
  provider: string;
  modelId: string;
  thinkingLevel: string | null;
}

export interface WorkerRouteCandidate extends ResolvedWorkerRoute {
  source: 'override' | 'top_models' | 'coordinator_rule' | 'default';
  rank?: number;
  ref?: string;
  choice?: TaskModelChoice;
}

type WorkerRouteOptions = {
  explicitRuntime?: HarnessRuntime;
  overrideModel?: { provider: string; modelId: string; thinkingLevel?: string | null } | null;
  machineId?: string | undefined;
};

function resolveHarnessWireModel(
  db: Db,
  teamId: string,
  runtime: HarnessRuntime,
  providerId: string,
  modelId: string,
  thinkingLevel?: string | null,
  machineId?: string,
): string | null {
  if (runtime === 'pi') return `${providerId}/${modelId}`;
  if (runtime === 'devin' || providerId === 'devin') {
    return resolveLiveDevinWireModel(db, teamId, modelId, thinkingLevel, {
      ...(machineId !== undefined ? { machineId } : {}),
    });
  }
  if (runtime === 'acp') {
    const agentId = acpAgentIdFromProvider(providerId) ?? parseAcpWireModel(modelId)?.agentId;
    if (agentId !== undefined && agentId !== null) {
      return formatAcpWireModel(agentId, modelId);
    }
  }
  return modelId;
}

export function resolveHarnessEffort(
  runtime: HarnessRuntime,
  thinkingLevel?: string | null,
): string | undefined {
  const trimmed = thinkingLevel?.trim();
  if (!trimmed) return undefined;
  if (runtime === 'devin' && trimmed === 'off') return 'none';
  return trimmed;
}

export interface WorkerRunModel {
  choice: TaskModelChoice | null;
  runtime: HarnessRuntime;
  model: string | undefined;
  effort: string | undefined;
}

export function pickedWorkerModel(
  linkedTodo: { routeOverride: RouteOverride | null } | undefined,
  meta: OarSessionStreamMetadata | null,
): TopModel | null | undefined {
  return linkedTodo?.routeOverride?.model ?? meta?.modelChoice;
}

export function workerRunModel(
  db: Db,
  teamId: string,
  lastRuntime: HarnessRuntime,
  picked: TaskModelChoice | null | undefined,
  lastModel: string | undefined,
): WorkerRunModel {
  const choice = picked === undefined ? null : (picked ?? taskDefaultModel(db, teamId));
  if (choice === null) {
    return { choice, runtime: lastRuntime, model: lastModel, effort: undefined };
  }
  const runtime = harnessRuntimeForTeamProvider(db, teamId, choice.provider);
  return {
    choice,
    runtime,
    model: canonicalHarnessWireModel(runtime, choice.modelId, choice.provider),
    effort: resolveHarnessEffort(runtime, choice.thinkingLevel),
  };
}

export function resolveWorkerRouteCandidates(
  db: Db,
  teamId: string,
  opts: WorkerRouteOptions,
): WorkerRouteCandidate[] {
  const override = opts.overrideModel ?? null;
  if (override) {
    const runtime =
      opts.explicitRuntime ?? harnessRuntimeForTeamProvider(db, teamId, override.provider);
    const model = resolveHarnessWireModel(
      db,
      teamId,
      runtime,
      override.provider,
      override.modelId,
      override.thinkingLevel,
      opts.machineId,
    );
    if (model === null) {
      const validModels = listLiveModelCatalog(db, teamId, { provider: override.provider }).models;
      const suffix =
        validModels.length > 0
          ? ` Valid models: ${validModels.slice(0, 25).join(', ')}. Call list_models to inspect the live catalog.`
          : ' Call list_models to inspect the live catalog.';
      throw new HttpError(
        400,
        `Unknown or invalid model: ${override.provider}/${override.modelId}.${suffix}`,
      );
    }
    const effort = resolveHarnessEffort(runtime, override.thinkingLevel);
    return [{ runtime, model, ...(effort !== undefined ? { effort } : {}), source: 'override' }];
  }
  const top = listAvailableTopModels(db, teamId)
    .map((picked, index) => {
      const runtime = harnessRuntimeForTeamProvider(db, teamId, picked.provider);
      const model = resolveHarnessWireModel(
        db,
        teamId,
        runtime,
        picked.provider,
        picked.modelId,
        picked.thinkingLevel,
        opts.machineId,
      );
      return { picked, rank: index + 1, runtime, model };
    })
    .filter(
      (entry): entry is typeof entry & { model: string } =>
        entry.model !== null &&
        (opts.explicitRuntime === undefined || entry.runtime === opts.explicitRuntime),
    )
    .map(({ picked, rank, runtime, model }) => {
      const effort = resolveHarnessEffort(runtime, picked.thinkingLevel);
      return {
        runtime,
        model,
        ...(effort !== undefined ? { effort } : {}),
        source: 'top_models' as const,
        rank,
        ref: `${picked.provider}/${picked.modelId}`,
        choice: {
          provider: picked.provider,
          modelId: picked.modelId,
          thinkingLevel: picked.thinkingLevel ?? null,
        },
      };
    });
  if (top.length > 0) return top;
  const coord = coordinatorRuleRow(db, teamId);
  const route =
    coord !== null && coord.provider !== null && coord.modelId !== null
      ? {
          provider: coord.provider,
          modelId: coord.modelId,
          thinkingLevel: coord.thinkingLevel,
        }
      : null;
  const routedRuntime: HarnessRuntime =
    route === null ? 'antigravity' : harnessRuntimeForTeamProvider(db, teamId, route.provider);
  const runtime = opts.explicitRuntime ?? routedRuntime;
  const model =
    route !== null && runtime === routedRuntime
      ? (resolveHarnessWireModel(
          db,
          teamId,
          runtime,
          route.provider,
          route.modelId,
          route.thinkingLevel,
        ) ?? undefined)
      : undefined;
  const effort =
    route !== null && runtime === routedRuntime
      ? resolveHarnessEffort(runtime, route.thinkingLevel)
      : undefined;
  return [
    {
      runtime,
      ...(model !== undefined ? { model } : {}),
      ...(effort !== undefined ? { effort } : {}),
      source: route === null ? 'default' : 'coordinator_rule',
      ...(route !== null && runtime === routedRuntime
        ? {
            choice: {
              provider: route.provider,
              modelId: route.modelId,
              thinkingLevel: route.thinkingLevel,
            },
          }
        : {}),
    },
  ];
}

export function taskDefaultModel(db: Db, teamId: string): TaskModelChoice | null {
  const [best] = resolveWorkerRouteCandidates(db, teamId, {});
  return best?.choice ?? null;
}

export function resolveWorkerRoute(
  db: Db,
  teamId: string,
  explicitRuntimeOrOpts?: HarnessRuntime | WorkerRouteOptions,
): ResolvedWorkerRoute {
  const opts =
    typeof explicitRuntimeOrOpts === 'string' || explicitRuntimeOrOpts === undefined
      ? {
          ...(explicitRuntimeOrOpts !== undefined
            ? { explicitRuntime: explicitRuntimeOrOpts }
            : {}),
        }
      : explicitRuntimeOrOpts;
  const [best] = resolveWorkerRouteCandidates(db, teamId, opts);
  if (best === undefined) throw new Error('worker routing produced no candidate');
  return {
    runtime: best.runtime,
    ...(best.model !== undefined ? { model: best.model } : {}),
    ...(best.effort !== undefined ? { effort: best.effort } : {}),
  };
}

/** Resolves `kind: 'env'` plaintext grants for safe worker environment injection. */
export function workerDispatchEnv(
  db: Db,
  secretBox: SecretBox,
  teamId: string,
  projectId: string | null,
): Record<string, string> | undefined {
  const grantedIds = workPolicyFor(db, teamId, 'session').secrets;
  if (grantedIds.length === 0) return undefined;
  const env = openEnvSecretValues({ db, box: secretBox }, teamId, grantedIds, projectId);
  return Object.keys(env).length > 0 ? env : undefined;
}

export function workerDispatchSecretNames(
  db: Db,
  teamId: string,
  projectId: string | null,
): string[] {
  return grantedSecretNames(db, teamId, workPolicyFor(db, teamId, 'session').secrets, projectId);
}

type SessionRow = typeof session.$inferSelect;
type RunnerRow = Pick<typeof machine.$inferSelect, 'name' | 'capabilities'>;

function runnerOutOfWindowError(runners: readonly RunnerRow[]): HttpError {
  const reported = runners
    .map(
      (row) =>
        `"${machineRowDisplayName(row)}" (runner protocol ${runnerProtocolOf(row.capabilities)})`,
    )
    .join(', ');
  return new HttpError(
    409,
    `${reported} ${runners.length === 1 ? 'is' : 'are'} too old for this server, which needs runner protocol ${MIN_SUPPORTED_RUNNER_PROTOCOL} or newer. Update Cairn on that computer, then retry.`,
    RUNNER_OUT_OF_WINDOW,
  );
}

/**
 * Narrow connected runners to the ones whose protocol this server still speaks. Older
 * runners would drop the frames they do not understand, so when only those are connected
 * dispatch is refused with a typed 409 instead.
 */
export function runnersInProtocolWindow<T extends RunnerRow>(connected: readonly T[]): T[] {
  const inWindow = connected.filter(
    (row) => !runnerOutOfWindow(row.capabilities, MIN_SUPPORTED_RUNNER_PROTOCOL),
  );
  if (connected.length > 0 && inWindow.length === 0) throw runnerOutOfWindowError(connected);
  return inWindow;
}

/** Owner dispatch may scope a worker to a project; instructions travel append-only. */
export type OarWorkerDispatchInput = OarWorkerDispatchRequest & {
  projectId?: string;
  parentChiefThreadId?: string | null;
  runtime?: HarnessRuntime;
  requiredCapabilities?: RequiredCapabilities | null;
  /** Internal: extra human-authored texts (e.g. linked todo description) to scan for attachment grants. */
  grantAttachmentTexts?: string[];
  grantAttachmentIds?: readonly string[];
  /** Internal: per-task model override (todo.routeOverride.model). */
  routeOverrideModel?: { provider: string; modelId: string; thinkingLevel?: string | null } | null;
  /** Internal: false when the prompt is model-authored (Coordinator dispatch), so it grants nothing. */
  grantPromptAttachments?: boolean;
};

function sessionRow(db: Db, sessionId: string): SessionRow | undefined {
  return db.select().from(session).where(eq(session.id, sessionId)).all()[0];
}

function ownerMachine(
  deps: Pick<OarWorkerDispatchDeps, 'db' | 'teamId' | 'machineHub'>,
  requestedRef: string,
) {
  const needle = requestedRef.trim();
  const byId = deps.db.select().from(machine).where(eq(machine.id, needle)).all()[0];
  if (byId && byId.teamId === deps.teamId && byId.retiredAt === null) {
    return byId;
  }
  const teamMachines = deps.db
    .select()
    .from(machine)
    .where(and(eq(machine.teamId, deps.teamId), isNull(machine.retiredAt)))
    .orderBy(asc(machine.id))
    .all();
  const lower = needle.toLowerCase();
  const byName = teamMachines.filter((m) => m.name.trim().toLowerCase() === lower);
  if (byName.length === 1 && byName[0] !== undefined) return byName[0];
  if (byName.length > 1) {
    const onlineMatches = byName.filter((m) => m.online && deps.machineHub.isConnected(m.id));
    if (onlineMatches.length === 1 && onlineMatches[0] !== undefined) return onlineMatches[0];
    throw new HttpError(
      409,
      `Multiple runners named "${needle}" exist (${byName.map((m) => m.id).join(', ')}); pass the machineId instead.`,
    );
  }
  const onlineNames = teamMachines
    .filter((m) => m.online && deps.machineHub.isConnected(m.id))
    .map((m) => m.name);
  throw notFound(
    onlineNames.length > 0
      ? `machine ${requestedRef} (available online: ${onlineNames.join(', ')})`
      : `machine ${requestedRef}`,
  );
}

export interface WorkerRunnerSelectionOptions {
  runtime?: HarnessRuntime | undefined;
  explicitAccountId?: string | undefined;
  model?: string | undefined;
  requiredCapabilities?: RequiredCapabilities | null | undefined;
  projectId?: string | null | undefined;
  tieBreakMachineId?: string | undefined;
  placesWorkspace?: ((runner: FullMachineRow) => boolean) | undefined;
  now?: number | undefined;
}

type FullMachineRow = typeof machine.$inferSelect;

function vendorDisplayName(vendor: AccountVendor): string {
  return ACCOUNT_VENDOR_NAMES[vendor];
}

type RunnerAccountEligibility =
  | { readonly kind: 'eligible'; readonly accountId?: string }
  | {
      readonly kind: 'limited';
      readonly vendor: AccountVendor;
      readonly limitedUntil: number | null;
    }
  | { readonly kind: 'not_signed_in'; readonly vendor: AccountVendor };

function runnerAccountEligibility(
  runner: FullMachineRow,
  runtime: HarnessRuntime | undefined,
  switchesAccounts: boolean,
  explicitAccountId?: string,
  model?: string,
  now: number = nowMs(),
): RunnerAccountEligibility {
  if (runtime === undefined) return { kind: 'eligible' };
  const vendor = accountVendorOfHarnessRuntime(runtime);
  if (vendor === null) return { kind: 'eligible' };
  const accountsMap = runner.capabilities?.accounts;
  // Runners that have not reported an `accounts` map (legacy fixtures) fall back to install checks.
  if (accountsMap === undefined) return { kind: 'eligible' };
  const vendorState = accountsMap[vendor];
  if (vendorState === undefined) {
    const reported = runner.capabilities?.runtimes?.find((entry) => entry.runtime === runtime);
    if (reported?.installState === 'available' && reported.authState === 'logged_in') {
      return { kind: 'eligible' };
    }
    return { kind: 'not_signed_in', vendor };
  }
  const targetId = explicitAccountId ?? vendorState.activeAccountId;
  const active = vendorState.accounts.find((entry) => entry.id === targetId);
  if (active === undefined) {
    return { kind: 'not_signed_in', vendor };
  }
  const scope = { vendor, model };
  if (active.state !== 'signed-in' && active.state !== 'limited' && active.state !== 'suspended') {
    return { kind: 'not_signed_in', vendor };
  }
  if (isRunnerVendorAccountUsable(active, now, scope)) {
    return { kind: 'eligible', accountId: active.id };
  }
  const spare =
    switchesAccounts && explicitAccountId === undefined
      ? resolveNextRunnerVendorAccount(vendorState, active.id, now, scope)
      : null;
  if (spare !== null) return { kind: 'eligible', accountId: spare.id };
  if (active.state === 'suspended') return { kind: 'not_signed_in', vendor };
  return {
    kind: 'limited',
    vendor,
    limitedUntil: earliestResumeAt(
      switchesAccounts && explicitAccountId === undefined ? vendorState.accounts : [active],
      now,
      scope,
      active.id,
    ),
  };
}

function providerKeyOf(runtime: HarnessRuntime, model: string | undefined): string {
  return runtime === 'pi' && model !== undefined && model.indexOf('/') > 0
    ? model.slice(0, model.indexOf('/'))
    : runtime;
}

function runnerProviderQuotaCooldownUntil(
  db: Db,
  teamId: string,
  runnerId: string,
  runtime: HarnessRuntime,
  model: string | undefined,
  selectedAccountId: string | undefined,
  now: number,
): number | undefined {
  const providerKey = providerKeyOf(runtime, model);
  const row = db
    .select()
    .from(providerCredentialState)
    .where(
      and(
        eq(providerCredentialState.provider, providerKey),
        eq(providerCredentialState.credentialFingerprint, `${teamId}:${providerKey}:${runnerId}`),
      ),
    )
    .get();
  if (row === undefined || row.state !== 'usage_limit') return undefined;
  const until =
    typeof row.resetAt === 'number' && Number.isFinite(row.resetAt)
      ? row.resetAt
      : row.updatedAt + DEFAULT_QUOTA_COOLDOWN_MS;
  if (until <= now) return undefined;
  const vendor = accountVendorOfHarnessRuntime(runtime);
  const modelGroup = vendor !== null ? quotaGroupOfModel(vendor, model) : null;
  const heldGroup = row.detail?.quotaGroup ?? null;
  if (heldGroup === 'free' && modelGroup !== 'free') return undefined;
  if (heldGroup !== null && modelGroup !== null && heldGroup !== modelGroup) return undefined;
  const heldAccountId = row.detail?.accountId ?? null;
  if (
    heldAccountId !== null &&
    selectedAccountId !== undefined &&
    heldAccountId !== selectedAccountId
  ) {
    return undefined;
  }
  return until;
}

function runnerDispatchAccountEligibility(
  deps: Pick<OarWorkerDispatchDeps, 'db' | 'teamId'>,
  runner: FullMachineRow,
  options?: Pick<WorkerRunnerSelectionOptions, 'runtime' | 'explicitAccountId' | 'model' | 'now'>,
): RunnerAccountEligibility {
  const now = options?.now ?? nowMs();
  const switchesAccounts = isTeamAutomaticAccountSwitchingEnabled(deps, deps.teamId);
  const account = runnerAccountEligibility(
    runner,
    options?.runtime,
    switchesAccounts,
    options?.explicitAccountId,
    options?.model,
    now,
  );
  if (account.kind !== 'eligible' || options?.runtime === undefined) return account;
  const vendor = accountVendorOfHarnessRuntime(options.runtime);
  if (vendor === null) return account;
  const hasVendorAccounts = runner.capabilities?.accounts?.[vendor] !== undefined;
  if (hasVendorAccounts) return account;
  const cooldown = runnerProviderQuotaCooldownUntil(
    deps.db,
    deps.teamId,
    runner.id,
    options.runtime,
    options.model,
    account.accountId,
    now,
  );
  if (cooldown !== undefined) {
    return { kind: 'limited', vendor, limitedUntil: cooldown };
  }
  return account;
}

export function workerAccountOnRunner(
  deps: Pick<OarWorkerDispatchDeps, 'db' | 'teamId'>,
  runner: FullMachineRow,
  runtime: HarnessRuntime,
  model: string | undefined,
): string | undefined {
  const account = runnerAccountEligibility(
    runner,
    runtime,
    isTeamAutomaticAccountSwitchingEnabled(deps, deps.teamId),
    undefined,
    model,
  );
  if (account.kind === 'eligible' && account.accountId !== undefined) return account.accountId;
  const vendor = accountVendorOfHarnessRuntime(runtime);
  return vendor === null
    ? undefined
    : (runner.capabilities?.accounts?.[vendor]?.activeAccountId ?? undefined);
}

type WorkerRunnerSelectionResult =
  | { readonly kind: 'selected'; readonly runner: FullMachineRow }
  | { readonly kind: 'offline' }
  | {
      readonly kind: 'rate_limited';
      readonly vendor: AccountVendor;
      readonly limitedUntil: number | null;
    };

const RUNNER_MEMORY_FLOOR_MB = 1024;

function runnerLowDiskMessage(
  runner: Pick<FullMachineRow, 'name' | 'capabilities'>,
): string | null {
  const disk = runner.capabilities?.workspaceDisk;
  if (disk === undefined) return null;
  const belowFloor =
    disk.blocked === true ||
    (typeof disk.floorMb === 'number' && disk.floorMb > 0 && disk.freeMb < disk.floorMb);
  if (!belowFloor) return null;
  const freeGb = (Math.max(0, disk.freeMb) / 1024).toFixed(1);
  const name = machineRowDisplayName(runner);
  return disk.location === undefined
    ? `${name} 磁盘只剩 ${freeGb} GB`
    : `${name} 的 ${disk.location.volume} 只剩 ${freeGb} GB`;
}

function runnerLowMemoryMessage(
  runner: Pick<FullMachineRow, 'name' | 'capabilities'>,
): string | null {
  const hw = runner.capabilities?.hardware;
  if (hw === undefined) return null;
  const strained = machineStrain(hw).includes('memory');
  const belowFloor =
    hw.memoryTotalMb !== undefined &&
    hw.memoryTotalMb > 2048 &&
    hw.memoryAvailableMb < RUNNER_MEMORY_FLOOR_MB;
  if (!strained && !belowFloor) return null;
  const freeGb = (Math.max(0, hw.memoryAvailableMb) / 1024).toFixed(1);
  return `${machineRowDisplayName(runner)} 可用内存仅剩 ${freeGb} GB`;
}

function runtimeUnsupportedReason(
  runner: FullMachineRow,
  runtime: HarnessRuntime,
  model?: string | null,
): string | null {
  const noWorkerTools = workerToolsRefusal(runtime);
  if (noWorkerTools !== null) {
    return `Runtime ${runtime} cannot run Cairn workers: ${noWorkerTools}.`;
  }
  const matrix = runner.capabilities?.harnesses?.find((entry) => entry.runtime === runtime);
  if (matrix !== undefined) {
    if (matrix.operations.abort === 'unsupported') {
      return `Runner "${machineRowDisplayName(runner)}" does not support abort for runtime ${runtime}.`;
    }
    if (
      matrix.operations.open === 'unsupported' ||
      matrix.operations.prompt === 'unsupported' ||
      matrix.operations.stream === 'unsupported'
    ) {
      return `Runner "${machineRowDisplayName(runner)}" does not support runtime ${runtime}.`;
    }
  }
  const invEntry = runner.capabilities?.runtimes?.find((entry) => entry.runtime === runtime);
  if (
    invEntry !== undefined &&
    (invEntry.installState === 'not_found' ||
      invEntry.installState === 'unsupported' ||
      invEntry.installState === 'failed')
  ) {
    return `Runner "${machineRowDisplayName(runner)}" does not have ${runtime} installed.`;
  }
  if (runtime === 'claude' && runner.claudeCodeReport?.installed === false) {
    return `Runner "${machineRowDisplayName(runner)}" does not have claude installed.`;
  }
  if (runtime === 'devin' && runner.capabilities?.devin?.installed === false) {
    return `Runner "${machineRowDisplayName(runner)}" does not have devin installed.`;
  }
  if (runtime === 'antigravity' && runner.capabilities?.antigravity?.installed === false) {
    return `Runner "${machineRowDisplayName(runner)}" does not have antigravity installed.`;
  }
  if (runtime === 'acp') {
    const acpAgents = runner.capabilities?.acp?.agents ?? [];
    const target = parseAcpWireModel(model);
    const targetAgentId = target?.agentId;
    if (targetAgentId !== undefined) {
      const matched = acpAgents.find((agent) => agent.id === targetAgentId);
      if (matched === undefined) {
        return `Runner "${machineRowDisplayName(runner)}" does not have ACP agent ${targetAgentId}.`;
      }
      if (matched.status !== 'available') {
        return `Runner "${machineRowDisplayName(runner)}" ACP agent ${targetAgentId} is unavailable${matched.error ? `: ${matched.error}` : ''}.`;
      }
      if (target?.modelId !== undefined && !matched.models?.some((m) => m.id === target.modelId)) {
        return `Runner "${machineRowDisplayName(runner)}" ACP agent ${targetAgentId} does not offer model ${target.modelId}.`;
      }
    } else if (acpAgents.length === 0 || acpAgents.every((agent) => agent.status !== 'available')) {
      return `Runner "${machineRowDisplayName(runner)}" has no available acp agent.`;
    }
  }
  return null;
}

function runnerReportsRuntime(
  runner: FullMachineRow,
  runtime: HarnessRuntime,
  model?: string | null,
): boolean {
  const matrix = runner.capabilities?.harnesses?.find((entry) => entry.runtime === runtime);
  if (matrix !== undefined) {
    return (
      matrix.operations.open !== 'unsupported' &&
      matrix.operations.prompt !== 'unsupported' &&
      matrix.operations.stream !== 'unsupported' &&
      matrix.operations.abort !== 'unsupported'
    );
  }
  const invEntry = runner.capabilities?.runtimes?.find((entry) => entry.runtime === runtime);
  if (invEntry !== undefined) {
    return invEntry.installState === 'available';
  }
  if (runtime === 'pi') return true;
  if (runtime === 'claude') return runner.claudeCodeReport?.installed === true;
  if (runtime === 'devin') return runner.capabilities?.devin?.installed === true;
  if (runtime === 'antigravity') return runner.capabilities?.antigravity?.installed === true;
  const vendor = accountVendorOfHarnessRuntime(runtime);
  if (vendor !== null && runner.capabilities?.accounts?.[vendor] !== undefined) {
    return true;
  }
  if (runtime === 'codex') {
    return runner.capabilities?.codexLogin?.state === 'ok';
  }
  if (runtime === 'acp') {
    const acpAgents = runner.capabilities?.acp?.agents ?? [];
    const targetAgentId = parseAcpWireModel(model)?.agentId;
    if (targetAgentId !== undefined) {
      return acpAgents.some((agent) => agent.id === targetAgentId && agent.status === 'available');
    }
    return acpAgents.some((agent) => agent.status === 'available');
  }
  return false;
}

function sessionRequiredCapabilities(_db: Db, _teamId: string): RequiredCapabilities | null {
  return null;
}

/**
 * Pick the runner an OAR worker event goes to: the explicitly requested machine
 * (validated online + connected) or the team's default/first connected runner
 * that satisfies the required capabilities and supports the routed runtime.
 * Shared by owner dispatch and workspace handoff.
 */
export function resolveOarWorkerRunner(
  deps: Pick<OarWorkerDispatchDeps, 'db' | 'machineHub' | 'teamId'>,
  requestedMachineId: string | undefined,
  options?: WorkerRunnerSelectionOptions,
) {
  return workerDispatchRunner(deps, requestedMachineId, options);
}

function tryWorkerDispatchRunner(
  deps: Pick<OarWorkerDispatchDeps, 'db' | 'machineHub' | 'teamId'>,
  requestedMachineId: string | undefined,
  options?: WorkerRunnerSelectionOptions,
): WorkerRunnerSelectionResult {
  const required =
    options?.requiredCapabilities !== undefined
      ? options.requiredCapabilities
      : sessionRequiredCapabilities(deps.db, deps.teamId);
  const runtime = options?.runtime;

  if (requestedMachineId !== undefined) {
    const runner = ownerMachine(deps, requestedMachineId);
    if (!runner.online || !deps.machineHub.isConnected(runner.id)) {
      const alternatives = deps.db
        .select()
        .from(machine)
        .where(eq(machine.teamId, deps.teamId))
        .orderBy(asc(machine.id))
        .all()
        .filter(
          (m) =>
            m.id !== runner.id &&
            m.online &&
            deps.machineHub.isConnected(m.id) &&
            m.acceptsAutoDispatch !== false,
        )
        .map((m) => machineRowDisplayName(m));
      const altSuffix =
        alternatives.length > 0
          ? ` Online alternatives: ${alternatives.join(', ')}. Ask the owner via ask_user whether to run on an online machine or wait.`
          : ' No other online runner is connected. Ask the owner via ask_user whether to wait for reconnect or save for later.';
      throw new HttpError(409, `Runner "${machineRowDisplayName(runner)}" is offline.${altSuffix}`);
    }
    if (runnerOutOfWindow(runner.capabilities, MIN_SUPPORTED_RUNNER_PROTOCOL)) {
      throw runnerOutOfWindowError([runner]);
    }
    const lowDisk = runnerLowDiskMessage(runner);
    if (lowDisk !== null) {
      throw new HttpError(409, lowDisk, 'runner_disk_low');
    }
    const lowMemory = runnerLowMemoryMessage(runner);
    if (lowMemory !== null) {
      throw new HttpError(409, lowMemory, 'runner_memory_low');
    }
    if (runtime !== undefined) {
      const unsupported = runtimeUnsupportedReason(runner, runtime, options?.model);
      if (unsupported !== null) {
        throw new HttpError(409, unsupported, 'runtime_unsupported');
      }
    }
    const missing = capabilityMissingLabels(missingCapabilityItems(runner, required));
    if (missing.length > 0) {
      throw new HttpError(
        409,
        `Runner "${machineRowDisplayName(runner)}" is missing required capabilities: ${missing.join(', ')}.`,
        'capability_mismatch',
      );
    }
    if (options?.placesWorkspace?.(runner) === false) {
      throw workspaceUnreachableError({ id: runner.id, name: machineRowDisplayName(runner) });
    }
    const account = runnerDispatchAccountEligibility(deps, runner, options);
    if (account.kind === 'limited') {
      return { kind: 'rate_limited', vendor: account.vendor, limitedUntil: account.limitedUntil };
    }
    if (account.kind === 'not_signed_in') {
      const label = vendorDisplayName(account.vendor);
      throw new HttpError(
        409,
        `Runner "${machineRowDisplayName(runner)}" is not signed in to ${label}. Ask the owner to sign in to ${label} on "${machineRowDisplayName(runner)}" before retrying.`,
        'no-signed-in-runner',
        { vendor: account.vendor },
      );
    }
    return { kind: 'selected', runner };
  }
  const connected = runnersInProtocolWindow(
    deps.db
      .select()
      .from(machine)
      .where(
        and(eq(machine.teamId, deps.teamId), eq(machine.online, true), isNull(machine.retiredAt)),
      )
      .orderBy(asc(machine.id))
      .all()
      .filter((row) => row.acceptsAutoDispatch && deps.machineHub.isConnected(row.id)),
  );
  if (connected.length === 0) return { kind: 'offline' };

  const runtimeReasons: string[] = [];
  const capabilityReasons: string[] = [];
  const diskReasons: string[] = [];
  const memoryReasons: string[] = [];
  const capable = connected.filter((row) => {
    const lowDisk = runnerLowDiskMessage(row);
    if (lowDisk !== null) {
      diskReasons.push(lowDisk);
      return false;
    }
    const lowMemory = runnerLowMemoryMessage(row);
    if (lowMemory !== null) {
      memoryReasons.push(lowMemory);
      return false;
    }
    if (runtime !== undefined) {
      const unsupported = runtimeUnsupportedReason(row, runtime, options?.model);
      if (unsupported !== null) {
        runtimeReasons.push(unsupported);
        return false;
      }
    }
    const missing = capabilityMissingLabels(missingCapabilityItems(row, required));
    if (missing.length > 0) {
      capabilityReasons.push(`"${row.name}" missing ${missing.join(', ')}`);
      return false;
    }
    return true;
  });

  if (capable.length === 0) {
    if (
      memoryReasons.length > 0 &&
      diskReasons.length === 0 &&
      runtimeReasons.length === 0 &&
      capabilityReasons.length === 0
    ) {
      throw new HttpError(409, memoryReasons.join('；'), 'runner_memory_low');
    }
    if (
      diskReasons.length > 0 &&
      memoryReasons.length === 0 &&
      runtimeReasons.length === 0 &&
      capabilityReasons.length === 0
    ) {
      throw new HttpError(409, diskReasons.join('；'), 'runner_disk_low');
    }
    if (runtimeReasons.length > 0 && capabilityReasons.length === 0) {
      throw new HttpError(409, runtimeReasons.join(' '), 'runtime_unsupported');
    }
    if (runtimeReasons.length > 0) {
      throw new HttpError(409, runtimeReasons[0] ?? 'Runtime unsupported.', 'runtime_unsupported');
    }
    if (diskReasons.length > 0 && capabilityReasons.length === 0) {
      throw new HttpError(409, diskReasons.join('；'), 'runner_disk_low');
    }
    if (memoryReasons.length > 0 && capabilityReasons.length === 0) {
      throw new HttpError(409, memoryReasons.join('；'), 'runner_memory_low');
    }
    throw new HttpError(
      409,
      `No online runner satisfies required capabilities (${capabilityReasons.join('; ')}).`,
      'capability_mismatch',
    );
  }

  const placeable = capable.filter((row) => options?.placesWorkspace?.(row) !== false);
  if (placeable.length === 0) throw workspaceUnreachableError(null);

  const eligible: FullMachineRow[] = [];
  const limited: Array<{ vendor: AccountVendor; limitedUntil: number | null }> = [];
  let unsignedVendor: AccountVendor | null = null;
  for (const row of placeable) {
    const account = runnerDispatchAccountEligibility(deps, row, {
      runtime,
      model: options?.model,
      now: options?.now,
    });
    if (account.kind === 'eligible') {
      eligible.push(row);
    } else if (account.kind === 'limited') {
      limited.push({ vendor: account.vendor, limitedUntil: account.limitedUntil });
    } else {
      unsignedVendor = account.vendor;
    }
  }

  if (eligible.length === 0) {
    const firstLimited = limited[0];
    if (firstLimited !== undefined) {
      const finite = limited
        .map((entry) => entry.limitedUntil)
        .filter((ts): ts is number => ts !== null && Number.isFinite(ts));
      const earliestLimitedUntil = finite.length > 0 ? Math.min(...finite) : null;
      return {
        kind: 'rate_limited',
        vendor: firstLimited.vendor,
        limitedUntil: earliestLimitedUntil,
      };
    }
    if (unsignedVendor !== null) {
      const label = vendorDisplayName(unsignedVendor);
      throw new HttpError(
        409,
        `No online runner is signed in to ${label}. Ask the owner to sign in to ${label} on a runner before retrying.`,
        'no-signed-in-runner',
        { vendor: unsignedVendor },
      );
    }
  }

  const preferred =
    runtime !== undefined
      ? (() => {
          const reporting = eligible.filter((row) =>
            runnerReportsRuntime(row, runtime, options?.model),
          );
          return reporting.length > 0 ? reporting : eligible;
        })()
      : eligible;

  const defaultMachineId =
    options?.tieBreakMachineId ??
    deps.db.select({ id: team.defaultMachineId }).from(team).where(eq(team.id, deps.teamId)).get()
      ?.id ??
    null;
  const runner = pickLeastBusyRunner(
    deps.db,
    deps.teamId,
    preferred,
    defaultMachineId,
    options?.projectId,
  );
  if (runner === undefined) return { kind: 'offline' };
  return { kind: 'selected', runner };
}

const MACHINE_HOLDING_SESSION_STATUSES: readonly (typeof session.$inferSelect)['status'][] = [
  'opening',
  'active',
  'stopping',
];

function runningWorkerCountsByMachine(db: Db, teamId: string): Map<string, number> {
  const counts = new Map<string, number>();
  const rows = db
    .select({ machineId: session.machineId })
    .from(session)
    .where(
      and(
        eq(session.teamId, teamId),
        eq(session.kind, 'worker'),
        inArray(session.status, [...MACHINE_HOLDING_SESSION_STATUSES]),
      ),
    )
    .all();
  for (const row of rows) {
    if (row.machineId !== null) counts.set(row.machineId, (counts.get(row.machineId) ?? 0) + 1);
  }
  return counts;
}

const WARM_AFFINITY_SPILL_DELTA = 2;
const WARM_RUNNER_SPILL_LOAD = 4;

function runnerCachesProject(row: FullMachineRow, projectId: string | null | undefined): boolean {
  if (projectId == null || projectId === '') return false;
  return row.capabilities?.cachedProjectIds?.includes(projectId) === true;
}

function pickLeastBusyInPool(
  pool: readonly FullMachineRow[],
  load: (row: FullMachineRow) => number,
  defaultMachineId: string | null,
): FullMachineRow | undefined {
  let best: FullMachineRow | undefined;
  for (const row of pool) {
    if (best === undefined) {
      best = row;
      continue;
    }
    const diff = load(row) - load(best);
    if (diff < 0 || (diff === 0 && row.id === defaultMachineId)) best = row;
  }
  return best;
}

function pickLeastBusyRunner(
  db: Db,
  teamId: string,
  eligible: readonly FullMachineRow[],
  defaultMachineId: string | null,
  projectId?: string | null,
): FullMachineRow | undefined {
  const counts = runningWorkerCountsByMachine(db, teamId);
  const load = (row: FullMachineRow) => counts.get(row.id) ?? 0;
  const bestOverall = pickLeastBusyInPool(eligible, load, defaultMachineId);
  if (bestOverall === undefined || projectId == null || projectId === '') return bestOverall;
  const warmPool = eligible.filter((row) => runnerCachesProject(row, projectId));
  if (warmPool.length === 0) return bestOverall;
  const bestWarm = pickLeastBusyInPool(warmPool, load, defaultMachineId);
  if (bestWarm === undefined) return bestOverall;
  const warmLoad = load(bestWarm);
  const overallLoad = load(bestOverall);
  if (warmLoad < WARM_RUNNER_SPILL_LOAD && warmLoad - overallLoad < WARM_AFFINITY_SPILL_DELTA) {
    return bestWarm;
  }
  return bestOverall;
}

export function isRunnerEligibleForDispatch(
  deps: Pick<OarWorkerDispatchDeps, 'db' | 'machineHub' | 'teamId'>,
  runner: FullMachineRow,
  options?: WorkerRunnerSelectionOptions,
): boolean {
  if (!runner.online || !deps.machineHub.isConnected(runner.id)) return false;
  if (runnerOutOfWindow(runner.capabilities, MIN_SUPPORTED_RUNNER_PROTOCOL)) return false;
  if (runnerLowDiskMessage(runner) !== null) return false;
  if (runnerLowMemoryMessage(runner) !== null) return false;
  const runtime = options?.runtime;
  if (runtime !== undefined && runtimeUnsupportedReason(runner, runtime, options?.model) !== null) {
    return false;
  }
  if (runnerDispatchAccountEligibility(deps, runner, options).kind !== 'eligible') {
    return false;
  }
  const required =
    options?.requiredCapabilities !== undefined
      ? options.requiredCapabilities
      : sessionRequiredCapabilities(deps.db, deps.teamId);
  return capabilityMissingLabels(missingCapabilityItems(runner, required)).length === 0;
}

function workerDispatchRunner(
  deps: Pick<OarWorkerDispatchDeps, 'db' | 'machineHub' | 'teamId'>,
  requestedMachineId: string | undefined,
  options?: WorkerRunnerSelectionOptions,
) {
  const selection = tryWorkerDispatchRunner(deps, requestedMachineId, options);
  if (selection.kind === 'offline') throw new HttpError(409, 'No online runner is connected.');
  if (selection.kind === 'rate_limited') {
    const label = vendorDisplayName(selection.vendor);
    throw new HttpError(
      409,
      `All online runners signed in to ${label} are currently rate limited.`,
      'rate_limited',
      { vendor: selection.vendor },
    );
  }
  return selection.runner;
}

/**
 * A `warm_idle` worker lives only in its runner's memory. When the runner is gone (disconnect,
 * crash, restart) there is nothing to relay owner input to, so the session is `disposed` and a
 * follow-up resumes through the cold epoch bump instead of landing on a queue that no longer exists.
 */
export function disposeWarmWorkersWithoutRunner(
  deps: Pick<OarWorkerDispatchDeps, 'db' | 'machineHub'>,
  scope: OarWorkerReconcileScope = {},
): void {
  const filters = [eq(session.kind, 'worker'), eq(session.status, 'warm_idle')];
  if (scope.teamId !== undefined) filters.push(eq(session.teamId, scope.teamId));
  if (scope.machineId !== undefined) filters.push(eq(session.machineId, scope.machineId));
  const now = Date.now();
  for (const row of deps.db
    .select()
    .from(session)
    .where(and(...filters))
    .all()) {
    if (row.machineId !== null && deps.machineHub.isConnected(row.machineId)) continue;
    deps.db
      .update(session)
      .set({ status: 'disposed', closedAt: row.closedAt ?? now, updatedAt: now })
      .where(and(eq(session.id, row.id), eq(session.status, 'warm_idle')))
      .run();
  }
}

function charCount(text: string): number {
  return Array.from(text).length;
}

export function grantWorkerAttachments(
  deps: Pick<OarWorkerDispatchDeps, 'db' | 'teamId'> & {
    store: Pick<OarStreamStore, 'readSessionMetadata' | 'writeSessionMetadata'>;
  },
  sessionId: string,
  opts: { texts?: readonly string[]; attachmentIds?: readonly string[]; verify?: boolean },
): void {
  const found = new Set<string>();
  for (const text of opts.texts ?? []) {
    for (const id of attachmentIdsInUserText(text, deps.teamId)) found.add(id);
  }
  for (const raw of opts.attachmentIds ?? []) {
    const id = normalizeAttachmentIdRef(raw);
    if (id) found.add(id);
  }
  if (found.size === 0) return;

  const existing = deps.store.readSessionMetadata(sessionId);
  const granted = new Set(existing?.grantedAttachmentIds ?? []);
  let changed = false;
  for (const id of found) {
    if (granted.has(id)) continue;
    if (opts.verify) {
      const row = deps.db
        .select({ id: attachment.id })
        .from(attachment)
        .where(and(eq(attachment.id, id), eq(attachment.teamId, deps.teamId)))
        .get();
      if (row === undefined) continue;
    }
    granted.add(id);
    changed = true;
  }
  if (!changed) return;
  deps.store.writeSessionMetadata(sessionId, {
    ...(existing ?? {}),
    grantedAttachmentIds: [...granted],
  });
}

function preserveContinuationPrompt(
  deps: Pick<OarWorkerDispatchDeps, 'store'>,
  sessionId: string,
  prompt: string | undefined,
): void {
  if (prompt === undefined) return;
  const latestMeta = deps.store.readSessionMetadata(sessionId);
  if (latestMeta !== null) deps.store.writeSessionMetadata(sessionId, { ...latestMeta, prompt });
}

/**
 * Persist the dispatch-time prompt facts next to the worker's stream. The runtime
 * stream carries the prompt request and assistant output, but never the appended
 * project context, so the trace reads this sidecar for `promptMeta`.
 */
function recordDispatchMetadata(
  deps: Pick<OarWorkerDispatchDeps, 'db' | 'store' | 'logger'>,
  input: {
    sessionId: string;
    prompt: string;
    workspace?: OarWorkerWorkspace | undefined;
    projectId: string | null;
    model?: string | undefined;
    accountId?: string | undefined;
    appendSystemPrompt: string | null;
    memoryIds: readonly string[];
    memoriesOmitted: number;
  },
): void {
  const projectRow =
    input.projectId === null
      ? undefined
      : deps.db
          .select({ name: project.name, instructions: project.instructions })
          .from(project)
          .where(eq(project.id, input.projectId))
          .get();
  const instructions = projectRow?.instructions ?? null;
  try {
    const existing = deps.store.readSessionMetadata(input.sessionId);
    deps.store.writeSessionMetadata(input.sessionId, {
      ...(existing?.grantedAttachmentIds !== undefined
        ? { grantedAttachmentIds: existing.grantedAttachmentIds }
        : {}),
      ...(existing?.announcedAttachmentIds !== undefined
        ? { announcedAttachmentIds: existing.announcedAttachmentIds }
        : {}),
      ...(existing?.ownerInputs !== undefined ? { ownerInputs: existing.ownerInputs } : {}),
      ...(existing?.pendingShip !== undefined ? { pendingShip: existing.pendingShip } : {}),
      ...(existing?.modelChoice !== undefined ? { modelChoice: existing.modelChoice } : {}),
      prompt: input.prompt,
      ...(input.workspace !== undefined ? { workspace: input.workspace } : {}),
      projectId: input.projectId,
      ...(input.model !== undefined ? { model: input.model } : {}),
      ...(input.accountId !== undefined ? { accountId: input.accountId } : {}),
      appendSystemPrompt:
        input.appendSystemPrompt === null
          ? null
          : {
              present: true,
              chars: charCount(input.appendSystemPrompt),
              sha256: createHash('sha256').update(input.appendSystemPrompt).digest('hex'),
              memoryIds: [...input.memoryIds],
              memoriesOmitted: input.memoriesOmitted,
            },
      projectInstructions:
        projectRow === undefined
          ? null
          : {
              source: 'project.instructions',
              present: (instructions ?? '').trim() !== '',
              chars: charCount(instructions ?? ''),
              name: projectRow.name,
            },
    });
  } catch (error) {
    // The prompt is already on the wire; losing the trace sidecar must not fail the run.
    deps.logger?.warn(
      { component: 'oar-worker-dispatch', event: 'dispatch_metadata_failed', err: error },
      'OAR worker dispatch metadata was not recorded',
    );
  }
}

const UI_PROTOTYPE_PROMPT_RE =
  /html|prototype|mockup|wireframe|原型|交互页|线框|布局方案|方案对比/i;
const UI_PROTOTYPE_WORKER_NOTE = [
  'When delivering a standalone self-contained HTML prototype via `attach_file`, size it for a ~1000px full-bleed canvas with ~48px top-right clearance for the floating expand control.',
  'If the prototype presents options or awaits owner sign-off before coding, call `ask_user` right after `attach_file` (or end your reply with `NEEDS_OWNER: <decision needed>`) so the task stays waiting for the owner instead of being marked finished.',
].join(' ');

function usableLocalPath(path: string | null | undefined): string | undefined {
  if (path === null || path === undefined) return undefined;
  const trimmed = path.trim();
  return trimmed === '' || posix.resolve(trimmed) === '/' ? undefined : path;
}

export type OarWorkerPlacement =
  | { kind: 'repo-worktree'; workspace: OarWorkerWorkspace }
  | { kind: 'scratch' };

function resolveFreshProjectPlacement(db: Db, projectId: string): OarWorkerPlacement {
  const projectRow = db.select().from(project).where(eq(project.id, projectId)).get();
  if (
    projectRow === undefined ||
    projectRow.repoKind === null ||
    projectRow.repoKind === 'hosted'
  ) {
    return { kind: 'scratch' };
  }
  const repo = projectRepoRef(projectRow, '');
  const baseBranch = projectRow.baseBranch?.trim() ? projectRow.baseBranch.trim() : null;
  if (projectRow.repoKind === 'local') {
    const localPath = repo?.kind === 'local' ? usableLocalPath(repo.cloneUrl) : undefined;
    if (localPath === undefined) {
      throw new HttpError(
        409,
        `Project "${projectRow.name}" has no usable local repository path; refusing to run in a scratch folder.`,
        'project_repo_unusable',
      );
    }
    const { landingMode } = projectMergeConfigSchema.parse(projectRow.autonomy ?? {});
    return {
      kind: 'repo-worktree',
      workspace: {
        repoKind: 'local',
        projectId,
        localPath,
        baseBranch,
        ...(landingMode !== 'branch' ? { landingMode } : {}),
      },
    };
  }
  if (projectRow.repoKind === 'github') {
    if (repo?.kind !== 'github') {
      throw new HttpError(
        409,
        `Project "${projectRow.name}" has no usable GitHub repository configured; refusing to run in a scratch folder.`,
        'project_repo_unusable',
      );
    }
    const { landingMode } = projectMergeConfigSchema.parse(projectRow.autonomy ?? {});
    return {
      kind: 'repo-worktree',
      workspace: {
        repoKind: 'github',
        projectId,
        cloneUrl: repo.cloneUrl,
        baseBranch,
        ...(landingMode !== 'branch' ? { landingMode } : {}),
      },
    };
  }
  return { kind: 'scratch' };
}

/**
 * The single server-side placement decision for a worker session. A recorded
 * workspace wins so follow-up epochs resume where the session started; a local
 * or github project otherwise gets a runner-prepared worktree, a misconfigured
 * repo project is refused rather than dropped into scratch, and non-repo work
 * gets runner-owned per-session scratch.
 */
export function resolveOarWorkerPlacement(
  deps: Pick<OarWorkerDispatchDeps, 'db' | 'store'>,
  input: {
    sessionId: string;
    projectId: string | null;
  },
): OarWorkerPlacement {
  const metadata = deps.store.readSessionMetadata(input.sessionId);
  if (metadata?.workspace !== undefined) {
    return { kind: 'repo-worktree', workspace: metadata.workspace };
  }
  if (metadata?.prompt !== undefined) return { kind: 'scratch' };
  if (input.projectId !== null) {
    return resolveFreshProjectPlacement(deps.db, input.projectId);
  }
  return { kind: 'scratch' };
}

export function buildLazySkillsIndexBlock(
  skills: ReadonlyArray<{ id: string; name: string; description?: string | null }>,
): string {
  if (skills.length === 0) return '';
  const lines = skills.map((s) => {
    const desc = s.description ? ` — ${s.description}` : '';
    return `- ${s.name}${desc} (URI: skill://${s.id}/SKILL.md)`;
  });
  return [
    '## Available Skills (Lazy Index)',
    'Load full skill instructions only when relevant to the task via skill://<id>/SKILL.md:',
    ...lines,
  ].join('\n');
}

export function buildOarWorkerEventPlan(
  deps: Pick<
    OarWorkerDispatchDeps,
    'db' | 'store' | 'secretBox' | 'dataDir' | 'logger' | 'githubAppIdentity'
  >,
  input: {
    sessionId: string;
    runtime: MachineOarWorkerEvent['runtime'];
    runEpoch: number;
    clientMessageId: string;
    prompt: string;
    promptOrigin?: InputOrigin | undefined;
    projectId: string | null;
    runner: { id: string; name: string } | null;
    model?: string | undefined;
    effort?: string | undefined;
    accountId?: string | undefined;
    ship?: OarWorkerShipSpec | undefined;
    helperPolicy?: HelperPolicy | undefined;
  },
): { event: MachineOarWorkerEvent; recordMetadata: () => void } {
  const row = deps.db
    .select({ teamId: session.teamId, kind: session.kind })
    .from(session)
    .where(eq(session.id, input.sessionId))
    .get();
  if (row === undefined) throw notFound(`OAR session ${input.sessionId}`);
  const taskTitle =
    deps.db
      .select({ title: todo.title })
      .from(todo)
      .where(and(eq(todo.latestBuildId, input.sessionId), eq(todo.teamId, row.teamId)))
      .get()?.title ?? undefined;
  const existingMeta = deps.store.readSessionMetadata(input.sessionId);
  const resolvedRaw =
    input.model !== undefined || input.effort !== undefined || input.accountId !== undefined
      ? { model: input.model, effort: input.effort, accountId: input.accountId }
      : existingMeta?.model !== undefined ||
          existingMeta?.accountId !== undefined ||
          existingMeta?.prompt !== undefined
        ? { model: existingMeta.model, effort: undefined, accountId: existingMeta.accountId }
        : resolveWorkerRoute(deps.db, row.teamId, input.runtime);
  const resolved = {
    ...resolvedRaw,
    ...(resolvedRaw.model !== undefined
      ? { model: canonicalHarnessWireModel(input.runtime, resolvedRaw.model) }
      : {}),
  };
  const placement = workspaceOnRunner(deps, {
    sessionId: input.sessionId,
    projectId: input.projectId,
    runnerId: input.runner?.id ?? null,
  });
  if (placement === 'unreachable') throw workspaceUnreachableError(input.runner);
  const projectId = input.projectId;
  const effectiveHelperPolicy: HelperPolicy =
    row.kind === 'worker' ? (input.helperPolicy ?? DEFAULT_HELPER_POLICY) : 'none';
  const promptContext = buildOarAppendSystemPrompt(deps.db, {
    teamId: row.teamId,
    agentId: null,
    projectId,
    helperPolicy: effectiveHelperPolicy,
  });
  const skillsDir = deps.dataDir ? join(deps.dataDir, 'skills') : null;
  const localSkills = skillsDir && existsSync(skillsDir) ? scanLocalSkills(skillsDir) : [];
  const stateRows = deps.db.select().from(skillState).all();
  const stateById = new Map(stateRows.map((r) => [r.skillId, r]));
  const enabledSkills = localSkills.filter(
    (sk: { id: string; name: string; description?: string | null }) => {
      const st = stateById.get(sk.id);
      return !st?.archivedAt && (st?.enabled ?? true);
    },
  );
  const lazySkillsBlock = buildLazySkillsIndexBlock(enabledSkills);
  const baseAppendPrompt =
    [promptContext.appendSystemPrompt, lazySkillsBlock]
      .filter((part): part is string => Boolean(part?.trim()))
      .join('\n\n') || null;
  const appendSystemPrompt = UI_PROTOTYPE_PROMPT_RE.test(input.prompt)
    ? baseAppendPrompt === null
      ? UI_PROTOTYPE_WORKER_NOTE
      : `${baseAppendPrompt}\n\n${UI_PROTOTYPE_WORKER_NOTE}`
    : baseAppendPrompt;
  const grantedEnv = workerDispatchEnv(deps.db, deps.secretBox, row.teamId, projectId);
  const env =
    grantedEnv === undefined
      ? undefined
      : Object.fromEntries(
          Object.entries(grantedEnv).filter(
            ([key]) => key !== 'PI_CODING_AGENT_DIR' && key !== 'OAR_PI_AGENT_DIR',
          ),
        );
  const workspace = placement.kind === 'repo-worktree' ? placement.workspace : undefined;
  const event = machineOarWorkerEventSchema.parse({
    type: 'oar.worker',
    sessionId: input.sessionId,
    runtime: input.runtime,
    prompt: input.prompt,
    ...(input.promptOrigin !== undefined ? { promptOrigin: input.promptOrigin } : {}),
    ...(workspace !== undefined ? { workspace } : {}),
    runEpoch: input.runEpoch,
    clientMessageId: input.clientMessageId,
    ...(appendSystemPrompt !== null ? { appendSystemPrompt } : {}),
    ...(env !== undefined ? { env } : {}),
    secretNames: workerDispatchSecretNames(deps.db, row.teamId, projectId),
    ...(resolved.model !== undefined ? { model: resolved.model } : {}),
    ...(resolved.effort !== undefined ? { effort: resolved.effort } : {}),
    ...(resolved.accountId !== undefined ? { accountId: resolved.accountId } : {}),
    commitIdentity: resolveCommitIdentity(deps, row.teamId),
    ...(taskTitle !== undefined ? { taskTitle } : {}),
    ...(input.ship !== undefined ? { ship: input.ship } : {}),
    helperPolicy: effectiveHelperPolicy,
  });
  return {
    event,
    recordMetadata: () => {
      recordDispatchMetadata(deps, {
        sessionId: input.sessionId,
        prompt: input.prompt,
        ...(workspace !== undefined ? { workspace } : {}),
        projectId,
        model: resolved.model,
        accountId: resolved.accountId,
        appendSystemPrompt,
        memoryIds: promptContext.memoryIds,
        memoriesOmitted: promptContext.memoriesOmitted,
      });
    },
  };
}

export function buildOarWorkerEvent(
  deps: Pick<
    OarWorkerDispatchDeps,
    'db' | 'store' | 'secretBox' | 'dataDir' | 'logger' | 'githubAppIdentity'
  >,
  input: {
    sessionId: string;
    runtime: MachineOarWorkerEvent['runtime'];
    runEpoch: number;
    clientMessageId: string;
    prompt: string;
    projectId: string | null;
    runner: { id: string; name: string } | null;
    model?: string | undefined;
    effort?: string | undefined;
    accountId?: string | undefined;
    ship?: OarWorkerShipSpec | undefined;
    helperPolicy?: HelperPolicy | undefined;
  },
): MachineOarWorkerEvent {
  const plan = buildOarWorkerEventPlan(deps, input);
  plan.recordMetadata();
  return plan.event;
}

export function workspaceOnRunner(
  deps: Pick<OarWorkerDispatchDeps, 'db' | 'store'>,
  input: { sessionId: string | null; projectId: string | null; runnerId: string | null },
): OarWorkerPlacement | 'unreachable' {
  const placement =
    input.sessionId !== null
      ? resolveOarWorkerPlacement(deps, { sessionId: input.sessionId, projectId: input.projectId })
      : input.projectId !== null
        ? resolveFreshProjectPlacement(deps.db, input.projectId)
        : ({ kind: 'scratch' } as const);
  if (placement.kind !== 'repo-worktree' || placement.workspace.repoKind !== 'local') {
    return placement;
  }
  const { workspace } = placement;
  const holder = deps.db
    .select({ localMachineId: project.localMachineId })
    .from(project)
    .where(eq(project.id, workspace.projectId))
    .get()?.localMachineId;
  if (input.runnerId === null || holder === null || holder === undefined) return placement;
  if (holder === input.runnerId) return placement;
  const rawOriginUrl = readLocalCheckoutOriginUrl(workspace.localPath);
  if (rawOriginUrl === null) return 'unreachable';
  const parsedGithub = parseGithubRepoInput(rawOriginUrl);
  const cloneUrl = parsedGithub !== null ? githubCloneUrl(parsedGithub) : rawOriginUrl;
  return {
    kind: 'repo-worktree',
    workspace: {
      repoKind: 'github',
      projectId: workspace.projectId,
      cloneUrl,
      baseBranch: workspace.baseBranch ?? null,
      ...(workspace.landingMode !== undefined ? { landingMode: workspace.landingMode } : {}),
    },
  };
}

export function sessionWorkspaceOnRunner(
  deps: Pick<OarWorkerDispatchDeps, 'db' | 'store'>,
  row: { id: string; machineId: string | null; runEpoch: number },
  projectId: string | null,
  runnerId: string,
): OarWorkerPlacement | 'unreachable' {
  const placement = workspaceOnRunner(deps, { sessionId: row.id, projectId, runnerId });
  if (placement === 'unreachable' || runnerId === row.machineId) return placement;
  if (placement.kind === 'repo-worktree' && placement.workspace.repoKind === 'local') {
    const holder = deps.db
      .select({ localMachineId: project.localMachineId })
      .from(project)
      .where(eq(project.id, placement.workspace.projectId))
      .get()?.localMachineId;
    if (holder !== runnerId) {
      if (holder !== null && holder !== undefined) return 'unreachable';
      const runnerKind = deps.db
        .select({ kind: machine.kind })
        .from(machine)
        .where(eq(machine.id, runnerId))
        .get()?.kind;
      if (runnerKind !== 'local') return 'unreachable';
    }
  }
  const records = deps.store.readAll(row.id);
  if (!records.some((record) => record.kind === 'assistant' || record.kind === 'tool')) {
    return placement;
  }
  if (placement.kind !== 'repo-worktree') return 'unreachable';
  const receipt = gitReceiptOfEpoch(records, row.runEpoch);
  return receipt !== null && gitReceiptDelivered(receipt) ? placement : 'unreachable';
}

function workspaceUnreachableError(runner: { id: string; name: string } | null): HttpError {
  return new HttpError(
    409,
    `This task's project folder is on another machine and has no git origin that "${runner?.name ?? 'this runner'}" could clone (reason: project-on-other-machine).`,
    'project-on-other-machine',
    runner === null ? undefined : { machineId: runner.id },
  );
}

export function runnerRef(db: Db, machineId: string): { id: string; name: string } {
  const row = db.select().from(machine).where(eq(machine.id, machineId)).get();
  return { id: machineId, name: row === undefined ? machineId : machineRowDisplayName(row) };
}

async function resolveLocalProjectDispatchTarget(
  deps: Pick<OarWorkerDispatchDeps, 'db' | 'store' | 'machineHub' | 'teamId'>,
  input: {
    projectId: string | null;
    requestedMachineId: string | undefined;
    runtime: HarnessRuntime;
    explicitAccountId?: string | undefined;
    model?: string | undefined;
    requiredCapabilities?: RequiredCapabilities | null | undefined;
  },
): Promise<{
  runner: FullMachineRow | null;
  rateLimited?: { vendor: AccountVendor | null; limitedUntil: number | null } | undefined;
}> {
  const runnerOptions: WorkerRunnerSelectionOptions = {
    runtime: input.runtime,
    ...(input.explicitAccountId !== undefined
      ? { explicitAccountId: input.explicitAccountId }
      : {}),
    model: input.model,
    requiredCapabilities: input.requiredCapabilities,
    projectId: input.projectId,
  };
  const unwrapSelection = (selection: WorkerRunnerSelectionResult) => {
    if (selection.kind === 'selected') return { runner: selection.runner };
    if (selection.kind === 'rate_limited') {
      return {
        runner: null,
        rateLimited: { vendor: selection.vendor, limitedUntil: selection.limitedUntil },
      };
    }
    return { runner: null };
  };
  if (input.projectId === null) {
    return unwrapSelection(tryWorkerDispatchRunner(deps, input.requestedMachineId, runnerOptions));
  }
  const freshPlacement = resolveFreshProjectPlacement(deps.db, input.projectId);
  const projectRow = deps.db.select().from(project).where(eq(project.id, input.projectId)).get();
  if (
    projectRow === undefined ||
    projectRow.repoKind !== 'local' ||
    freshPlacement.kind !== 'repo-worktree' ||
    freshPlacement.workspace.repoKind !== 'local'
  ) {
    return unwrapSelection(tryWorkerDispatchRunner(deps, input.requestedMachineId, runnerOptions));
  }

  if (projectRow.localMachineId === null) {
    if (input.requestedMachineId !== undefined) {
      return unwrapSelection(
        tryWorkerDispatchRunner(deps, input.requestedMachineId, runnerOptions),
      );
    }
    const localRunner = deps.db
      .select()
      .from(machine)
      .where(
        and(eq(machine.teamId, deps.teamId), eq(machine.kind, 'local'), isNull(machine.retiredAt)),
      )
      .all()
      .find(
        (row) => row.acceptsAutoDispatch && isRunnerEligibleForDispatch(deps, row, runnerOptions),
      );
    if (localRunner !== undefined) {
      return { runner: localRunner };
    }
    throw new HttpError(
      409,
      `local project "${projectRow.name}" has no runner bound; pick which runner holds ${freshPlacement.workspace.localPath} in project settings`,
      'project-local-machine-unset',
    );
  }

  const ownerMachineId = projectRow.localMachineId;
  const ownerRow = deps.db
    .select()
    .from(machine)
    .where(
      and(
        eq(machine.id, ownerMachineId),
        eq(machine.teamId, deps.teamId),
        isNull(machine.retiredAt),
      ),
    )
    .get();
  const ownerName = ownerRow?.name ?? ownerMachineId;

  let selection: WorkerRunnerSelectionResult;
  if (input.requestedMachineId === undefined) {
    if (
      ownerRow?.acceptsAutoDispatch &&
      isRunnerEligibleForDispatch(deps, ownerRow, runnerOptions)
    ) {
      const counts = runningWorkerCountsByMachine(deps.db, deps.teamId);
      if ((counts.get(ownerRow.id) ?? 0) === 0) return { runner: ownerRow };
      const projectId = input.projectId;
      const leastBusy = tryWorkerDispatchRunner(deps, undefined, {
        ...runnerOptions,
        tieBreakMachineId: ownerRow.id,
        placesWorkspace: (runner) =>
          workspaceOnRunner(deps, { sessionId: null, projectId, runnerId: runner.id }) !==
          'unreachable',
      });
      return { runner: leastBusy.kind === 'selected' ? leastBusy.runner : ownerRow };
    }
    selection = tryWorkerDispatchRunner(deps, undefined, runnerOptions);
  } else {
    selection = tryWorkerDispatchRunner(deps, input.requestedMachineId, runnerOptions);
  }

  if (selection.kind !== 'selected') {
    return unwrapSelection(selection);
  }
  const runner = selection.runner;
  if (runner.id === ownerMachineId) {
    return { runner };
  }

  if (
    workspaceOnRunner(deps, {
      sessionId: null,
      projectId: input.projectId,
      runnerId: runner.id,
    }) !== 'unreachable'
  ) {
    return { runner };
  }

  if (
    input.requestedMachineId === undefined &&
    ownerRow !== undefined &&
    ownerRow.online &&
    deps.machineHub.isConnected(ownerRow.id)
  ) {
    const ownerSelection = tryWorkerDispatchRunner(deps, ownerMachineId, runnerOptions);
    if (ownerSelection.kind === 'rate_limited') {
      return unwrapSelection(ownerSelection);
    }
  }

  throw new HttpError(
    409,
    `Project "${projectRow.name}" is local to machine "${ownerName}" (${ownerMachineId}) and has no git origin to clone on another machine (reason: project-on-other-machine). Tell the owner that this project lives on "${ownerName}" and cannot run until "${ownerName}" is online or the repository has a git origin.`,
    'project-on-other-machine',
    { machineId: ownerMachineId },
  );
}

export type WorkerModelFallback = NonNullable<OarWorkerDispatchResponse['modelFallback']>;

type DispatchTarget = Awaited<ReturnType<typeof resolveLocalProjectDispatchTarget>>;

const UNAVAILABLE_DISPATCH_REASONS: ReadonlySet<string> = new Set([
  'no-signed-in-runner',
  'runtime_unsupported',
]);

function unavailableForRoute(error: unknown): boolean {
  return (
    error instanceof HttpError &&
    error.reason !== undefined &&
    UNAVAILABLE_DISPATCH_REASONS.has(error.reason)
  );
}

export const DEFAULT_QUOTA_COOLDOWN_MS = 60_000;

export function providerQuotaCooldownUntil(
  db: Db,
  teamId: string,
  providerKey: string,
  now = nowMs(),
): number | null {
  const row = db
    .select()
    .from(providerCredentialState)
    .where(
      and(
        eq(providerCredentialState.provider, providerKey),
        eq(providerCredentialState.credentialFingerprint, `${teamId}:${providerKey}`),
      ),
    )
    .get();
  if (row === undefined || row.state !== 'usage_limit') return null;
  const until =
    typeof row.resetAt === 'number' && Number.isFinite(row.resetAt)
      ? row.resetAt
      : row.updatedAt + DEFAULT_QUOTA_COOLDOWN_MS;
  return until > now ? until : null;
}

function runnerAccountScopedForTeamCooldown(
  db: Db,
  teamId: string,
  runtime: HarnessRuntime | undefined,
): boolean {
  if (runtime === undefined) return false;
  const vendor = accountVendorOfHarnessRuntime(runtime);
  if (vendor === null) return false;
  if (vendor !== 'claude') return true;
  return db
    .select({ capabilities: machine.capabilities })
    .from(machine)
    .where(and(eq(machine.teamId, teamId), eq(machine.online, true), isNull(machine.retiredAt)))
    .all()
    .some((row) => row.capabilities?.accounts?.claude !== undefined);
}

export function teamWideProviderQuotaCooldownUntil(
  db: Db,
  teamId: string,
  providerKey: string,
  now = nowMs(),
  runtime?: HarnessRuntime,
): number | null {
  const row = db
    .select()
    .from(providerCredentialState)
    .where(
      and(
        eq(providerCredentialState.provider, providerKey),
        eq(providerCredentialState.credentialFingerprint, `${teamId}:${providerKey}`),
      ),
    )
    .get();
  if (row === undefined || row.state !== 'usage_limit') return null;
  if (row.detail?.machineId != null) return null;
  if (
    row.detail?.failure !== 'billing' &&
    runnerAccountScopedForTeamCooldown(db, teamId, runtime)
  ) {
    return null;
  }
  const until =
    typeof row.resetAt === 'number' && Number.isFinite(row.resetAt)
      ? row.resetAt
      : row.updatedAt + DEFAULT_QUOTA_COOLDOWN_MS;
  return until > now ? until : null;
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
        return {
          runner: null,
          rateLimited: {
            vendor: accountVendorOfHarnessRuntime(route.runtime),
            limitedUntil: cooldownUntil,
          },
        };
      }
    }
    return resolveLocalProjectDispatchTarget(deps, {
      ...input,
      runtime: route.runtime,
      model: route.model,
    });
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
              'project_max_concurrent',
            );
          }
        }
      }
      const requestedAccountId = body.accountId?.trim() || undefined;
      const candidates = resolveWorkerRouteCandidates(deps.db, deps.teamId, {
        ...(body.runtime !== undefined ? { explicitRuntime: body.runtime } : {}),
        overrideModel: body.routeOverrideModel ?? null,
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
      const dedupKey = dispatchFingerprint({
        teamId: deps.teamId,
        parentChiefThreadId: body.parentChiefThreadId ?? null,
        projectId,
        runtime: route.runtime,
        model: route.model,
        prompt: body.prompt,
      });
      const guardStore = dispatchGuardStoreOf(deps.db);
      const currentTime = nowMs();
      const breaker = guardStore.deterministicFailureBreaker.get(dedupKey);
      if (breaker !== undefined) {
        if (currentTime - breaker.recordedAt <= DETERMINISTIC_CIRCUIT_BREAKER_WINDOW_MS) {
          throw new HttpError(
            400,
            `Circuit breaker open: identical dispatch already failed with a deterministic validation/parameter error (${breaker.error}). Call list_models to verify valid model IDs or change the task parameters before retrying.`,
          );
        }
        guardStore.deterministicFailureBreaker.delete(dedupKey);
      }
      if (body.clientMessageId === undefined && body.parentChiefThreadId) {
        const activeEntry = guardStore.activeDispatchIndex.get(dedupKey);
        if (activeEntry !== undefined) {
          if (currentTime - activeEntry.recordedAt <= ACTIVE_DISPATCH_DEDUP_WINDOW_MS) {
            const activeRow = sessionRow(deps.db, activeEntry.sessionId);
            if (activeRow !== undefined && ACTIVE_DEDUP_STATUSES.includes(activeRow.status)) {
              return { row: activeRow, created: false };
            }
          }
          guardStore.activeDispatchIndex.delete(dedupKey);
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
      } catch {
        // Attachment grants are best-effort; dispatch must not fail on grant scan.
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
        projectId,
        runner,
        model: route.model,
        ...(route.effort !== undefined ? { effort: route.effort } : {}),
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
      if (runner === null) {
        const parked = await deps.store.updateSessionStatus({
          sessionId: row.id,
          status: 'parked_offline',
        });
        return { row: parked, created: true };
      }
      if (runner.kind === 'remote') {
        assertNoServerFilesystemPathInRemoteDispatch(event, [deps.dataDir]);
      }
      if (!deps.machineHub.sendToMachine(runner.id, event)) {
        await deps.store.updateSessionStatus({ sessionId: row.id, status: 'failed' });
        throw new HttpError(409, 'Runner is offline.');
      }
      if (body.parentChiefThreadId) {
        guardStore.activeDispatchIndex.set(dedupKey, {
          teamId: deps.teamId,
          sessionId: row.id,
          recordedAt: nowMs(),
        });
      }
      return { row, created: true };
    },
  );
  const row = dispatch.row;
  if (row.machineId === null && row.status !== 'parked_offline' && row.status !== 'rate_limited') {
    throw new Error(`OAR worker session ${row.id} has no runner`);
  }
  const dispatchedVendor = accountVendorOfHarnessRuntime(row.runtime);
  const dispatchedAccountId =
    dispatchedVendor !== null
      ? deps.store.readSessionMetadata(row.id)?.accountId?.trim()
      : undefined;
  return oarWorkerDispatchResponseSchema.parse({
    requestId: body.clientMessageId ?? row.id,
    workerSessionId: row.id,
    machineId: row.machineId,
    status: row.status,
    ...(dispatchedFallback !== undefined ? { modelFallback: dispatchedFallback } : {}),
    session:
      dispatchedVendor !== null && dispatchedAccountId
        ? { ...row, account: { vendor: dispatchedVendor, accountId: dispatchedAccountId } }
        : row,
  });
}

/**
 * Deliver queued `parked_offline` OAR worker sessions (created when no runner was
 * connected) to a newly connected runner within the supported protocol window.
 */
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
        isNull(session.machineId),
      ),
    )
    .orderBy(asc(session.createdAt))
    .all();

  let resumed = 0;
  for (const row of parkedRows) {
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
    const prompt = meta.prompt;
    const now = nowMs();
    const claimed = deps.db
      .update(session)
      .set({ machineId: runner.id, status: 'opening', updatedAt: now })
      .where(
        and(
          eq(session.id, row.id),
          eq(session.status, 'parked_offline'),
          isNull(session.machineId),
        ),
      )
      .run();
    if (claimed.changes !== 1) continue;

    const effectiveAccountId =
      meta.accountId ?? workerAccountOnRunner(deps, runner, row.runtime, meta.model);
    const event = buildOarWorkerEvent(deps, {
      sessionId: row.id,
      runtime: row.runtime,
      runEpoch: row.runEpoch,
      clientMessageId: row.dispatchClientMessageId ?? row.id,
      prompt,
      projectId,
      runner,
      ...(meta.model !== undefined ? { model: meta.model } : {}),
      ...(effectiveAccountId !== undefined ? { accountId: effectiveAccountId } : {}),
    });
    if (!deps.machineHub.sendToMachine(runner.id, event)) {
      deps.db
        .update(session)
        .set({ machineId: null, status: 'parked_offline', updatedAt: nowMs() })
        .where(and(eq(session.id, row.id), eq(session.machineId, runner.id)))
        .run();
      continue;
    }
    deps.db
      .update(todo)
      .set({ phase: 'building', phaseAt: now, lastRunAt: now })
      .where(and(eq(todo.latestBuildId, row.id), eq(todo.phase, 'queued')))
      .run();
    resumed += 1;
  }
  return resumed;
}

/**
 * Continue a parked worker on the metered provider the owner just allowed. The
 * session keeps its id and stream; only the runtime/model, run epoch and runner
 * change, so the task's history and workspace stay in one place.
 */
export function redispatchMeteredWorker(
  deps: OarWorkerDispatchDeps,
  plan: MeteredDispatchPlan,
): { runEpoch: number } {
  const row = sessionRow(deps.db, plan.sessionId);
  if (row === undefined || row.teamId !== deps.teamId) {
    throw notFound(`OAR session ${plan.sessionId}`);
  }
  if (row.kind !== 'worker') {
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
      deps.db
        .update(session)
        .set({
          runtime: plan.runtime,
          status: 'opening',
          runEpoch,
          machineId: runner.id,
          runtimeSessionId: null,
          closedAt: null,
          updatedAt: nowMs(),
        })
        .where(eq(session.id, row.id))
        .run();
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

const lastRunnerBootId = new Map<string, string>();

const LIVE_STATUSES_FOR_RECONCILE = new Set([
  'opening',
  'active',
  'warm_idle',
  'stopping',
  'waiting_approval',
  'waiting_question',
  'needs_attention',
  'rate_limited',
  'parked_offline',
]);

const WAITING_HOLD = new Set(['waiting_approval', 'waiting_question', 'rate_limited']);

export interface PresenceReconcileResult {
  interrupted: Array<{
    sessionId: string;
    fromStatus: string;
    status: 'completed' | 'interrupted';
  }>;
  unparked: string[];
  actions: Array<
    | {
        type: 'close';
        sessionId: string;
        runEpoch: number;
        reason: 'session_closed' | 'stale_run_epoch' | 'stopping' | 'foreign' | 'duplicate';
      }
    | { type: 'accept_terminal'; sessionId: string; runEpoch: number }
  >;
}

function noteLossAndMaybeInterrupt(
  db: Db,
  row: SessionRow,
  now: number,
  options: { hadEpochProgress?: boolean } = {},
): 'redispatch' | 'interrupted' {
  const baseLoss = options.hadEpochProgress ? 0 : (row.dispatchLossCount ?? 0);
  const nextLoss = baseLoss + 1;
  if (nextLoss >= 2) {
    db.update(session)
      .set({
        dispatchLossCount: nextLoss,
        status: 'interrupted',
        closedAt: row.closedAt ?? now,
        updatedAt: now,
      })
      .where(eq(session.id, row.id))
      .run();
    return 'interrupted';
  }
  db.update(session)
    .set({ dispatchLossCount: nextLoss, updatedAt: now })
    .where(eq(session.id, row.id))
    .run();
  return 'redispatch';
}

export function reconcileOarWorkerPresence(
  deps: OarWorkerDispatchDeps,
  input: {
    machineId: string;
    bootId?: string;
    held?: Array<{ sessionId: string; runEpoch: number; phase: string; terminal?: boolean }>;
  },
): PresenceReconcileResult {
  const actions: PresenceReconcileResult['actions'] = [];
  const machineId = input.machineId;
  const held = input.held ?? [];
  const heldBySession = new Map<string, { runEpoch: number; phase: string; terminal?: boolean }>();
  for (const h of held) heldBySession.set(h.sessionId, h);

  const bootChanged =
    input.bootId !== undefined && lastRunnerBootId.get(machineId) !== input.bootId;
  if (input.bootId !== undefined) lastRunnerBootId.set(machineId, input.bootId);

  // Accept held terminal reports through the normal status path (rule 5/8).
  for (const h of held) {
    if (!h.terminal) continue;
    const row = deps.db.select().from(session).where(eq(session.id, h.sessionId)).get();
    if (!row || row.machineId !== machineId) {
      actions.push({
        type: 'close',
        sessionId: h.sessionId,
        runEpoch: h.runEpoch,
        reason: 'foreign',
      });
      continue;
    }
    if (row.runEpoch !== h.runEpoch) {
      actions.push({
        type: 'close',
        sessionId: h.sessionId,
        runEpoch: h.runEpoch,
        reason: 'stale_run_epoch',
      });
      continue;
    }
    if (
      row.status === 'completed' ||
      row.status === 'failed' ||
      row.status === 'disposed' ||
      row.status === 'interrupted'
    ) {
      actions.push({
        type: 'close',
        sessionId: h.sessionId,
        runEpoch: h.runEpoch,
        reason: 'session_closed',
      });
      continue;
    }
    // Terminal held at current epoch: accept through status path by marking failed when no richer terminal is known.
    try {
      void deps.store.updateSessionStatus({ sessionId: row.id, status: 'failed' });
    } catch {
      // stale/closed - ignore
    }
    actions.push({
      type: 'close',
      sessionId: h.sessionId,
      runEpoch: h.runEpoch,
      reason: 'session_closed',
    });
  }

  // Reconcile server-live sessions that runner no longer holds.
  const rows = deps.db
    .select()
    .from(session)
    .where(
      and(
        eq(session.teamId, deps.teamId),
        eq(session.kind, 'worker'),
        eq(session.machineId, machineId),
      ),
    )
    .all();
  const now = nowMs();
  const finishedTurns = new Map<string, 'completed' | 'failed'>();
  const statusBefore = new Map(rows.map((row) => [row.id, row.status]));
  for (const row of rows) {
    if (!LIVE_STATUSES_FOR_RECONCILE.has(row.status)) continue;
    const heldInfo = heldBySession.get(row.id);
    if (heldInfo && heldInfo.runEpoch === row.runEpoch) {
      if (row.status === 'opening' && heldInfo.phase === 'opening') {
        deps.db
          .update(session)
          .set({ updatedAt: now })
          .where(and(eq(session.id, row.id), eq(session.status, 'opening')))
          .run();
      }
      if (row.status === 'parked_offline') {
        const restoredStatus =
          heldInfo.phase === 'opening'
            ? 'opening'
            : heldInfo.phase === 'warm_idle'
              ? 'warm_idle'
              : 'active';
        deps.db
          .update(session)
          .set({ status: restoredStatus, updatedAt: now })
          .where(
            and(
              eq(session.id, row.id),
              eq(session.runEpoch, row.runEpoch),
              eq(session.status, 'parked_offline'),
            ),
          )
          .run();
      }
      if (row.status === 'stopping') {
        actions.push({
          type: 'close',
          sessionId: row.id,
          runEpoch: row.runEpoch,
          reason: 'stopping',
        });
      }
      continue;
    }
    if (heldInfo && heldInfo.runEpoch !== row.runEpoch) {
      actions.push({
        type: 'close',
        sessionId: row.id,
        runEpoch: heldInfo.runEpoch,
        reason: 'stale_run_epoch',
      });
      // fallthrough: server's current epoch not held
    }

    // Runner does not hold the server's current epoch.
    if (row.status === 'stopping') {
      // stopping: tell runner to close; server-side timeout will handle.
      actions.push({
        type: 'close',
        sessionId: row.id,
        runEpoch: row.runEpoch,
        reason: 'stopping',
      });
      continue;
    }
    if (WAITING_HOLD.has(row.status)) {
      // Keep waiting/rate_limited truthful. Do not redispatch, do not synthesize input.
      continue;
    }
    if (row.status === 'needs_attention' || row.status === 'interrupted') continue;

    // opening/active/warm_idle/parked_offline: needs re-dispatch, dispose, or resend.
    const lost = bootChanged || !heldInfo;
    if (!lost) continue;

    const pendingFollowups = listPendingFollowupsForSession(deps.db, row.id).filter(
      (f) => f.targetEpoch === row.runEpoch,
    );

    if (row.status === 'warm_idle') {
      deps.db
        .update(session)
        .set({ status: 'disposed', closedAt: row.closedAt ?? now, updatedAt: now })
        .where(and(eq(session.id, row.id), eq(session.runEpoch, row.runEpoch)))
        .run();
      for (const f of pendingFollowups) {
        if (f.state === 'resuming' && epochHasRecords(deps.store, row.id, row.runEpoch)) {
          updateFollowup(deps.db, f.id, { state: 'delivered', userRecordEmitted: 1 });
        } else {
          updateFollowup(deps.db, f.id, { state: 'queued_offline', targetEpoch: null });
        }
      }
      continue;
    }

    // Unacknowledged dispatch (opening) resent at same epoch.
    if (row.status === 'opening') {
      const meta = deps.store.readSessionMetadata(row.id);
      markProvenResumingFollowupsDelivered(deps, row.id, row.runEpoch);
      const openingFollowups = listPendingFollowupsForSession(deps.db, row.id).filter(
        (f) => f.targetEpoch === row.runEpoch,
      );
      const resuming = openingFollowups.find((f) => f.state === 'resuming');
      const promptText =
        resuming?.text ??
        (typeof meta?.prompt === 'string' && meta.prompt.trim() !== '' ? meta.prompt : undefined);
      if (!promptText) {
        deps.db
          .update(session)
          .set({ status: 'interrupted', closedAt: row.closedAt ?? now, updatedAt: now })
          .where(and(eq(session.id, row.id), eq(session.runEpoch, row.runEpoch)))
          .run();
        for (const f of openingFollowups) {
          updateFollowup(deps.db, f.id, { state: 'queued_offline', targetEpoch: null });
        }
        continue;
      }
      const pendingShip =
        resuming === undefined
          ? undefined
          : shipSpecForClientMessage(meta, resuming.clientMessageId);
      const event = buildOarWorkerEvent(deps, {
        sessionId: row.id,
        runtime: row.runtime,
        runEpoch: row.runEpoch,
        clientMessageId:
          resuming?.clientMessageId ??
          row.dispatchClientMessageId ??
          `${row.id}:resend:${row.runEpoch}`,
        prompt: promptText,
        projectId: meta?.projectId ?? null,
        runner: runnerRef(deps.db, machineId),
        ...(meta?.model !== undefined ? { model: meta.model } : {}),
        ...(meta?.accountId !== undefined ? { accountId: meta.accountId } : {}),
        ...(pendingShip !== undefined ? { ship: pendingShip } : {}),
      });
      if (deps.machineHub.isConnected(machineId)) deps.machineHub.sendToMachine(machineId, event);
      continue;
    }

    // active/parked_offline lost by runner: re-dispatch at epoch+1, or interrupt on second loss.
    if (row.status === 'active' || row.status === 'parked_offline') {
      const meta = deps.store.readSessionMetadata(row.id);
      const nextEpoch = row.runEpoch + 1;
      const boundaryOutcome = epochEndedAtTurnBoundary(deps.store, row.id, row.runEpoch);
      if (boundaryOutcome !== null) {
        finishedTurns.set(row.id, boundaryOutcome);
        deps.db.transaction(
          () => {
            const closed = deps.db
              .update(session)
              .set({
                status: boundaryOutcome === 'completed' ? 'completed' : 'interrupted',
                closedAt: row.closedAt ?? now,
                updatedAt: now,
              })
              .where(and(eq(session.id, row.id), eq(session.runEpoch, row.runEpoch)))
              .run();
            if (closed.changes !== 1) return;
            retargetFollowupsForEpochRestart(deps.db, {
              sessionId: row.id,
              fromEpoch: row.runEpoch,
              nextEpoch,
            });
          },
          { behavior: 'immediate' },
        );
        continue;
      }
      const committed = deps.db.transaction(
        () => {
          markProvenResumingFollowupsDelivered(deps, row.id, row.runEpoch);
          const hadEpochProgress = epochHasRecords(deps.store, row.id, row.runEpoch);
          const decision = noteLossAndMaybeInterrupt(deps.db, row, now, { hadEpochProgress });
          if (
            decision === 'interrupted' ||
            meta === null ||
            typeof meta.prompt !== 'string' ||
            meta.prompt.trim() === ''
          ) {
            if (decision !== 'interrupted') {
              deps.db
                .update(session)
                .set({ status: 'interrupted', closedAt: row.closedAt ?? now, updatedAt: now })
                .where(and(eq(session.id, row.id), eq(session.runEpoch, row.runEpoch)))
                .run();
            }
            retargetFollowupsForEpochRestart(deps.db, {
              sessionId: row.id,
              fromEpoch: row.runEpoch,
              nextEpoch,
            });
            return undefined;
          }
          const claimed = deps.db
            .update(session)
            .set({
              status: 'opening',
              runEpoch: nextEpoch,
              machineId,
              updatedAt: now,
              closedAt: null,
            })
            .where(and(eq(session.id, row.id), eq(session.runEpoch, row.runEpoch)))
            .run();
          if (claimed.changes !== 1) return undefined;
          const restartFollowup = resolveFollowupEpochRestartInTransaction(deps, {
            sessionId: row.id,
            fromEpoch: row.runEpoch,
            nextEpoch,
          });
          const restartClientMessageId =
            restartFollowup?.clientMessageId ??
            row.dispatchClientMessageId ??
            `${row.id}:redispatch:${nextEpoch}`;
          const pendingShipSpec = shipSpecForClientMessage(meta, restartClientMessageId);
          const restartPlan = buildOarWorkerEventPlan(deps, {
            sessionId: row.id,
            runtime: row.runtime,
            runEpoch: nextEpoch,
            clientMessageId: restartClientMessageId,
            prompt: restartFollowup?.prompt ?? meta.prompt,
            projectId: meta.projectId ?? null,
            runner: runnerRef(deps.db, machineId),
            ...(meta.model !== undefined ? { model: meta.model } : {}),
            ...(meta.accountId !== undefined ? { accountId: meta.accountId } : {}),
            ...(pendingShipSpec !== undefined ? { ship: pendingShipSpec } : {}),
          });
          return { restartFollowup, restartPlan, continuationPrompt: meta.prompt };
        },
        { behavior: 'immediate' },
      );
      if (committed !== undefined) {
        emitFollowupEpochRestartUserEcho(deps, {
          sessionId: row.id,
          runEpoch: row.runEpoch,
          restart: committed.restartFollowup,
        });
        committed.restartPlan.recordMetadata();
        preserveContinuationPrompt(deps, row.id, committed.continuationPrompt);
        if (deps.machineHub.isConnected(machineId)) {
          deps.machineHub.sendToMachine(machineId, committed.restartPlan.event);
        }
      }
    }
  }

  const interrupted = rows.flatMap((row) => {
    const fromStatus = statusBefore.get(row.id);
    if (fromStatus === undefined || fromStatus === 'interrupted') return [];
    const current = deps.db
      .select({ status: session.status })
      .from(session)
      .where(eq(session.id, row.id))
      .get();
    return current?.status === 'interrupted' ||
      (current?.status === 'completed' && finishedTurns.get(row.id) === 'completed')
      ? [
          {
            sessionId: row.id,
            fromStatus,
            status: current.status,
          },
        ]
      : [];
  });
  const unparked = rows.flatMap((row) => {
    if (statusBefore.get(row.id) !== 'parked_offline') return [];
    const current = deps.db
      .select({ status: session.status })
      .from(session)
      .where(eq(session.id, row.id))
      .get();
    return current !== undefined && current.status !== 'parked_offline' ? [row.id] : [];
  });
  return { actions, interrupted, unparked };
}

/**
 * Resume a quota-parked worker session at runEpoch+1 by building a fresh `oar.worker`
 * dispatch event (carrying env, project prompt, workspace, and model/account route)
 * instead of sending `oar.worker.input` to a turn that has already exited.
 */
export type QuotaParkedResumeResult =
  | { readonly kind: 'resumed'; readonly runEpoch: number }
  | { readonly kind: 'still_limited'; readonly retryAt: number | null }
  | { readonly kind: 'offline' }
  | { readonly kind: 'not_resumable' };

export async function resumeQuotaParkedWorker(
  deps: OarWorkerDispatchDeps,
  input: {
    sessionId: string;
    prompt: string;
    promptOrigin: InputOrigin;
    clientMessageId: string;
    now?: number | undefined;
    liveProbedOnly?: boolean | undefined;
  },
): Promise<QuotaParkedResumeResult> {
  const row = sessionRow(deps.db, input.sessionId);
  if (
    row === undefined ||
    row.teamId !== deps.teamId ||
    row.kind !== 'worker' ||
    row.status === 'stopping' ||
    row.status === 'completed' ||
    row.status === 'failed' ||
    row.status === 'disposed' ||
    row.status === 'interrupted' ||
    isSupersededWorkerSession(deps.db, row.id)
  ) {
    return { kind: 'not_resumable' };
  }
  const now = input.now ?? nowMs();
  const runEpoch = row.runEpoch + 1;
  const priorMetadata = deps.store.readSessionMetadata(row.id);
  const linkedTodo = deps.db
    .select({
      id: todo.id,
      phase: todo.phase,
      projectId: todo.projectId,
      routeOverride: todo.routeOverride,
    })
    .from(todo)
    .where(eq(todo.latestBuildId, row.id))
    .get();
  const projectId = priorMetadata?.projectId ?? linkedTodo?.projectId ?? null;
  const pinnedMachineId = linkedTodo?.routeOverride?.machineId ?? null;
  const requiredCapabilities = linkedTodo?.routeOverride?.requiredCapabilities ?? null;
  const {
    runtime: effectiveRuntime,
    model: effectiveModel,
    effort: effectiveEffort,
  } = workerRunModel(
    deps.db,
    deps.teamId,
    row.runtime,
    pickedWorkerModel(linkedTodo, priorMetadata),
    priorMetadata?.model,
  );
  const placesWorkspace = (runner: FullMachineRow) =>
    sessionWorkspaceOnRunner(deps, row, projectId, runner.id) !== 'unreachable';
  const effectiveVendor = accountVendorOfHarnessRuntime(effectiveRuntime);
  const hasLiveProbedQuota = (runner: FullMachineRow) =>
    effectiveVendor !== null && runner.capabilities?.accounts?.[effectiveVendor] !== undefined;
  let targetRunner: FullMachineRow | null = null;
  let sawRateLimited = false;
  let earliestLimitedUntil: number | null = null;
  let anyRunnerConnected = false;
  const recordLimited = (until: number | null) => {
    sawRateLimited = true;
    if (until !== null && Number.isFinite(until)) {
      earliestLimitedUntil =
        earliestLimitedUntil === null ? until : Math.min(earliestLimitedUntil, until);
    }
  };
  const tryPreferredRunner = (machineId: string) => {
    if (!deps.machineHub.isConnected(machineId)) return;
    anyRunnerConnected = true;
    try {
      const preferred = tryWorkerDispatchRunner(deps, machineId, {
        runtime: effectiveRuntime,
        model: effectiveModel,
        requiredCapabilities,
        placesWorkspace,
        now,
      });
      if (preferred.kind === 'selected') targetRunner = preferred.runner;
      else if (preferred.kind === 'rate_limited') recordLimited(preferred.limitedUntil);
    } catch {
      targetRunner = null;
    }
  };
  if (input.liveProbedOnly === true) {
    if (pinnedMachineId !== null && pinnedMachineId === row.machineId) {
      const pinnedRow = deps.db
        .select()
        .from(machine)
        .where(
          and(
            eq(machine.id, pinnedMachineId),
            eq(machine.teamId, deps.teamId),
            isNull(machine.retiredAt),
          ),
        )
        .get();
      if (pinnedRow === undefined || !hasLiveProbedQuota(pinnedRow)) {
        return { kind: 'not_resumable' };
      }
      tryPreferredRunner(pinnedMachineId);
    } else {
      try {
        const probeCandidate = tryWorkerDispatchRunner(deps, undefined, {
          runtime: effectiveRuntime,
          model: effectiveModel,
          requiredCapabilities,
          placesWorkspace: (runner) =>
            (runner.id !== row.machineId || hasLiveProbedQuota(runner)) && placesWorkspace(runner),
          now,
        });
        if (probeCandidate.kind === 'selected') {
          targetRunner = probeCandidate.runner;
          anyRunnerConnected = true;
        } else if (probeCandidate.kind === 'rate_limited') {
          anyRunnerConnected = true;
          recordLimited(probeCandidate.limitedUntil);
        }
      } catch {
        targetRunner = null;
      }
    }
  } else {
    let skippedCurrentForAutoDispatch = false;
    if (row.machineId !== null && deps.machineHub.isConnected(row.machineId)) {
      anyRunnerConnected = true;
      const currentRunner = deps.db
        .select({ acceptsAutoDispatch: machine.acceptsAutoDispatch })
        .from(machine)
        .where(and(eq(machine.id, row.machineId), eq(machine.teamId, deps.teamId)))
        .get();
      if (pinnedMachineId === row.machineId || currentRunner?.acceptsAutoDispatch !== false) {
        tryPreferredRunner(row.machineId);
      } else {
        skippedCurrentForAutoDispatch = true;
      }
    }
    if (targetRunner === null && (pinnedMachineId === null || pinnedMachineId !== row.machineId)) {
      try {
        const fallback = tryWorkerDispatchRunner(deps, undefined, {
          runtime: effectiveRuntime,
          model: effectiveModel,
          requiredCapabilities,
          placesWorkspace,
          now,
        });
        if (fallback.kind === 'selected') {
          targetRunner = fallback.runner;
          anyRunnerConnected = true;
        } else if (fallback.kind === 'rate_limited') {
          anyRunnerConnected = true;
          recordLimited(fallback.limitedUntil);
        }
      } catch {
        targetRunner = null;
      }
    }
    if (targetRunner === null && skippedCurrentForAutoDispatch && row.machineId !== null) {
      tryPreferredRunner(row.machineId);
    }
  }
  if (targetRunner === null) {
    if (sawRateLimited) {
      return { kind: 'still_limited', retryAt: earliestLimitedUntil };
    }
    if (!anyRunnerConnected) {
      return { kind: 'offline' };
    }
    return { kind: 'still_limited', retryAt: null };
  }
  const eligibility = runnerDispatchAccountEligibility(deps, targetRunner, {
    runtime: effectiveRuntime,
    model: effectiveModel,
    now,
  });
  const selectedAccountId = eligibility.kind === 'eligible' ? eligibility.accountId : undefined;
  const sameAccount =
    selectedAccountId === undefined ||
    priorMetadata?.accountId === undefined ||
    selectedAccountId === priorMetadata.accountId;
  const continuesInPlace =
    targetRunner.id === row.machineId &&
    effectiveRuntime === row.runtime &&
    row.runtimeSessionId !== null &&
    sameAccount;
  if (!continuesInPlace) {
    if (deps.handOffToRunner === undefined) return { kind: 'not_resumable' };
    if (row.status === 'parked_offline') {
      deps.db
        .update(session)
        .set({ status: 'rate_limited', updatedAt: nowMs() })
        .where(eq(session.id, row.id))
        .run();
    }
    const handedOff = await deps.handOffToRunner({
      sessionId: row.id,
      machineId: targetRunner.id,
      ...(selectedAccountId !== undefined ? { accountId: selectedAccountId } : {}),
    });
    return { kind: 'resumed', runEpoch: handedOff.runEpoch };
  }
  const effectiveAccountId = selectedAccountId ?? priorMetadata?.accountId;
  const committed = deps.db.transaction(
    () => {
      deps.db
        .update(session)
        .set({ status: 'opening', runEpoch, closedAt: null, updatedAt: nowMs() })
        .where(eq(session.id, row.id))
        .run();
      if (linkedTodo !== undefined && linkedTodo.phase === 'queued') {
        deps.db
          .update(todo)
          .set({ phase: 'building', phaseAt: nowMs(), v: sql`${todo.v} + 1` })
          .where(eq(todo.id, linkedTodo.id))
          .run();
      }
      const epochRestart = resolveFollowupEpochRestartInTransaction(deps, {
        sessionId: row.id,
        fromEpoch: row.runEpoch,
        nextEpoch: runEpoch,
      });
      const eventPlan = buildOarWorkerEventPlan(deps, {
        sessionId: row.id,
        runtime: effectiveRuntime,
        prompt: epochRestart?.prompt ?? input.prompt,
        ...(epochRestart === undefined ? { promptOrigin: input.promptOrigin } : {}),
        runEpoch,
        clientMessageId: epochRestart?.clientMessageId ?? input.clientMessageId,
        projectId,
        runner: targetRunner,
        ...(effectiveModel !== undefined ? { model: effectiveModel } : {}),
        ...(effectiveEffort !== undefined ? { effort: effectiveEffort } : {}),
        ...(effectiveAccountId !== undefined ? { accountId: effectiveAccountId } : {}),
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
  if (linkedTodo !== undefined && linkedTodo.phase === 'queued') {
    const refreshed = deps.readTodo?.(linkedTodo.id) ?? null;
    if (refreshed !== null && deps.hub) {
      try {
        deps.hub.publishTodoDoc(refreshed.teamId, refreshed);
      } catch {}
    }
  }
  deps.machineHub.sendToMachine(targetRunner.id, committed.eventPlan.event);
  return { kind: 'resumed', runEpoch };
}

// `warm_idle` is deliberately absent: the runner keeps that session live, so owner
// input re-enters the same epoch instead of paying a cold resume.
const SETTLED_OAR_INPUT_STATUSES: readonly string[] = [
  'completed',
  'failed',
  'disposed',
  'parked_offline',
  'rate_limited',
  'stopping',
];

type PendingOarInput = {
  sessionId: string;
  teamId: string;
  runEpoch: number;
  machineId: string;
  clientMessageId: string;
  text: string;
  sentAt: number;
  outcome?: 'landed' | 'queued' | 'rejected';
  confirmedAt?: number;
};

const pendingOarInputs = new Map<string, PendingOarInput>();
let OAR_INPUT_DELIVERY_TIMEOUT_MS = 10_000;

export function setOarInputDeliveryTimeoutMsForTest(ms: number): void {
  OAR_INPUT_DELIVERY_TIMEOUT_MS = ms;
}

function pendingOarInputKey(sessionId: string, runEpoch: number, clientMessageId: string): string {
  return `${sessionId}\0${runEpoch}\0${clientMessageId}`;
}

export function trackPendingOarWorkerInput(
  input: Omit<PendingOarInput, 'sentAt'> & { sentAt?: number },
): void {
  const key = pendingOarInputKey(input.sessionId, input.runEpoch, input.clientMessageId);
  const prev = pendingOarInputs.get(key);
  pendingOarInputs.set(key, { ...prev, ...input, sentAt: input.sentAt ?? prev?.sentAt ?? nowMs() });
}

export function confirmPendingOarWorkerInput(input: {
  sessionId: string;
  runEpoch: number;
  clientMessageId: string;
  outcome: 'landed' | 'queued' | 'rejected';
}): PendingOarInput | undefined {
  const key = pendingOarInputKey(input.sessionId, input.runEpoch, input.clientMessageId);
  const prev = pendingOarInputs.get(key);
  if (!prev) return undefined;
  const next = { ...prev, outcome: input.outcome, confirmedAt: nowMs() };
  pendingOarInputs.set(key, next);
  return next;
}

export function clearPendingOarWorkerInput(
  sessionId: string,
  runEpoch: number,
  clientMessageId: string,
): void {
  pendingOarInputs.delete(pendingOarInputKey(sessionId, runEpoch, clientMessageId));
}

export function listUnconfirmedOarWorkerInputsForMachine(
  machineId: string,
  now = nowMs(),
): PendingOarInput[] {
  const out: PendingOarInput[] = [];
  for (const item of pendingOarInputs.values()) {
    if (item.machineId !== machineId) continue;
    if (item.confirmedAt !== undefined) continue;
    if (now - item.sentAt < OAR_INPUT_DELIVERY_TIMEOUT_MS) continue;
    out.push(item);
  }
  return out;
}

export async function resendUnconfirmedOarWorkerInputsForMachine(
  deps: OarWorkerDispatchDeps,
  machineId: string,
): Promise<void> {
  const now = nowMs();
  for (const item of listUnconfirmedOarWorkerInputsForMachine(machineId, now)) {
    const row = sessionRow(deps.db, item.sessionId);
    if (!row || row.teamId !== item.teamId || row.machineId !== machineId) {
      clearPendingOarWorkerInput(item.sessionId, item.runEpoch, item.clientMessageId);
      continue;
    }
    if (row.runEpoch !== item.runEpoch) {
      clearPendingOarWorkerInput(item.sessionId, item.runEpoch, item.clientMessageId);
      continue;
    }
    if (SETTLED_OAR_INPUT_STATUSES.includes(row.status)) {
      clearPendingOarWorkerInput(item.sessionId, item.runEpoch, item.clientMessageId);
      continue;
    }
    const pendingFollowups = listPendingFollowupsForSession(deps.db, item.sessionId);
    const followupIndex = pendingFollowups.findIndex(
      (candidate) => candidate.clientMessageId === item.clientMessageId,
    );
    if (followupIndex >= 0) {
      const followup = pendingFollowups[followupIndex];
      if (
        followup === undefined ||
        followup.state !== 'relayed' ||
        followup.targetEpoch !== item.runEpoch ||
        followup.userRecordEmitted === 1
      ) {
        clearPendingOarWorkerInput(item.sessionId, item.runEpoch, item.clientMessageId);
        continue;
      }
      if (
        pendingFollowups
          .slice(0, followupIndex)
          .some((candidate) => candidate.state === 'queued_offline')
      ) {
        continue;
      }
    }
    // Re-send unconfirmed input of the current epoch.
    try {
      trackPendingOarWorkerInput({ ...item, sentAt: nowMs() });
      relayOarWorkerInputSync(deps, row, item.text, item.clientMessageId);
    } catch {
      // next hello/presence will retry
    }
  }
}

// ---------------------------------------------------------------------------
// Owner follow-ups: a durable ledger so a drawer message from ANY session state
// reaches the task's own runner and workspace exactly once, even offline or
// across a server restart.
// ---------------------------------------------------------------------------

type FollowupState = 'queued_offline' | 'relayed' | 'resuming' | 'delivered';

type FollowupRow = {
  id: string;
  sessionId: string;
  teamId: string;
  machineId: string;
  clientMessageId: string;
  text: string;
  state: FollowupState;
  targetEpoch: number | null;
  userRecordEmitted: number;
  failureStreak: number;
  failureCause: string | null;
  createdAt: number;
  updatedAt: number;
};

export const LIVE_OAR_INPUT_STATUSES = [
  'opening',
  'active',
  'warm_idle',
  'waiting_approval',
  'waiting_question',
  'needs_attention',
] as const;
export type LiveOarInputStatus = (typeof LIVE_OAR_INPUT_STATUSES)[number];

const LIVE_OAR_INPUT_STATUS_SET = new Set<string>(LIVE_OAR_INPUT_STATUSES);

const SETTLED_OAR_FOLLOWUP_STATUSES = new Set<string>([
  'completed',
  'failed',
  'disposed',
  'parked_offline',
  'rate_limited',
  'aborted',
  'interrupted',
]);

const OFFLINE_FOLLOWUP_REASON = 'Runner is offline; queued to run as soon as it reconnects.';

export function isLiveOarInputStatus(status: string): status is LiveOarInputStatus {
  return LIVE_OAR_INPUT_STATUS_SET.has(status);
}

function isSettledOarFollowupStatus(status: string): boolean {
  return SETTLED_OAR_FOLLOWUP_STATUSES.has(status);
}

function isStoppingOarStatus(status: string): boolean {
  return status === 'stopping';
}

function pendingShipForFollowup(
  deps: Pick<OarWorkerDispatchDeps, 'store'>,
  sessionId: string,
  clientMessageId: string,
): { shipId: string } | null {
  const pendingShip = deps.store.readSessionMetadata(sessionId)?.pendingShip;
  return pendingShip != null && clientMessageId === shipClientMessageId(pendingShip.shipId)
    ? pendingShip
    : null;
}

function shipSpecForClientMessage(
  meta: OarSessionStreamMetadata | null | undefined,
  clientMessageId: string,
): OarWorkerShipSpec | undefined {
  const pendingShip = meta?.pendingShip;
  if (pendingShip == null || clientMessageId !== shipClientMessageId(pendingShip.shipId))
    return undefined;
  return {
    shipId: pendingShip.shipId,
    targetBranch: pendingShip.targetBranch,
    customInstruction: pendingShip.customInstruction,
  };
}

export type OarFollowupEpochRestart = {
  followupId: string;
  clientMessageId: string;
  prompt: string;
  ship?: OarWorkerShipSpec;
};

/**
 * Resolve the logical ship input that owns an epoch which infrastructure is about
 * to restart. A ship remains ship-shaped even after delivery so its metadata is
 * not dropped by an interrupted epoch.
 */
function shipFollowupOwningEpoch(
  deps: Pick<OarWorkerDispatchDeps, 'db' | 'store'>,
  sessionId: string,
  runEpoch: number,
): FollowupRow | undefined {
  const meta = deps.store.readSessionMetadata(sessionId);
  const pendingShip = meta?.pendingShip;
  if (pendingShip == null) return undefined;
  const followup = followupByClientMessage(
    deps.db,
    sessionId,
    shipClientMessageId(pendingShip.shipId),
  );
  if (
    followup === undefined ||
    followup.targetEpoch !== runEpoch ||
    (followup.state !== 'resuming' && followup.state !== 'delivered')
  ) {
    return undefined;
  }
  return followup;
}

/**
 * Resolve the durable input that owns an epoch which infrastructure is about to
 * restart. Account switches, quota release, handoff, metered fallback and
 * presence redispatch all create `epoch+1`; the logical input must remain the
 * same ledger row instead of becoming an anonymous continuation.
 */
function selectFollowupEpochRestart(
  deps: Pick<OarWorkerDispatchDeps, 'db' | 'store'>,
  sessionId: string,
  runEpoch: number,
): OarFollowupEpochRestart | undefined {
  const shipFollowup = shipFollowupOwningEpoch(deps, sessionId, runEpoch);
  if (shipFollowup !== undefined) {
    const clientMessageId = shipFollowup.clientMessageId;
    const ship = shipSpecForClientMessage(
      deps.store.readSessionMetadata(sessionId),
      clientMessageId,
    );
    if (ship === undefined) return undefined;
    return {
      followupId: shipFollowup.id,
      clientMessageId,
      prompt: shipFollowup.text,
      ship,
    };
  }
  const ordinary = listPendingFollowupsForSession(deps.db, sessionId)[0];
  if (ordinary === undefined) return undefined;
  return {
    followupId: ordinary.id,
    clientMessageId: ordinary.clientMessageId,
    prompt: ordinary.text,
  };
}

function markProvenResumingFollowupsDelivered(
  deps: Pick<OarWorkerDispatchDeps, 'db' | 'store'>,
  sessionId: string,
  runEpoch: number,
): void {
  if (!epochHasExecutionEvidence(deps.store, sessionId, runEpoch)) return;
  for (const followup of listPendingFollowupsForSession(deps.db, sessionId)) {
    if (followup.state === 'resuming' && followup.targetEpoch === runEpoch) {
      updateFollowup(deps.db, followup.id, { state: 'delivered', userRecordEmitted: 1 });
    }
  }
}

/**
 * Resolve and retarget the FIFO owner inside the epoch-replacement transaction.
 * The proof mark must happen before selection, and selection must cover every
 * unproven row rather than only rows still pointing at the dead epoch.
 */
export function resolveFollowupEpochRestartInTransaction(
  deps: Pick<OarWorkerDispatchDeps, 'db' | 'store'>,
  input: { sessionId: string; fromEpoch: number; nextEpoch: number },
): OarFollowupEpochRestart | undefined {
  markProvenResumingFollowupsDelivered(deps, input.sessionId, input.fromEpoch);
  const restart = selectFollowupEpochRestart(deps, input.sessionId, input.fromEpoch);
  retargetFollowupsForEpochRestart(deps.db, { ...input, restart });
  return restart;
}

/** Echo the restarted input only after the replacement epoch has committed. */
export function emitFollowupEpochRestartUserEcho(
  deps: Pick<OarWorkerDispatchDeps, 'db' | 'store' | 'logger'>,
  input: { sessionId: string; runEpoch: number; restart: OarFollowupEpochRestart | undefined },
): void {
  if (input.restart === undefined) return;
  const followup = getFollowup(deps.db, input.sessionId, input.restart.clientMessageId);
  if (followup === undefined) return;
  if (followupUserRecordExists(deps.store, input.sessionId, followup.clientMessageId)) {
    if (followup.userRecordEmitted !== 1)
      updateFollowup(deps.db, followup.id, { userRecordEmitted: 1 });
    return;
  }
  try {
    appendFollowupUserRecordToSupersededEpochSync(
      deps,
      { sessionId: input.sessionId, runEpoch: input.runEpoch },
      followup,
    );
    updateFollowup(deps.db, followup.id, { userRecordEmitted: 1 });
  } catch (error) {
    deps.logger?.warn(
      { err: error, sessionId: input.sessionId, clientMessageId: followup.clientMessageId },
      'OAR follow-up restart echo failed after epoch commit',
    );
  }
}

/** Move the durable input onto the replacement epoch after that epoch was dispatched. */
export function markFollowupEpochRestarted(
  db: Db,
  restart: OarFollowupEpochRestart,
  nextEpoch: number,
): void {
  updateFollowup(db, restart.followupId, {
    state: 'resuming',
    targetEpoch: nextEpoch,
  });
}

/**
 * Keep every unproven input FIFO-durable across an infrastructure epoch replacement:
 * the owner moves with the replacement epoch, while other inputs tied to the dead
 * epoch are queued again instead of pointing at an epoch that will never settle.
 */
export function retargetFollowupsForEpochRestart(
  db: Db,
  input: {
    sessionId: string;
    fromEpoch: number;
    nextEpoch: number;
    restart?: OarFollowupEpochRestart | undefined;
  },
): void {
  if (input.restart !== undefined) {
    markFollowupEpochRestarted(db, input.restart, input.nextEpoch);
  }
  for (const followup of listPendingFollowupsForSession(db, input.sessionId)) {
    if (followup.id === input.restart?.followupId) continue;
    if (followup.targetEpoch === null || followup.targetEpoch > input.fromEpoch) continue;
    updateFollowup(db, followup.id, { state: 'queued_offline', targetEpoch: null });
  }
}

function followupByClientMessage(
  db: Db,
  sessionId: string,
  clientMessageId: string,
): FollowupRow | undefined {
  return db
    .select()
    .from(oarSessionFollowup)
    .where(
      and(
        eq(oarSessionFollowup.sessionId, sessionId),
        eq(oarSessionFollowup.clientMessageId, clientMessageId),
      ),
    )
    .get() as FollowupRow | undefined;
}

function disposeWarmIdleForShip(
  deps: Pick<OarWorkerDispatchDeps, 'machineHub'>,
  row: { id: string; machineId: string | null; runEpoch: number },
): void {
  if (row.machineId === null) return;
  deps.machineHub.sendToMachine(
    row.machineId,
    machineOarWorkerDisposeEventSchema.parse({
      type: 'oar.worker.dispose',
      sessionId: row.id,
      runEpoch: row.runEpoch,
    }),
  );
}

/**
 * `OarStreamStore` numbers `oarSeq` per `(sessionId, runEpoch)` and requires a gapless run.
 * Server-authored records therefore continue the settled epoch's own sequence; the next
 * epoch still starts at `oarSeq: 0` on the runner, so nothing collides.
 */
function nextFreeOarSeq(store: OarStreamStore, sessionId: string, runEpoch: number): number {
  let max = -1;
  for (const record of store.readAll(sessionId)) {
    if (record.runEpoch === runEpoch && record.oarSeq > max) max = record.oarSeq;
  }
  return max + 1;
}

type ServerOarRecordsInput = {
  sessionId: string;
  runEpoch: number;
  records: Array<{ kind: StreamRecord['kind']; payload: unknown }>;
};

function serverOarAppendRequest(store: OarStreamStore, input: ServerOarRecordsInput) {
  const base = nextFreeOarSeq(store, input.sessionId, input.runEpoch);
  const now = nowMs();
  return {
    sessionId: input.sessionId,
    runEpoch: input.runEpoch,
    records: input.records.map((record, index) => ({
      oarSeq: base + index,
      at: now + index,
      kind: record.kind,
      payload: record.payload,
    })),
  };
}

function retryableStreamAppendError(error: unknown): boolean {
  return error instanceof StreamSequenceConflictError || error instanceof StreamSequenceGapError;
}

async function appendServerOarRecords(
  store: OarStreamStore,
  input: ServerOarRecordsInput,
): Promise<void> {
  for (let attempt = 0; ; attempt += 1) {
    try {
      await store.appendServerOwned(serverOarAppendRequest(store, input));
      return;
    } catch (error) {
      if (!retryableStreamAppendError(error) || attempt >= 4) throw error;
    }
  }
}

function appendServerOarRecordsToSupersededEpochSync(
  store: OarStreamStore,
  input: ServerOarRecordsInput,
): void {
  for (let attempt = 0; ; attempt += 1) {
    try {
      store.appendServerOwnedSupersededSync(serverOarAppendRequest(store, input));
      return;
    } catch (error) {
      if (!retryableStreamAppendError(error) || attempt >= 4) throw error;
    }
  }
}

function getFollowup(db: Db, sessionId: string, clientMessageId: string): FollowupRow | undefined {
  return db
    .select()
    .from(oarSessionFollowup)
    .where(
      and(
        eq(oarSessionFollowup.sessionId, sessionId),
        eq(oarSessionFollowup.clientMessageId, clientMessageId),
      ),
    )
    .get() as FollowupRow | undefined;
}

function insertFollowup(
  db: Db,
  input: {
    sessionId: string;
    teamId: string;
    machineId: string;
    clientMessageId: string;
    text: string;
    state: FollowupState;
    targetEpoch: number | null;
    userRecordEmitted: boolean;
  },
): FollowupRow {
  const now = nowMs();
  const row: FollowupRow = {
    id: `ofu_${newRecordId()}`,
    sessionId: input.sessionId,
    teamId: input.teamId,
    machineId: input.machineId,
    clientMessageId: input.clientMessageId,
    text: input.text,
    state: input.state,
    targetEpoch: input.targetEpoch,
    userRecordEmitted: input.userRecordEmitted ? 1 : 0,
    failureStreak: 0,
    failureCause: null,
    createdAt: now,
    updatedAt: now,
  };
  db.insert(oarSessionFollowup)
    .values({
      id: row.id,
      sessionId: row.sessionId,
      teamId: row.teamId,
      machineId: row.machineId,
      clientMessageId: row.clientMessageId,
      text: row.text,
      state: row.state,
      targetEpoch: row.targetEpoch,
      userRecordEmitted: row.userRecordEmitted,
      createdAt: row.createdAt,
      updatedAt: row.updatedAt,
    })
    .run();
  return row;
}

export function enqueueOarWorkerFollowup(
  db: Db,
  input: {
    sessionId: string;
    teamId: string;
    machineId: string;
    clientMessageId: string;
    text: string;
  },
): FollowupRow {
  const existing = getFollowup(db, input.sessionId, input.clientMessageId);
  if (existing !== undefined) return existing;
  return insertFollowup(db, {
    sessionId: input.sessionId,
    teamId: input.teamId,
    machineId: input.machineId,
    clientMessageId: input.clientMessageId,
    text: input.text,
    state: 'queued_offline',
    targetEpoch: null,
    userRecordEmitted: false,
  });
}

function updateFollowup(
  db: Db,
  id: string,
  patch: Partial<
    Pick<
      FollowupRow,
      'state' | 'targetEpoch' | 'userRecordEmitted' | 'machineId' | 'failureStreak' | 'failureCause'
    >
  >,
): void {
  db.update(oarSessionFollowup)
    .set({ ...patch, updatedAt: nowMs() })
    .where(eq(oarSessionFollowup.id, id))
    .run();
}

const PENDING_OAR_FOLLOWUP_STATES = ['queued_offline', 'relayed', 'resuming'] as const;

export function cancelPendingOarSessionFollowups(
  db: Db,
  sessionIds: string | readonly string[],
): number {
  const ids = Array.isArray(sessionIds) ? sessionIds : [sessionIds];
  if (ids.length === 0) return 0;
  const result = db
    .delete(oarSessionFollowup)
    .where(
      and(
        inArray(oarSessionFollowup.sessionId, ids),
        inArray(oarSessionFollowup.state, [...PENDING_OAR_FOLLOWUP_STATES]),
      ),
    )
    .run();
  return result.changes;
}

function listPendingFollowupsForSession(db: Db, sessionId: string): FollowupRow[] {
  return db
    .select()
    .from(oarSessionFollowup)
    .where(
      and(
        eq(oarSessionFollowup.sessionId, sessionId),
        inArray(oarSessionFollowup.state, [...PENDING_OAR_FOLLOWUP_STATES]),
      ),
    )
    .orderBy(asc(oarSessionFollowup.createdAt), asc(sql`rowid`))
    .all() as FollowupRow[];
}

const QUESTION_FOLLOWUP_PREFIXES = [
  QUESTION_ANSWER_FOLLOWUP_PREFIX,
  QUESTION_CANCEL_FOLLOWUP_PREFIX,
] as const;

function isQuestionOutcomeClientMessageId(clientMessageId: string): boolean {
  return QUESTION_FOLLOWUP_PREFIXES.some((prefix) => clientMessageId.startsWith(prefix));
}

export function hasPendingQuestionFollowup(db: Db, sessionId: string): boolean {
  return listPendingFollowupsForSession(db, sessionId).some((row) =>
    isQuestionOutcomeClientMessageId(row.clientMessageId),
  );
}

export function deliverParkedQuestionOutcome(
  deps: OarWorkerDispatchDeps,
  input: {
    sessionId: string;
    prompt: string;
    clientMessageId: string;
    grantAttachmentTexts?: readonly string[];
  },
): Promise<{ ok: true; queued?: boolean }> {
  return relayOarWorkerInput(
    deps,
    input.sessionId,
    { text: input.prompt, clientMessageId: input.clientMessageId },
    {
      origin: 'user',
      ...(input.grantAttachmentTexts !== undefined
        ? { grantAttachmentTexts: input.grantAttachmentTexts }
        : {}),
    },
  );
}

function listQueuedFollowupsForMachine(db: Db, machineId: string): FollowupRow[] {
  return db
    .select()
    .from(oarSessionFollowup)
    .where(
      and(
        eq(oarSessionFollowup.machineId, machineId),
        inArray(oarSessionFollowup.state, ['queued_offline', 'relayed', 'resuming']),
      ),
    )
    .orderBy(asc(oarSessionFollowup.createdAt), asc(sql`rowid`))
    .all() as FollowupRow[];
}

function markFollowupDelivered(
  db: Db,
  sessionId: string,
  clientMessageId: string,
  targetEpoch?: number,
): void {
  const row = getFollowup(db, sessionId, clientMessageId);
  if (!row || row.state === 'delivered') return;
  if (targetEpoch !== undefined && row.targetEpoch !== null && row.targetEpoch !== targetEpoch) {
    return;
  }
  updateFollowup(db, row.id, { state: 'delivered', userRecordEmitted: 1 });
}

/** The runner reached an epoch the follow-up targeted: that prompt is now delivered. */
export function markOarFollowupsDeliveredForEpoch(db: Db, sessionId: string, epoch: number): void {
  for (const row of listPendingFollowupsForSession(db, sessionId)) {
    // Only a `resuming` follow-up was the start prompt of `epoch`. A `relayed`
    // follow-up (`oar.worker.input`) is proven delivered only by an
    // `input_delivery` landed/queued record via markOarFollowupDeliveredFromRecord.
    if (row.state === 'resuming' && row.targetEpoch === epoch) {
      updateFollowup(db, row.id, { state: 'delivered', userRecordEmitted: 1 });
    }
  }
}

function epochHasRecords(store: OarStreamStore, sessionId: string, runEpoch: number): boolean {
  return store.readAll(sessionId).some((record) => record.runEpoch === runEpoch);
}

const TURN_ACTIVITY_KINDS: ReadonlySet<string> = new Set([
  'user',
  'assistant',
  'thinking',
  'tool',
  'question',
  'approval',
]);

function epochEndedAtTurnBoundary(
  store: OarStreamStore,
  sessionId: string,
  runEpoch: number,
): 'completed' | 'failed' | null {
  let ended: 'completed' | 'failed' | null = null;
  for (const record of store.readAll(sessionId)) {
    if (record.runEpoch !== runEpoch) continue;
    const payload =
      typeof record.payload === 'object' &&
      record.payload !== null &&
      !Array.isArray(record.payload)
        ? (record.payload as Record<string, unknown>)
        : {};
    if (Array.isArray(payload.agentPath) && payload.agentPath.length > 0) continue;
    if (
      (record.kind === 'lifecycle' || record.kind === 'error') &&
      payload.event === 'turn_ended'
    ) {
      ended = record.kind === 'error' ? 'failed' : 'completed';
    } else if (TURN_ACTIVITY_KINDS.has(record.kind)) {
      ended = null;
    }
  }
  return ended;
}

function epochHasExecutionEvidence(
  store: OarStreamStore,
  sessionId: string,
  runEpoch: number,
): boolean {
  return store.readAll(sessionId).some((record) => {
    if (record.runEpoch !== runEpoch) return false;
    if (
      record.kind === 'assistant' ||
      record.kind === 'thinking' ||
      record.kind === 'question' ||
      record.kind === 'approval' ||
      record.kind === 'usage'
    ) {
      return true;
    }
    if (
      record.kind !== 'lifecycle' ||
      typeof record.payload !== 'object' ||
      record.payload === null ||
      Array.isArray(record.payload)
    ) {
      return false;
    }
    const payload = record.payload as Record<string, unknown>;
    return (
      payload.event === 'input_delivery' &&
      (payload.outcome === 'landed' || payload.outcome === 'queued')
    );
  });
}

/**
 * The owner's own message must appear once in the transcript. The server writes it at the
 * epoch that just settled (the runner never appends there again); the resumed epoch then
 * starts its own sequence at zero. `userRecordEmitted` makes the write idempotent.
 */
function followupUserRecordExists(
  store: OarStreamStore,
  sessionId: string,
  clientMessageId: string,
): boolean {
  return store
    .readAll(sessionId)
    .some(
      (record) =>
        record.kind === 'user' &&
        (record.payload as { clientMessageId?: string })?.clientMessageId === clientMessageId,
    );
}

function followupUserRecordBatch(followup: FollowupRow) {
  return [
    {
      kind: 'user' as const,
      payload: {
        text: followup.text,
        ...(followup.clientMessageId ? { clientMessageId: followup.clientMessageId } : {}),
      },
    },
  ];
}

async function appendFollowupUserRecord(
  deps: Pick<OarWorkerDispatchDeps, 'store'>,
  row: SessionRow,
  followup: FollowupRow,
): Promise<void> {
  if (followupUserRecordExists(deps.store, row.id, followup.clientMessageId)) return;
  await appendServerOarRecords(deps.store, {
    sessionId: row.id,
    runEpoch: row.runEpoch,
    records: followupUserRecordBatch(followup),
  });
}

function appendFollowupUserRecordToSupersededEpochSync(
  deps: Pick<OarWorkerDispatchDeps, 'store'>,
  input: { sessionId: string; runEpoch: number },
  followup: FollowupRow,
): void {
  if (followupUserRecordExists(deps.store, input.sessionId, followup.clientMessageId)) return;
  appendServerOarRecordsToSupersededEpochSync(deps.store, {
    sessionId: input.sessionId,
    runEpoch: input.runEpoch,
    records: followupUserRecordBatch(followup),
  });
}

async function appendFollowupWaitingRecord(
  deps: Pick<OarWorkerDispatchDeps, 'store'>,
  row: SessionRow,
  followup: FollowupRow,
): Promise<void> {
  await appendServerOarRecords(deps.store, {
    sessionId: row.id,
    runEpoch: row.runEpoch,
    records: [
      {
        kind: 'lifecycle',
        payload: {
          event: 'followup_waiting_for_runner',
          machineId: row.machineId,
          ...(followup.clientMessageId ? { clientMessageId: followup.clientMessageId } : {}),
          reason: OFFLINE_FOLLOWUP_REASON,
        },
      },
    ],
  });
}

/**
 * Queue durably; when the session epoch is already settled (runner will never emit more
 * records at `row.runEpoch`), append the owner bubble + offline waiting notice immediately.
 * When `row` is still live/stopping, defer the server-side stream write so we never collide
 * with `oarSeq` records buffered on the runner for `row.runEpoch`.
 */
async function queueFollowupOffline(
  deps: OarWorkerDispatchDeps,
  row: SessionRow,
  followup: FollowupRow,
): Promise<{ ok: true; queued: true }> {
  if (followup.userRecordEmitted !== 1 && isSettledOarFollowupStatus(row.status)) {
    await appendFollowupUserRecord(deps, row, followup);
    await appendFollowupWaitingRecord(deps, row, followup);
    updateFollowup(deps.db, followup.id, {
      state: 'queued_offline',
      targetEpoch: null,
      userRecordEmitted: 1,
    });
  } else {
    updateFollowup(deps.db, followup.id, { state: 'queued_offline', targetEpoch: null });
  }
  return { ok: true, queued: true };
}

/** Reopen the task the worker runs so the Coordinator hears the follow-up's result too. */
export function reopenTodoForFollowup(
  deps: Pick<OarWorkerDispatchDeps, 'db' | 'hub' | 'readTodo'>,
  sessionId: string,
): TodoRecord | null {
  const linked = deps.db.select().from(todo).where(eq(todo.latestBuildId, sessionId)).get();
  if (
    !linked ||
    linked.phase === 'building' ||
    linked.phase === 'planning' ||
    linked.phase === 'closed' ||
    linked.archivedAt !== null
  ) {
    return null;
  }
  if (linked.phase === 'queued') {
    const currentSession = deps.db
      .select({ status: session.status })
      .from(session)
      .where(eq(session.id, sessionId))
      .get();
    if (currentSession?.status === 'opening') return null;
  }
  const ts = nowMs();
  deps.db
    .update(todo)
    .set({ phase: 'building', phaseAt: ts, lastRunAt: ts, v: linked.v + 1 })
    .where(eq(todo.id, linked.id))
    .run();
  const updated = deps.readTodo?.(linked.id) ?? null;
  if (updated !== null && deps.hub) {
    try {
      deps.hub.publishTodoDoc(updated.teamId, updated);
    } catch {}
  }
  return updated;
}

function followupStartEventPlan(
  deps: OarWorkerDispatchDeps,
  row: SessionRow,
  input: {
    runEpoch: number;
    followup: FollowupRow;
    targetRunner: { id: string; name: string } & Partial<typeof machine.$inferSelect>;
  },
): { event: MachineOarWorkerEvent; recordMetadata: () => void } {
  const priorMetadata = deps.store.readSessionMetadata(row.id);
  const linkedTodo = deps.db
    .select({ projectId: todo.projectId, routeOverride: todo.routeOverride })
    .from(todo)
    .where(eq(todo.latestBuildId, row.id))
    .get();
  const {
    runtime: effectiveRuntime,
    model: effectiveModel,
    effort: effectiveEffort,
  } = workerRunModel(
    deps.db,
    deps.teamId,
    row.runtime,
    pickedWorkerModel(linkedTodo, priorMetadata),
    priorMetadata?.model,
  );
  const runtimeChanged = effectiveRuntime !== row.runtime;
  const runnerChanged = input.targetRunner.id !== row.machineId;
  const priorAccountId =
    typeof priorMetadata?.accountId === 'string' ? priorMetadata.accountId : undefined;
  const priorAccountEligible =
    priorAccountId !== undefined &&
    input.targetRunner.capabilities !== undefined &&
    runnerDispatchAccountEligibility(deps, input.targetRunner as FullMachineRow, {
      runtime: effectiveRuntime,
      model: effectiveModel,
      explicitAccountId: priorAccountId,
    }).kind === 'eligible';
  const effectiveAccountId =
    runnerChanged || runtimeChanged || priorAccountId === undefined || !priorAccountEligible
      ? input.targetRunner.capabilities !== undefined
        ? workerAccountOnRunner(
            deps,
            input.targetRunner as FullMachineRow,
            effectiveRuntime,
            effectiveModel,
          )
        : undefined
      : priorAccountId;
  const pendingShip = shipSpecForClientMessage(priorMetadata, input.followup.clientMessageId);
  return buildOarWorkerEventPlan(deps, {
    sessionId: row.id,
    runtime: effectiveRuntime,
    runEpoch: input.runEpoch,
    clientMessageId: input.followup.clientMessageId,
    prompt: input.followup.text,
    projectId: priorMetadata?.projectId ?? linkedTodo?.projectId ?? null,
    runner: input.targetRunner,
    ...(effectiveModel !== undefined ? { model: effectiveModel } : {}),
    ...(effectiveEffort !== undefined ? { effort: effectiveEffort } : {}),
    ...(effectiveAccountId !== undefined ? { accountId: effectiveAccountId } : {}),
    ...(pendingShip !== undefined ? { ship: pendingShip } : {}),
  });
}

function resolveFollowupRunner(
  deps: OarWorkerDispatchDeps,
  row: SessionRow,
): typeof machine.$inferSelect | null {
  const priorMetadata = deps.store.readSessionMetadata(row.id);
  const linkedTodo = deps.db
    .select({ projectId: todo.projectId, routeOverride: todo.routeOverride })
    .from(todo)
    .where(eq(todo.latestBuildId, row.id))
    .get();
  const projectId = priorMetadata?.projectId ?? linkedTodo?.projectId ?? null;
  const pinnedMachineId = linkedTodo?.routeOverride?.machineId ?? null;
  const {
    choice,
    runtime: effectiveRuntime,
    model: effectiveModel,
  } = workerRunModel(
    deps.db,
    deps.teamId,
    row.runtime,
    pickedWorkerModel(linkedTodo, priorMetadata),
    priorMetadata?.model,
  );
  const runtimeChanged = effectiveRuntime !== row.runtime;
  const isRateLimited = row.status === 'rate_limited';
  const allowRetarget =
    row.machineId === null ||
    runtimeChanged ||
    row.runtimeSessionId === null ||
    choice !== null ||
    (isRateLimited && pinnedMachineId !== row.machineId);
  if (row.machineId !== null && deps.machineHub.isConnected(row.machineId)) {
    const existing = deps.db
      .select()
      .from(machine)
      .where(and(eq(machine.id, row.machineId), eq(machine.teamId, deps.teamId)))
      .get();
    if (existing !== undefined) {
      if (!runtimeChanged && !isRateLimited) return existing;
      if (
        runtimeUnsupportedReason(existing, effectiveRuntime, effectiveModel) === null &&
        runnerDispatchAccountEligibility(deps, existing, {
          runtime: effectiveRuntime,
          model: effectiveModel,
        }).kind === 'eligible'
      ) {
        return existing;
      }
    }
  }
  if (allowRetarget) {
    try {
      const selected = tryWorkerDispatchRunner(deps, undefined, {
        runtime: effectiveRuntime,
        model: effectiveModel,
        requiredCapabilities: linkedTodo?.routeOverride?.requiredCapabilities ?? null,
        placesWorkspace: (runner) =>
          sessionWorkspaceOnRunner(deps, row, projectId, runner.id) !== 'unreachable',
      });
      if (selected.kind === 'selected') return selected.runner;
    } catch {
      return null;
    }
  }
  return null;
}

/**
 * Resume a settled session at `runEpoch + 1` with the owner's follow-up as the prompt,
 * on the task's own runner and recorded workspace. The owner's message is written at the
 * settled epoch first so it is visible even if the start event never leaves.
 */
async function resumeSettledSessionWithFollowup(
  deps: OarWorkerDispatchDeps,
  row: SessionRow,
  followup: FollowupRow,
  options: { reopenTodo?: boolean } = {},
): Promise<{ ok: true; queued?: boolean }> {
  const fresh = sessionRow(deps.db, row.id);
  if (!fresh || fresh.teamId !== deps.teamId) throw notFound(`OAR session ${row.id}`);
  if (isLiveOarInputStatus(fresh.status)) {
    return relayFollowupToLiveSession(deps, fresh, followup, options);
  }
  if (!isSettledOarFollowupStatus(fresh.status)) {
    return queueFollowupOffline(deps, fresh, followup);
  }
  const targetRunner = resolveFollowupRunner(deps, fresh);
  if (targetRunner === null || !deps.machineHub.isConnected(targetRunner.id)) {
    return queueFollowupOffline(deps, fresh, followup);
  }
  const runner = targetRunner.id;

  if (followup.userRecordEmitted !== 1) {
    await appendFollowupUserRecord(deps, fresh, followup);
    updateFollowup(deps.db, followup.id, { userRecordEmitted: 1 });
  }
  if (fresh.status === 'rate_limited') deps.releaseQuotaWait?.(fresh.id);
  const priorMetaForShip = deps.store.readSessionMetadata(fresh.id);
  const isShipFollowup =
    priorMetaForShip?.pendingShip != null &&
    followup.clientMessageId === shipClientMessageId(priorMetaForShip.pendingShip.shipId);

  const nextEpoch = fresh.runEpoch + 1;
  const plan = followupStartEventPlan(
    deps,
    { ...fresh, runEpoch: nextEpoch, status: 'opening' },
    {
      runEpoch: nextEpoch,
      followup,
      targetRunner,
    },
  );
  const runtimeChanged = plan.event.runtime !== fresh.runtime;
  const runnerChanged = runner !== fresh.machineId;
  const priorHistoryOnly =
    fresh.status === 'failed' && epochFailure(deps.store, fresh.id, fresh.runEpoch).historyOnly;
  let claimLost = false;
  deps.db.transaction(
    () => {
      if (isSupersededWorkerSession(deps.db, fresh.id)) {
        claimLost = true;
        return;
      }
      const claimed = deps.db
        .update(session)
        .set({
          status: 'opening',
          runtime: plan.event.runtime,
          ...(runtimeChanged || runnerChanged || priorHistoryOnly
            ? { runtimeSessionId: null }
            : {}),
          runEpoch: nextEpoch,
          closedAt: null,
          updatedAt: nowMs(),
          machineId: runner,
        })
        .where(
          and(
            eq(session.id, fresh.id),
            eq(session.runEpoch, fresh.runEpoch),
            eq(session.status, fresh.status),
          ),
        )
        .run();
      if (claimed.changes !== 1) {
        claimLost = true;
        return;
      }
      updateFollowup(deps.db, followup.id, {
        state: 'resuming',
        targetEpoch: nextEpoch,
        machineId: runner,
        userRecordEmitted: 1,
      });
    },
    { behavior: 'immediate' },
  );
  if (claimLost) return { ok: true };
  if (!isShipFollowup) {
    if (options.reopenTodo !== false) {
      reopenTodoForFollowup(deps, fresh.id);
    }
    restoreChiefWatchForWorkerSession(deps, { teamId: deps.teamId, sessionId: fresh.id });
  }
  plan.recordMetadata();
  preserveContinuationPrompt(deps, fresh.id, priorMetaForShip?.prompt);
  deps.machineHub.sendToMachine(runner, plan.event);
  return { ok: true };
}

/** Relay the owner's message into the live turn the runner already holds. */
async function relayFollowupToLiveSession(
  deps: OarWorkerDispatchDeps,
  row: SessionRow,
  followup: FollowupRow,
  options: { reopenTodo?: boolean } = {},
): Promise<{ ok: true; queued?: boolean }> {
  const machineId = row.machineId;
  if (machineId === null || !deps.machineHub.isConnected(machineId)) {
    return queueFollowupOffline(deps, row, followup);
  }
  const meta = deps.store.readSessionMetadata(row.id);
  const isShipFollowup =
    meta?.pendingShip != null &&
    followup.clientMessageId === shipClientMessageId(meta.pendingShip.shipId);
  const needsWarmIdleReset =
    row.status === 'warm_idle' && meta?.pendingModelSwitchEpoch === row.runEpoch;
  if (isShipFollowup || needsWarmIdleReset) {
    updateFollowup(deps.db, followup.id, { state: 'queued_offline', targetEpoch: null });
    if (row.status === 'warm_idle') disposeWarmIdleForShip(deps, row);
    return { ok: true, queued: true };
  }
  updateFollowup(deps.db, followup.id, {
    state: 'relayed',
    targetEpoch: row.runEpoch,
    machineId,
  });
  const event = machineOarWorkerInputEventSchema.parse({
    type: 'oar.worker.input',
    sessionId: row.id,
    runEpoch: row.runEpoch,
    text: followup.text,
    clientMessageId: followup.clientMessageId,
  });
  if (!deps.machineHub.sendToMachine(machineId, event)) {
    updateFollowup(deps.db, followup.id, { state: 'queued_offline', targetEpoch: null });
    return { ok: true, queued: true };
  }
  trackPendingOarWorkerInput({
    sessionId: row.id,
    teamId: row.teamId,
    machineId,
    runEpoch: row.runEpoch,
    clientMessageId: followup.clientMessageId,
    text: followup.text,
  });
  if (row.status !== 'active' && row.status !== 'opening') {
    const promoted = deps.db
      .update(session)
      .set({ status: 'active', closedAt: null, updatedAt: nowMs() })
      .where(
        and(
          eq(session.id, row.id),
          eq(session.runEpoch, row.runEpoch),
          eq(session.status, row.status),
        ),
      )
      .run();
    if (promoted.changes !== 1) return { ok: true };
  }
  if (options.reopenTodo !== false) {
    reopenTodoForFollowup(deps, row.id);
  }
  restoreChiefWatchForWorkerSession(deps, { teamId: deps.teamId, sessionId: row.id });
  return { ok: true };
}

/**
 * FIFO drain for one session: relay to a live turn, resume a settled one, and wait for the
 * stopping turn to settle. Offline runners keep rows queued until presence drains them.
 */
export async function drainOarSessionFollowups(
  deps: OarWorkerDispatchDeps,
  sessionId: string,
  options: { resendInFlight?: boolean; reopenTodo?: boolean; allowTerminalRetry?: boolean } = {},
): Promise<void> {
  const initialRow = sessionRow(deps.db, sessionId);
  if (
    initialRow !== undefined &&
    options.allowTerminalRetry !== true &&
    failedEpochRetryStopped(deps, initialRow)
  ) {
    return;
  }
  for (const followup of listPendingFollowupsForSession(deps.db, sessionId)) {
    const row = sessionRow(deps.db, sessionId);
    if (!row || row.teamId !== deps.teamId) return;
    const machineId = row.machineId;
    if (
      (machineId === null && !isSettledOarFollowupStatus(row.status)) ||
      (machineId !== null &&
        !deps.machineHub.isConnected(machineId) &&
        !(row.status === 'rate_limited' && isSettledOarFollowupStatus(row.status)))
    ) {
      await queueFollowupOffline(deps, row, followup);
      continue;
    }
    if (isStoppingOarStatus(row.status)) {
      updateFollowup(deps.db, followup.id, {
        state: 'queued_offline',
        targetEpoch: null,
      });
      continue;
    }
    if (isSettledOarFollowupStatus(row.status)) {
      // Only the first pending follow-up becomes the next epoch's prompt; the rest drain
      // once that epoch is live or settles so nothing is injected before the runner opened it.
      // A delivered ship still owns an interrupted epoch until the ship settles, so its
      // restart stays ahead of newer steers even though `delivered` is not a pending state.
      const interruptedShip = shipFollowupOwningEpoch(deps, row.id, row.runEpoch);
      await resumeSettledSessionWithFollowup(deps, row, interruptedShip ?? followup, {
        reopenTodo: options.reopenTodo,
      });
      return;
    }
    if (machineId === null) continue;
    if (isLiveOarInputStatus(row.status)) {
      const shipFollowup = pendingShipForFollowup(deps, sessionId, followup.clientMessageId);
      if (
        shipFollowup !== null &&
        !(followup.state === 'resuming' && followup.targetEpoch === row.runEpoch)
      ) {
        updateFollowup(deps.db, followup.id, {
          state: 'queued_offline',
          targetEpoch: null,
        });
        if (row.status === 'warm_idle') disposeWarmIdleForShip(deps, row);
        return;
      }
      if (followup.state === 'resuming' && followup.targetEpoch === row.runEpoch) {
        if (
          options.resendInFlight === true &&
          row.status === 'opening' &&
          !epochHasRecords(deps.store, row.id, row.runEpoch)
        ) {
          const plan = followupStartEventPlan(deps, row, {
            runEpoch: row.runEpoch,
            followup,
            targetRunner: runnerRef(deps.db, machineId),
          });
          plan.recordMetadata();
          deps.machineHub.sendToMachine(machineId, plan.event);
        }
        continue;
      }
      if (
        followup.state === 'relayed' &&
        followup.targetEpoch === row.runEpoch &&
        options.resendInFlight !== true
      ) {
        continue;
      }
      if (followup.state === 'queued_offline' && followup.targetEpoch === row.runEpoch) {
        // Attempted on this live epoch and rejected: newer input must not pass it.
        if (row.status === 'warm_idle') {
          deps.machineHub.sendToMachine(
            machineId,
            machineOarWorkerDisposeEventSchema.parse({
              type: 'oar.worker.dispose',
              sessionId: row.id,
              runEpoch: row.runEpoch,
            }),
          );
        }
        return;
      }
      if (followup.userRecordEmitted === 1) {
        // The owner bubble was already appended while settled/offline. Relaying via
        // `oar.worker.input` would make `forwardOarWorkerInputs` emit a second `user` bubble.
        // If the prior turn is now holding `warm_idle`, ask the runner to dispose warm_idle
        // immediately so this follow-up resumes cleanly at `runEpoch + 1` with zero duplicate.
        if (row.status === 'warm_idle') {
          deps.machineHub.sendToMachine(
            machineId,
            machineOarWorkerDisposeEventSchema.parse({
              type: 'oar.worker.dispose',
              sessionId: row.id,
              runEpoch: row.runEpoch,
            }),
          );
        }
        return;
      }
      await relayFollowupToLiveSession(deps, row, followup, { reopenTodo: options.reopenTodo });
    }
  }
}

function followupRecordPayload(
  record: StreamRecord,
): { readonly clientMessageId: string; readonly payload: Record<string, unknown> } | undefined {
  if (
    record.payload === null ||
    typeof record.payload !== 'object' ||
    Array.isArray(record.payload)
  ) {
    return undefined;
  }
  const payload = record.payload as Record<string, unknown>;
  return typeof payload.clientMessageId === 'string'
    ? { clientMessageId: payload.clientMessageId, payload }
    : undefined;
}

export function noteOarFollowupUserEchoFromRecord(db: Db, record: StreamRecord): void {
  if (record.kind !== 'user') return;
  const parsed = followupRecordPayload(record);
  if (parsed === undefined) return;
  const row = getFollowup(db, record.sessionId, parsed.clientMessageId);
  if (!row || row.userRecordEmitted === 1) return;
  if (row.targetEpoch !== null && row.targetEpoch !== record.runEpoch) return;
  updateFollowup(db, row.id, { userRecordEmitted: 1 });
}

export function markOarFollowupInputRejected(
  db: Db,
  input: { sessionId: string; clientMessageId: string; runEpoch: number },
): void {
  const row = getFollowup(db, input.sessionId, input.clientMessageId);
  if (row?.state !== 'relayed' || row.targetEpoch !== input.runEpoch) return;
  updateFollowup(db, row.id, { state: 'queued_offline' });
}

/**
 * A runner `input_delivery` landed/queued outcome proves what the server's own send
 * could not. User echoes are transcript correlation only, never delivery proof.
 */
export function markOarFollowupDeliveredFromRecord(db: Db, record: StreamRecord): void {
  const parsed = followupRecordPayload(record);
  if (parsed === undefined) return;

  if (
    record.kind === 'lifecycle' &&
    parsed.payload.event === 'input_delivery' &&
    (parsed.payload.outcome === 'landed' || parsed.payload.outcome === 'queued')
  ) {
    markFollowupDelivered(db, record.sessionId, parsed.clientMessageId, record.runEpoch);
  }
}

const TERMINAL_NON_RETRIABLE_PREPARE_FAILURES: readonly string[] = [
  'invalid_request',
  'auth',
  'billing',
  'model_unavailable',
];

interface EpochFailure {
  deterministic: boolean;
  historyOnly: boolean;
  cause: string;
}

function epochFailure(store: OarStreamStore, sessionId: string, runEpoch: number): EpochFailure {
  let deterministic = false;
  let historyOnly = false;
  let text = '';
  for (const record of store.readAll(sessionId)) {
    if (record.runEpoch !== runEpoch || record.kind !== 'error') continue;
    if (
      typeof record.payload !== 'object' ||
      record.payload === null ||
      Array.isArray(record.payload)
    ) {
      continue;
    }
    const payload = record.payload as Record<string, unknown>;
    const reason =
      typeof payload.reason === 'string'
        ? payload.reason
        : typeof payload.message === 'string'
          ? payload.message
          : typeof payload.detail === 'string'
            ? payload.detail
            : '';
    if (reason !== '') {
      text = reason;
      if (isAcpHistoryOnlySessionError(reason)) historyOnly = true;
    }
    if (
      payload.code === 'workspace_prepare_failed' ||
      reason.includes(RETRY_PARKED_MARK) ||
      (payload.event === 'runner_refused' &&
        typeof payload.failure === 'string' &&
        TERMINAL_NON_RETRIABLE_PREPARE_FAILURES.includes(payload.failure))
    ) {
      deterministic = true;
    }
  }
  const classified = classifyRetryFailureWithCode(text, null);
  return {
    deterministic: deterministic || (text !== '' && classified.failureClass === 'permanent'),
    historyOnly,
    cause:
      classified.reasonCode === 'unknown' ? `unknown:${text.slice(0, 80)}` : classified.reasonCode,
  };
}

function failedEpochRetryStopped(deps: OarWorkerDispatchDeps, row: SessionRow): boolean {
  if (row.status !== 'failed') return false;
  return (
    listPendingFollowupsForSession(deps.db, row.id).some(
      (followup) => followup.failureStreak >= RETRY_STREAK_LIMIT,
    ) || epochFailure(deps.store, row.id, row.runEpoch).deterministic
  );
}

/**
 * Boundary race: a follow-up relayed into a turn that ended (or was refused) is still
 * unconfirmed. Re-queue it and resume at the next epoch instead of dropping it.
 */
interface TerminalFollowupPlan {
  followup: FollowupRow;
  delivered: boolean;
  streak?: { failureStreak: number; failureCause: string | null };
  retry: boolean;
}

function planTerminalFollowups(
  deps: OarWorkerDispatchDeps,
  input: { sessionId: string; runEpoch: number; status: string },
): TerminalFollowupPlan[] {
  const hadProgress = epochHasExecutionEvidence(deps.store, input.sessionId, input.runEpoch);
  const failure =
    input.status === 'failed' && !hadProgress
      ? epochFailure(deps.store, input.sessionId, input.runEpoch)
      : null;
  const plans: TerminalFollowupPlan[] = [];
  for (const followup of listPendingFollowupsForSession(deps.db, input.sessionId)) {
    if (followup.targetEpoch !== input.runEpoch) continue;
    if (followup.state === 'resuming' && hadProgress) {
      plans.push({ followup, delivered: true, retry: false });
    } else if (failure === null) {
      plans.push({
        followup,
        delivered: false,
        ...(input.status === 'failed' ? { streak: { failureStreak: 0, failureCause: null } } : {}),
        retry: true,
      });
    } else {
      const failureStreak =
        followup.failureCause === failure.cause ? followup.failureStreak + 1 : 1;
      plans.push({
        followup,
        delivered: false,
        streak: { failureStreak, failureCause: failure.cause },
        retry: !failure.deterministic && failureStreak < RETRY_STREAK_LIMIT,
      });
    }
  }
  return plans;
}

export function failedEpochRetryOwed(
  deps: OarWorkerDispatchDeps,
  input: { sessionId: string; runEpoch: number },
): boolean {
  return planTerminalFollowups(deps, { ...input, status: 'failed' }).some((plan) => plan.retry);
}

export async function resumeRelayedFollowupsOnTerminalStatus(
  deps: OarWorkerDispatchDeps,
  input: { sessionId: string; runEpoch: number; status: string },
): Promise<void> {
  if (!isSettledOarFollowupStatus(input.status)) return;
  const plans = planTerminalFollowups(deps, input);
  for (const plan of plans) {
    updateFollowup(
      deps.db,
      plan.followup.id,
      plan.delivered
        ? { state: 'delivered', userRecordEmitted: 1 }
        : { state: 'queued_offline', targetEpoch: null, ...plan.streak },
    );
  }
  if (plans.some((plan) => plan.retry)) await drainOarSessionFollowups(deps, input.sessionId);
}

/** Presence drain: every queued/unconfirmed follow-up for a reconnecting runner. */
export async function drainQueuedOarFollowupsForMachine(
  deps: OarWorkerDispatchDeps,
  machineId: string,
): Promise<void> {
  const sessionIds = new Set(
    listQueuedFollowupsForMachine(deps.db, machineId).map((r) => r.sessionId),
  );
  for (const sessionId of sessionIds) {
    const row = sessionRow(deps.db, sessionId);
    if (row !== undefined && failedEpochRetryStopped(deps, row)) continue;
    await drainOarSessionFollowups(deps, sessionId, { resendInFlight: true });
  }
}

export function relayOarWorkerInputSync(
  deps: { machineHub?: SessionHub | undefined },
  row: { id: string; machineId: string | null; status: string; runEpoch: number },
  text: string,
  clientMessageId?: string,
): void {
  if (
    row.machineId === null ||
    deps.machineHub === undefined ||
    !deps.machineHub.isConnected(row.machineId)
  ) {
    throw new HttpError(409, 'Runner is offline.');
  }
  const event = machineOarWorkerInputEventSchema.parse({
    type: 'oar.worker.input',
    sessionId: row.id,
    runEpoch: row.runEpoch,
    text,
    ...(clientMessageId !== undefined ? { clientMessageId } : {}),
  });
  if (!deps.machineHub.sendToMachine(row.machineId, event)) {
    throw new HttpError(409, 'Runner is offline.');
  }
}

/**
 * Owner input from the session drawer. Live turns relay in place; settled ones resume at
 * the next epoch; offline or stopping ones queue durably and are drained later. The
 * `(sessionId, clientMessageId)` ledger makes retries idempotent.
 */
export async function appendFollowupToParkedOfflineSession(
  deps: Pick<OarWorkerDispatchDeps, 'db' | 'teamId' | 'store'>,
  row: SessionRow,
  body: { text: string; clientMessageId?: string; attachmentIds?: readonly string[] },
  opts?: {
    origin?: 'user' | 'coordinator';
    grantAttachmentIds?: readonly string[];
    grantAttachmentTexts?: readonly string[];
  },
): Promise<{ ok: true; queued: true }> {
  const clientMessageId = body.clientMessageId ?? `auto-${newRecordId()}`;
  const existingMeta = deps.store.readSessionMetadata(row.id) ?? {};
  const priorIds = existingMeta.parkedFollowupIds ?? [];
  if (priorIds.includes(clientMessageId)) {
    return { ok: true, queued: true };
  }
  const basePrompt = existingMeta.prompt?.trim() ?? '';
  const addition = body.text.trim();
  const nextPrompt = basePrompt
    ? addition
      ? `${basePrompt}\n\n[Follow-up added before start]\n${addition}`
      : basePrompt
    : addition;
  const origin = opts?.origin ?? 'user';
  const nextOwnerInputs =
    origin === 'user'
      ? [...(existingMeta.ownerInputs ?? []), { text: body.text, at: nowMs() }].slice(-100)
      : existingMeta.ownerInputs;
  deps.store.writeSessionMetadata(row.id, {
    ...existingMeta,
    ...(nextPrompt ? { prompt: nextPrompt } : {}),
    ...(nextOwnerInputs !== undefined ? { ownerInputs: nextOwnerInputs } : {}),
    parkedFollowupIds: [...priorIds, clientMessageId].slice(-100),
  });
  if (origin === 'user') {
    try {
      grantWorkerAttachments(deps, row.id, {
        texts: opts?.grantAttachmentTexts ?? [body.text],
        attachmentIds: [...(body.attachmentIds ?? []), ...(opts?.grantAttachmentIds ?? [])],
        verify: true,
      });
    } catch {}
  } else if (opts?.grantAttachmentIds !== undefined && opts.grantAttachmentIds.length > 0) {
    try {
      grantWorkerAttachments(deps, row.id, {
        attachmentIds: opts.grantAttachmentIds,
        verify: true,
      });
    } catch {}
  }
  const alreadyRecorded = deps.store
    .readAll(row.id)
    .some(
      (record) =>
        record.kind === 'user' &&
        (record.payload as { clientMessageId?: string })?.clientMessageId === clientMessageId,
    );
  if (!alreadyRecorded) {
    await appendServerOarRecords(deps.store, {
      sessionId: row.id,
      runEpoch: row.runEpoch,
      records: [
        {
          kind: 'user' as const,
          payload: {
            text: body.text,
            clientMessageId,
          },
        },
      ],
    });
  }
  return { ok: true, queued: true };
}

export async function relayOarWorkerInput(
  deps: OarWorkerDispatchDeps,
  sessionId: string,
  body: OarWorkerInputRequest,
  opts?: {
    origin?: 'user' | 'coordinator';
    grantAttachmentIds?: readonly string[];
    grantAttachmentTexts?: readonly string[];
  },
): Promise<{ ok: true; queued?: boolean }> {
  const origin = opts?.origin ?? 'user';
  const row = sessionRow(deps.db, sessionId);
  if (!row || row.teamId !== deps.teamId) throw notFound(`OAR session ${sessionId}`);
  if (row.projectId !== null) assertProjectWritable(deps.db, row.teamId, row.projectId);
  if (row.machineId === null && row.status === 'parked_offline') {
    return appendFollowupToParkedOfflineSession(deps, row, body, opts);
  }
  const machineId =
    row.machineId ??
    (row.status === 'rate_limited' ? (resolveFollowupRunner(deps, row)?.id ?? null) : null);
  if (machineId === null) throw new HttpError(409, 'OAR session has no runner.');
  if (origin === 'user' && row.mergeConflict?.state === 'stuck') {
    deps.db.update(session).set({ mergeConflict: null }).where(eq(session.id, sessionId)).run();
  }
  if (row.ship?.state === 'queued') leaveMergeQueue(deps, sessionId);
  if (row.status === 'failed' && origin === 'user') {
    for (const stopped of listPendingFollowupsForSession(deps.db, sessionId)) {
      updateFollowup(deps.db, stopped.id, { failureStreak: 0, failureCause: null });
    }
  }

  const clientMessageId = body.clientMessageId ?? `auto-${newRecordId()}`;
  if (!isQuestionOutcomeClientMessageId(clientMessageId)) {
    const humanOrigin = origin === 'user';
    closeTaskCardsForSession(
      { db: deps.db, ...(deps.convHub !== undefined ? { convHub: deps.convHub } : {}) },
      sessionId,
      humanOrigin ? ASK_CLOSED_BY_MESSAGE_REASON : AGENT_TURN_END_REASON,
      {
        includeParked: true,
        parkedOnly: true,
        cancelKind: humanOrigin ? 'superseded_by_message' : 'turn_ended',
      },
    );
  }
  const existing = getFollowup(deps.db, sessionId, clientMessageId);
  if (existing) {
    const runnerOnline = deps.machineHub.isConnected(machineId);
    if (existing.state === 'delivered') return { ok: true };
    if (!runnerOnline) return { ok: true, queued: true };
    if (existing.state === 'queued_offline') {
      await drainOarSessionFollowups(deps, sessionId, { allowTerminalRetry: true });
      return { ok: true };
    }
    // Relay/resume already in flight for the current epoch: never prompt twice.
    if (existing.targetEpoch === row.runEpoch) {
      if (existing.state === 'relayed' && isLiveOarInputStatus(row.status)) return { ok: true };
      if (existing.state === 'resuming') return { ok: true };
    }
    updateFollowup(deps.db, existing.id, { state: 'queued_offline', targetEpoch: null });
    await drainOarSessionFollowups(deps, sessionId, { allowTerminalRetry: true });
    return { ok: true };
  }
  const insertNewFollowup = (state: FollowupState, targetEpoch: number | null): FollowupRow => {
    const followup = insertFollowup(deps.db, {
      sessionId,
      teamId: row.teamId,
      machineId,
      clientMessageId,
      text: body.text,
      state,
      targetEpoch,
      userRecordEmitted: false,
    });
    if (origin === 'user') {
      try {
        grantWorkerAttachments(deps, sessionId, {
          texts: opts?.grantAttachmentTexts ?? [body.text],
          attachmentIds: [...(body.attachmentIds ?? []), ...(opts?.grantAttachmentIds ?? [])],
          verify: true,
        });
      } catch {}
      try {
        const existingMeta = deps.store.readSessionMetadata(sessionId);
        const ownerInputs = [
          ...(existingMeta?.ownerInputs ?? []),
          { text: body.text, at: nowMs() },
        ].slice(-100);
        deps.store.writeSessionMetadata(sessionId, { ...(existingMeta ?? {}), ownerInputs });
      } catch {
        // best-effort metadata enrichment
      }
    } else if (opts?.grantAttachmentIds !== undefined && opts.grantAttachmentIds.length > 0) {
      try {
        grantWorkerAttachments(deps, sessionId, {
          attachmentIds: opts.grantAttachmentIds,
          verify: true,
        });
      } catch {}
    }
    return followup;
  };

  if (!deps.machineHub.isConnected(machineId)) {
    let effectiveRow = row;
    if (row.status === 'warm_idle') {
      effectiveRow = await deps.store.updateSessionStatus({
        sessionId: row.id,
        status: 'disposed',
      });
    }
    const followup = insertNewFollowup('queued_offline', null);
    return queueFollowupOffline(deps, effectiveRow, followup);
  }

  if (isStoppingOarStatus(row.status)) {
    insertNewFollowup('queued_offline', null);
    return { ok: true, queued: true };
  }

  if (isSettledOarFollowupStatus(row.status)) {
    insertNewFollowup('queued_offline', null);
    await drainOarSessionFollowups(deps, sessionId, { allowTerminalRetry: true });
    return { ok: true };
  }

  if (!isLiveOarInputStatus(row.status)) {
    // Unknown status: queue rather than refuse, so the message is never lost.
    const followup = insertNewFollowup('queued_offline', null);
    return queueFollowupOffline(deps, row, followup);
  }

  const shipFollowup = pendingShipForFollowup(deps, sessionId, clientMessageId);
  if (shipFollowup !== null) {
    insertNewFollowup('queued_offline', null);
    if (row.status === 'warm_idle') disposeWarmIdleForShip(deps, row);
    return { ok: true, queued: true };
  }

  if (listPendingFollowupsForSession(deps.db, sessionId).length > 0) {
    const followup = insertNewFollowup('queued_offline', null);
    await drainOarSessionFollowups(deps, sessionId);
    const drained = getFollowup(deps.db, sessionId, followup.clientMessageId);
    return { ok: true, ...(drained?.state === 'queued_offline' ? { queued: true } : {}) };
  }

  const followup = insertNewFollowup('relayed', row.runEpoch);
  return relayFollowupToLiveSession(deps, row, followup);
}
