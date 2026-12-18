import {
  acpProviderId,
  type ConversationModelOut,
  classifyRetryFailureWithCode,
  devinWireModelAtEffort,
  isAcpProviderId,
  isModelStop,
  type ModelRef,
  type ModelSource,
  type PickModelBody,
  parseAcpWireModel,
  type RetryReasonCode,
  type StepFailureCode,
  stepFailureCodeSchema,
  type TopModel,
  TRANSCRIPT_PROMPT_ROW_ID_PREFIX,
  UNAVAILABLE_FAVORITES_MAX,
  type UsableFavorite,
} from '@cairn/shared';
import { and, desc, eq, isNull, notLike, or, sql } from 'drizzle-orm';
import type { Db } from '../db/client.js';
import { build, chiefMessage, provider, session } from '../db/schema.js';
import { HttpError, notFound, taskArchived } from '../lib/errors.js';
import {
  type ChiefDeps,
  getChiefThread,
  latestThreadTurnError,
  rewindChiefThread,
} from './chief.js';
import { saveThreadModel } from './conversation-model-store.js';
import { wakeCoordinator } from './coordinator-context.js';
import { taskRunnableSources } from './providers.js';
import { readWaitingQuotaWaits } from './quota-classifier.js';
import { releaseParkedSteps } from './quota-wait.js';
import { coordinatorProfile } from './routing-rules.js';
import { getTodo } from './todos.js';
import { readTopModels } from './top-models.js';

interface UnavailableModel {
  provider: string | null;
  modelId: string | null;
  wholeProvider: boolean;
}

function isUnavailable(favorite: TopModel, wire: string, out: UnavailableModel | null): boolean {
  if (out === null || out.provider === null || favorite.provider !== out.provider) return false;
  if (out.wholeProvider) return true;
  return out.modelId === favorite.modelId || out.modelId === wire;
}

function usableFavoriteModels(
  favorites: readonly TopModel[],
  sources: readonly ModelSource[],
  out: UnavailableModel | null,
  limit: number = UNAVAILABLE_FAVORITES_MAX,
): UsableFavorite[] {
  const usable: UsableFavorite[] = [];
  const seen = new Set<string>();
  const appendCandidate = (candidate: TopModel, displayName: string, wire: string): boolean => {
    if (isUnavailable(candidate, wire, out)) return false;
    const key = `${candidate.provider}/${wire}`;
    if (seen.has(key)) return false;
    seen.add(key);
    usable.push({ ...candidate, name: displayName, wireModelId: wire });
    return usable.length >= limit;
  };

  for (const favorite of favorites) {
    const wire =
      devinWireModelAtEffort(favorite.provider, favorite.modelId, favorite.thinkingLevel) ??
      favorite.modelId;
    const runnable = sources
      .filter(
        (source) =>
          (source.provider ?? source.runtime) === favorite.provider &&
          source.installed &&
          source.auth?.state !== 'not-logged-in',
      )
      .flatMap((source) => source.models)
      .find(
        (model) =>
          (model.id === favorite.modelId || model.id === wire) &&
          model.liveness !== 'dead' &&
          model.updateRequired === undefined,
      );
    if (runnable === undefined) continue;
    if (appendCandidate(favorite, runnable.name, wire)) return usable;
  }

  if (usable.length === 0) {
    for (const source of sources) {
      if (!source.installed || source.auth?.state === 'not-logged-in') continue;
      const sourceProvider = source.provider ?? source.runtime;
      for (const model of source.models) {
        if (model.liveness === 'dead' || model.updateRequired !== undefined) continue;
        const candidate: TopModel = {
          provider: sourceProvider,
          modelId: model.id,
          thinkingLevel: null,
        };
        if (appendCandidate(candidate, model.name, model.id)) return usable;
      }
    }
  }

  return usable;
}

interface StoppedTurn {
  teamId: string;
  stepIds: string[];
  parked: boolean;
  out: UnavailableModel;
  reason: ConversationModelOut['reason'];
  resumesAt: number | null;
  ownerMessageId: string | null;
}

function stopReason(code: RetryReasonCode | null): ConversationModelOut['reason'] {
  if (code === 'quota' || code === 'spend_limit') return 'quota';
  if (code === 'rate_limit' || code === 'rate_limit_exhausted') return 'rate_limit';
  return 'unavailable';
}

function modelStopCode(
  errorMessage: string | null,
  failureCode: StepFailureCode | null,
): RetryReasonCode | null {
  const reason = classifyRetryFailureWithCode(errorMessage ?? '', failureCode).reasonCode;
  if (isModelStop(reason)) return reason;
  if (errorMessage != null && /rate.?limit|quota|usage limit|credit balance/i.test(errorMessage)) {
    return 'quota';
  }
  return null;
}

function resolveErrorProviderId(
  db: Db,
  teamId: string,
  error: { providerId?: string; provider?: string },
  fallback: string | null,
): string | null {
  if (error.providerId !== undefined) {
    const byId = db
      .select({ providerId: provider.providerId })
      .from(provider)
      .where(and(eq(provider.id, error.providerId), eq(provider.teamId, teamId)))
      .get();
    if (byId !== undefined) return byId.providerId;
  }
  if (error.provider !== undefined && error.provider.trim() !== '') {
    const trimmed = error.provider.trim();
    const byProvider = db
      .select({ providerId: provider.providerId })
      .from(provider)
      .where(
        and(
          eq(provider.teamId, teamId),
          or(eq(provider.providerId, trimmed), eq(provider.label, trimmed)),
        ),
      )
      .get();
    if (byProvider !== undefined) return byProvider.providerId;
    if (fallback !== null && fallback.toLowerCase() === trimmed.toLowerCase()) return fallback;
    return trimmed;
  }
  return fallback;
}

function latestUserMessageBefore(db: Db, threadId: string, createdAt: number): string | null {
  return (
    db
      .select({ id: chiefMessage.id })
      .from(chiefMessage)
      .where(
        and(
          eq(chiefMessage.threadId, threadId),
          eq(chiefMessage.role, 'user'),
          or(isNull(chiefMessage.origin), eq(chiefMessage.origin, 'user')),
          notLike(chiefMessage.id, `${TRANSCRIPT_PROMPT_ROW_ID_PREFIX}%`),
          sql`${chiefMessage.createdAt} <= ${createdAt}`,
        ),
      )
      .orderBy(desc(chiefMessage.createdAt), sql`rowid desc`)
      .limit(1)
      .get()?.id ?? null
  );
}

function usableFavorites(db: Db, stopped: StoppedTurn, limit?: number): UsableFavorite[] {
  return usableFavoriteModels(
    readTopModels(db, stopped.teamId).models ?? [],
    taskRunnableSources({ db }, stopped.teamId),
    stopped.out,
    limit,
  );
}

function requireUsableFavorite(db: Db, stopped: StoppedTurn, body: PickModelBody): ModelRef {
  const picked = usableFavorites(db, stopped, Number.POSITIVE_INFINITY).find(
    (model) =>
      model.provider === body.provider &&
      model.modelId === body.modelId &&
      model.thinkingLevel === body.thinkingLevel,
  );
  if (picked === undefined) {
    throw new HttpError(409, 'This model is not a usable favorite model right now', 'conflict');
  }
  return { provider: picked.provider, modelId: picked.wireModelId };
}

function stoppedOarSession(
  db: Db,
  teamId: string,
  sessionId: string,
  configured: ModelRef | null,
): StoppedTurn | null {
  const row = db
    .select({ id: session.id, runtime: session.runtime, status: session.status })
    .from(session)
    .where(and(eq(session.id, sessionId), eq(session.teamId, teamId)))
    .get();
  if (row === undefined || row.status !== 'rate_limited') return null;
  const quota = readWaitingQuotaWaits(db, [sessionId]).get(sessionId) ?? null;
  const parsedAcp =
    row.runtime === 'acp' ? parseAcpWireModel(quota?.modelId ?? configured?.modelId) : null;
  const acpAgentProvider =
    row.runtime === 'acp'
      ? parsedAcp !== null
        ? acpProviderId(parsedAcp.agentId)
        : configured?.provider && isAcpProviderId(configured.provider)
          ? configured.provider
          : undefined
      : undefined;
  const runtimeProvider =
    acpAgentProvider ?? (row.runtime === 'claude' ? 'claude-code' : row.runtime);
  const providerId = quota?.providerId ?? configured?.provider ?? runtimeProvider;
  const rawModelId = quota?.modelId ?? configured?.modelId ?? null;
  return {
    teamId,
    stepIds: [sessionId],
    parked: true,
    out: {
      provider: providerId,
      modelId: parsedAcp?.modelId ?? rawModelId,
      wholeProvider: true,
    },
    reason: quota?.kind === 'capacity' ? 'rate_limit' : 'quota',
    resumesAt: quota?.probeAt ?? null,
    ownerMessageId: null,
  };
}

function stoppedBuild(deps: { db: Db }, buildId: string): StoppedTurn | null {
  const row = deps.db.select().from(build).where(eq(build.id, buildId)).get();
  if (!row) {
    const sess = deps.db
      .select({ teamId: session.teamId })
      .from(session)
      .where(eq(session.id, buildId))
      .get();
    if (sess === undefined) throw notFound(`build ${buildId}`);
    return stoppedOarSession(deps.db, sess.teamId, buildId, null);
  }
  const todoRecord = getTodo(deps, row.todoId);
  if (!todoRecord) throw notFound(`todo ${row.todoId}`);
  if (todoRecord.archivedAt != null) throw taskArchived();
  if (todoRecord.latestBuildId !== buildId) return null;
  return stoppedOarSession(deps.db, todoRecord.teamId, buildId, null);
}

function stoppedChiefTurn(deps: { db: Db }, teamId: string, threadId: string): StoppedTurn | null {
  const thread = getChiefThread(deps, threadId);
  if (thread === undefined || thread.teamId !== teamId) throw notFound(`chief thread ${threadId}`);
  if (thread.activeRun !== null) return null;
  const latestError = latestThreadTurnError(deps.db, threadId);
  if (latestError === null) return null;
  const parsedCode = stepFailureCodeSchema.safeParse(latestError.error.failureCode);
  const typedFailureCode = parsedCode.success ? parsedCode.data : null;
  const failureCode = modelStopCode(latestError.error.message, typedFailureCode);
  if (failureCode === null) return null;
  const configured = coordinatorProfile(deps.db, teamId, thread.projectId, threadId);
  const failedProvider = resolveErrorProviderId(
    deps.db,
    teamId,
    latestError.error,
    configured?.provider ?? null,
  );
  const failedModelId = latestError.error.model ?? configured?.modelId ?? null;
  const wholeProvider = failureCode !== 'model_unavailable';
  if (configured?.provider != null && failedProvider !== null) {
    if (configured.provider !== failedProvider) return null;
    if (!wholeProvider && configured.modelId != null && configured.modelId !== failedModelId) {
      return null;
    }
  }
  const classified = classifyRetryFailureWithCode(latestError.error.message, typedFailureCode);
  const ownerMessageId =
    latestError.ownerMessageIds.at(-1) ??
    latestUserMessageBefore(deps.db, threadId, latestError.createdAt);
  return {
    teamId,
    stepIds: [latestError.stepId],
    parked: false,
    out: {
      provider: failedProvider,
      modelId: failedModelId,
      wholeProvider,
    },
    reason: stopReason(failureCode),
    resumesAt: classified.resetAt,
    ownerMessageId,
  };
}

function outOfStop(stopped: StoppedTurn | null): ConversationModelOut | null {
  if (stopped === null || stopped.out.provider === null) return null;
  return {
    provider: stopped.out.provider,
    modelId: stopped.out.modelId,
    wholeProvider: stopped.out.wholeProvider,
    reason: stopped.reason,
    resumesAt: stopped.resumesAt,
  };
}

export function stoppedChiefModel(
  db: Db,
  teamId: string,
  threadId: string,
): ConversationModelOut | null {
  return outOfStop(stoppedChiefTurn({ db }, teamId, threadId));
}

export function stoppedBuildModel(db: Db, buildId: string): ConversationModelOut | null {
  return outOfStop(stoppedBuild({ db }, buildId));
}

export function stoppedWorkerSessionModel(
  db: Db,
  teamId: string,
  sessionId: string,
  configured: ModelRef | null,
): ConversationModelOut | null {
  return outOfStop(stoppedOarSession(db, teamId, sessionId, configured));
}

function chosenModel(body: PickModelBody): TopModel {
  return { provider: body.provider, modelId: body.modelId, thinkingLevel: body.thinkingLevel };
}

export function chiefModelChoices(
  deps: ChiefDeps,
  teamId: string,
  threadId: string,
): UsableFavorite[] {
  const stopped = stoppedChiefTurn(deps, teamId, threadId);
  return stopped === null ? [] : usableFavorites(deps.db, stopped);
}

export function rerunProviderFailedChiefTurn(
  deps: ChiefDeps,
  teamId: string,
  threadId: string,
): void {
  const thread = getChiefThread(deps, threadId);
  if (thread === undefined || thread.teamId !== teamId || thread.activeRun !== null) return;
  const latestError = latestThreadTurnError(deps.db, threadId);
  if (latestError === null) return;
  const ownerMessageId =
    latestError.ownerMessageIds.at(-1) ??
    latestUserMessageBefore(deps.db, threadId, latestError.createdAt);
  if (ownerMessageId === null) return;
  const parsedCode = stepFailureCodeSchema.safeParse(latestError.error.failureCode);
  const reason = classifyRetryFailureWithCode(
    latestError.error.message,
    parsedCode.success ? parsedCode.data : null,
  ).reasonCode;
  if (reason !== 'network' && !isModelStop(reason)) return;
  rewindChiefThread(deps, teamId, threadId, { messageId: ownerMessageId });
}

export function pickChiefTurnModel(
  deps: ChiefDeps,
  teamId: string,
  threadId: string,
  body: PickModelBody,
): { mode: 'released' | 'rerun' } {
  const stopped = stoppedChiefTurn(deps, teamId, threadId);
  if (stopped === null) {
    throw new HttpError(409, 'The latest turn did not stop on its model', 'conflict');
  }
  const picked = requireUsableFavorite(deps.db, stopped, body);
  saveThreadModel(deps.db, threadId, chosenModel(body));
  if (stopped.parked) {
    releaseParkedSteps(deps, teamId, stopped.stepIds, picked);
    wakeCoordinator(threadId);
    deps.hub.publish(teamId, () => ({ type: 'chief.updated' }));
    return { mode: 'released' };
  }
  if (stopped.ownerMessageId === null) {
    throw new HttpError(409, 'This turn has no message of yours to rerun', 'conflict');
  }
  rewindChiefThread(deps, teamId, threadId, { messageId: stopped.ownerMessageId }, picked);
  return { mode: 'rerun' };
}
