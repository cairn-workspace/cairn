import type { ChiefChannelUsage, ChiefUsageModelEntry, ContextCache } from '@cairn/shared';
import {
  type ContextResume,
  cacheTtlMsFor,
  contextResumeOf,
  isBackendRuntimeId,
  parseModelKey,
  resolveCacheRetentionTier,
  resumeExpiresAtOf,
  tokenUsageSchema,
} from '@cairn/shared';
import { and, asc, desc, eq, gt, inArray, type SQL, sql } from 'drizzle-orm';
import type { Db } from '../../db/client.js';
import { chiefThread, chiefTurnUsage, tokenUsage } from '../../db/schema.js';
import { nowMs } from '../../lib/ids.js';
import { compactionWindow } from '../conversations/compaction-window.js';
import { loadTeamModelCatalog, resolveTeamModelEntry } from '../providers/model-catalog.js';
import { coordinatorProfile, type TeamRoutingSnapshot } from '../providers/routing-rules.js';
import { includingArchived } from '../tasks/active-records.js';
import { stepRuntimeFor } from '../tasks/dispatch-eligibility.js';
import { contextWindowOf } from './coordinator-mode.js';

export {
  contextWindowOf,
  coordinatorCacheAuditSnapshot,
  DEFAULT_CONTEXT_WINDOW,
  prewarmCoordinator,
  setCoordinatorCacheAudit,
  setCoordinatorModelChange,
  setCoordinatorPrewarm,
  setCoordinatorWake,
  wakeCoordinator,
} from './coordinator-mode.js';

export function activeRouterModel(
  db: Db,
  teamId: string,
  snapshot?: TeamRoutingSnapshot,
): string | null {
  const profile = coordinatorProfile(db, teamId, null, null, snapshot);
  const providerId = profile?.provider?.trim() ?? '';
  const modelId = profile?.modelId?.trim() ?? '';
  if (providerId === '' || modelId === '') return null;
  return `${providerId}/${modelId}`;
}

export type ContextBearingTurnUsage = {
  stepId: string;
  threadId: string;
  model: string;
  createdAt: number;
  cacheRead: number;
  cacheWrite: number;
  cacheWrite1h: number;
  input: number;
  contextTokens: number;
  contextWindow: number | null;
  compactAt: number | null;
};

export type TurnUsageForColdResume = {
  stepId: string;
  threadId: string;
  model: string;
  createdAt: number;
  cacheRead: number;
  input: number;
  contextTokens: number | null;
};

function latestTurnUsageStepId(db: Db, scope: SQL): string | null {
  return (
    db
      .select({ stepId: chiefTurnUsage.stepId })
      .from(chiefTurnUsage)
      .where(scope)
      .orderBy(desc(chiefTurnUsage.createdAt))
      .get()?.stepId ?? null
  );
}

function lastContextBearingTurnUsageWhere(db: Db, scope: SQL): ContextBearingTurnUsage | null {
  const stepId = latestTurnUsageStepId(db, scope);
  if (stepId == null) return null;
  const last = db
    .select({
      contextTokens: chiefTurnUsage.contextTokens,
      contextWindow: chiefTurnUsage.contextWindow,
      compactAt: chiefTurnUsage.compactAt,
      model: chiefTurnUsage.model,
      createdAt: chiefTurnUsage.createdAt,
      cacheRead: chiefTurnUsage.cacheRead,
      cacheWrite: chiefTurnUsage.cacheWrite,
      cacheWrite1h: chiefTurnUsage.cacheWrite1h,
      input: chiefTurnUsage.input,
      threadId: chiefTurnUsage.threadId,
      stepId: chiefTurnUsage.stepId,
    })
    .from(chiefTurnUsage)
    .where(and(eq(chiefTurnUsage.stepId, stepId), gt(chiefTurnUsage.contextTokens, 0)))
    .orderBy(desc(chiefTurnUsage.createdAt))
    .get();
  if (last?.contextTokens == null) return null;
  return {
    stepId: last.stepId,
    threadId: last.threadId,
    model: last.model,
    createdAt: last.createdAt,
    cacheRead: last.cacheRead,
    cacheWrite: last.cacheWrite,
    cacheWrite1h: last.cacheWrite1h,
    input: last.input,
    contextTokens: last.contextTokens,
    contextWindow: last.contextWindow,
    compactAt: last.compactAt,
  };
}

function estimatedTurnUsage(db: Db, threadId: string): ContextBearingTurnUsage | null {
  const threadRow = db.select().from(chiefThread).where(eq(chiefThread.id, threadId)).get();
  if (threadRow === undefined) return null;
  const last = db
    .select()
    .from(chiefTurnUsage)
    .where(eq(chiefTurnUsage.threadId, threadId))
    .orderBy(desc(chiefTurnUsage.createdAt))
    .get();
  const model =
    last !== undefined && last.model !== '' ? last.model : activeRouterModel(db, threadRow.teamId);
  if (model === null || model === '') return null;
  const chars =
    db.get<{ chars: number | null }>(sql`
      select sum(length(content)) as chars from chief_message
      where threadId = ${threadId} and role in ('user', 'assistant')
        and id not like 'chief-digest-%' and id not like 'chief-report-%'`)?.chars ?? 0;
  if (chars <= 0) return null;
  const contextTokens = Math.ceil(chars / 3) + 4_000;
  const contextWindow = contextWindowOf(db, threadRow.teamId, model);
  return {
    stepId: last?.stepId ?? threadId,
    threadId,
    model,
    createdAt: last?.createdAt ?? threadRow.updatedAt,
    cacheRead: 0,
    cacheWrite: 0,
    cacheWrite1h: 0,
    input: contextTokens,
    contextTokens,
    contextWindow,
    compactAt: compactionWindow(contextWindow).backgroundAt,
  };
}

export function lastContextBearingTurnUsage(
  db: Db,
  threadId: string,
): ContextBearingTurnUsage | null {
  return (
    lastContextBearingTurnUsageWhere(db, eq(chiefTurnUsage.threadId, threadId)) ??
    estimatedTurnUsage(db, threadId)
  );
}

export function lastTurnUsageForColdResume(
  db: Db,
  threadId: string,
): TurnUsageForColdResume | null {
  const scope = eq(chiefTurnUsage.threadId, threadId);
  const bearing = lastContextBearingTurnUsageWhere(db, scope);
  if (bearing !== null) return bearing;
  const stepId = latestTurnUsageStepId(db, scope);
  if (stepId == null) return null;
  const raw = db
    .select({
      contextTokens: chiefTurnUsage.contextTokens,
      model: chiefTurnUsage.model,
      createdAt: chiefTurnUsage.createdAt,
      cacheRead: chiefTurnUsage.cacheRead,
      input: chiefTurnUsage.input,
      threadId: chiefTurnUsage.threadId,
      stepId: chiefTurnUsage.stepId,
    })
    .from(chiefTurnUsage)
    .where(eq(chiefTurnUsage.stepId, stepId))
    .orderBy(desc(chiefTurnUsage.createdAt))
    .get();
  if (raw === undefined) return null;
  return {
    stepId: raw.stepId,
    threadId: raw.threadId,
    model: raw.model,
    createdAt: raw.createdAt,
    cacheRead: raw.cacheRead,
    input: raw.input,
    contextTokens: raw.contextTokens ?? null,
  };
}

export function lastTurnContext(
  db: Db,
  chiefRow: { id: string; teamId: string },
  threadId?: string,
  snapshot?: TeamRoutingSnapshot,
): {
  tokens: number;
  contextWindow: number;
  compactAt?: number;
  resume: ContextResume;
  resumeExpiresAt?: number;
  resumeExpiresInMs?: number;
  cache: ContextCache;
} | null {
  if (threadId !== undefined) {
    const owned = db
      .select({ id: chiefThread.id })
      .from(chiefThread)
      .where(and(eq(chiefThread.chiefId, chiefRow.id), eq(chiefThread.id, threadId)))
      .get();
    if (owned === undefined) return null;
  }
  const scope =
    threadId !== undefined
      ? eq(chiefTurnUsage.threadId, threadId)
      : inArray(
          chiefTurnUsage.threadId,
          db
            .select({ id: chiefThread.id })
            .from(chiefThread)
            .where(and(eq(chiefThread.chiefId, chiefRow.id), includingArchived())),
        );
  const last = lastContextBearingTurnUsageWhere(db, scope);
  if (last == null) return null;
  const retentionMs = cacheTtlMsFor(resolveCacheRetentionTier(), last.model, {
    total: last.cacheWrite,
    oneHour: last.cacheWrite1h,
  });
  const now = nowMs();
  const resume = contextResumeOf({
    lastUsage: {
      createdAt: last.createdAt,
      cacheRead: last.cacheRead,
      input: last.input,
      contextTokens: last.contextTokens,
      model: last.model,
    },
    activeModel: activeRouterModel(db, chiefRow.teamId, snapshot),
  });
  const resumeExpiresAt = resumeExpiresAtOf({
    resume,
    retentionMs,
    lastUsageCreatedAt: last.createdAt,
  });
  const contextWindow =
    last.contextWindow ?? contextWindowOf(db, chiefRow.teamId, last.model, snapshot?.providers);
  const compactAt =
    last.compactAt ??
    (isBackendRuntimeId(last.model.slice(0, last.model.indexOf('/')))
      ? undefined
      : compactionWindow(contextWindow, last.model).backgroundAt);
  return {
    tokens: last.contextTokens,
    contextWindow,
    ...(compactAt !== undefined ? { compactAt } : {}),
    resume,
    ...(resumeExpiresAt !== null
      ? {
          resumeExpiresAt,
          resumeExpiresInMs: Math.max(0, resumeExpiresAt - now),
        }
      : {}),
    cache: { read: last.cacheRead, write: last.cacheWrite, input: last.input },
  };
}

const HARNESS_LABELS: Record<string, string> = {
  'claude-code': 'Claude Code',
  pi: 'Cairn',
  devin: 'Devin',
  antigravity: 'Antigravity',
};

function engineRuntimeForProvider(providerId: string | null | undefined): string | null {
  if (providerId == null || providerId === '') return null;
  return stepRuntimeFor(providerId);
}

function engineLabelForRuntime(runtime: string | null | undefined): string | null {
  if (runtime == null || runtime === '') return null;
  return HARNESS_LABELS[runtime] ?? null;
}

function modelDedupKey(entry: ChiefUsageModelEntry): string {
  return `${entry.provider ?? ''}:${entry.modelId}`;
}

export function channelUsageSummary(
  db: Db,
  chiefRow: { id: string; teamId: string },
  threadId?: string,
  snapshot?: TeamRoutingSnapshot,
): ChiefChannelUsage | null {
  let threadIds: string[];
  if (threadId !== undefined) {
    const owned = db
      .select({ id: chiefThread.id })
      .from(chiefThread)
      .where(
        and(
          eq(chiefThread.chiefId, chiefRow.id),
          eq(chiefThread.teamId, chiefRow.teamId),
          eq(chiefThread.id, threadId),
        ),
      )
      .get();
    if (owned === undefined) return null;
    threadIds = [owned.id];
  } else {
    threadIds = db
      .select({ id: chiefThread.id })
      .from(chiefThread)
      .where(
        and(
          eq(chiefThread.chiefId, chiefRow.id),
          eq(chiefThread.teamId, chiefRow.teamId),
          includingArchived(),
        ),
      )
      .all()
      .map((row) => row.id);
  }
  if (threadIds.length === 0) return null;
  const rows = db
    .select({
      buildId: tokenUsage.buildId,
      model: tokenUsage.model,
      input: sql<number>`sum(${tokenUsage.input})`,
      output: sql<number>`sum(${tokenUsage.output})`,
      cacheRead: sql<number>`sum(${tokenUsage.cacheRead})`,
      cacheWrite: sql<number>`sum(${tokenUsage.cacheWrite})`,
      costInput: sql<number | null>`sum(${tokenUsage.costInput})`,
      costOutput: sql<number | null>`sum(${tokenUsage.costOutput})`,
      costCacheRead: sql<number | null>`sum(${tokenUsage.costCacheRead})`,
      costCacheWrite: sql<number | null>`sum(${tokenUsage.costCacheWrite})`,
      costTotal: sql<number | null>`sum(${tokenUsage.costTotal})`,
    })
    .from(tokenUsage)
    .where(inArray(tokenUsage.buildId, threadIds))
    .groupBy(tokenUsage.buildId, tokenUsage.model)
    .orderBy(asc(tokenUsage.buildId), asc(tokenUsage.model))
    .all()
    .map((row) => tokenUsageSchema.parse(row));
  const turns =
    db
      .select({ turns: sql<number>`count(distinct ${chiefTurnUsage.stepId})` })
      .from(chiefTurnUsage)
      .where(inArray(chiefTurnUsage.threadId, threadIds))
      .get()?.turns ?? 0;
  if (rows.length === 0 && turns === 0) return null;
  const turnModelStats =
    turns === 0
      ? []
      : db
          .select({
            model: chiefTurnUsage.model,
            firstAt: sql<number>`min(${chiefTurnUsage.createdAt})`,
            lastAt: sql<number>`max(${chiefTurnUsage.createdAt})`,
          })
          .from(chiefTurnUsage)
          .where(inArray(chiefTurnUsage.threadId, threadIds))
          .groupBy(chiefTurnUsage.model)
          .all();
  const turnModelsByFirst = [...turnModelStats].sort(
    (a, b) => a.firstAt - b.firstAt || a.model.localeCompare(b.model),
  );
  const turnModelsByLastDesc = [...turnModelStats].sort(
    (a, b) => b.lastAt - a.lastAt || b.model.localeCompare(a.model),
  );
  const catalog = loadTeamModelCatalog(db, chiefRow.teamId, {
    ...(snapshot?.machines !== undefined ? { machines: snapshot.machines } : {}),
    ...(snapshot?.providers !== undefined ? { providers: snapshot.providers } : {}),
  });
  const turnEngines = turnModelsByFirst
    .map((stat) =>
      engineLabelForRuntime(engineRuntimeForProvider(parseModelKey(stat.model).provider)),
    )
    .filter((label): label is string => label !== null);
  const rowEngines =
    turnEngines.length > 0
      ? turnEngines
      : rows
          .map((row) =>
            engineLabelForRuntime(engineRuntimeForProvider(parseModelKey(row.model).provider)),
          )
          .filter((label): label is string => label !== null);
  const latestTurnModel = turnModelsByLastDesc[0]?.model ?? null;
  const latestEngineRuntime =
    (latestTurnModel !== null
      ? engineRuntimeForProvider(parseModelKey(latestTurnModel).provider)
      : null) ??
    (rows.at(-1) !== undefined
      ? engineRuntimeForProvider(parseModelKey(rows.at(-1)?.model ?? '').provider)
      : null);
  const latestEngine = engineLabelForRuntime(latestEngineRuntime);
  const latestModelEntry = (() => {
    const raw = latestTurnModel ?? rows.at(-1)?.model ?? null;
    return raw === null ? null : resolveTeamModelEntry(catalog, raw, null);
  })();
  const models: ChiefUsageModelEntry[] = [];
  const seenModelKeys = new Set<string>();
  const pushModel = (entry: ChiefUsageModelEntry | null) => {
    if (entry === null) return;
    const key = modelDedupKey(entry);
    if (seenModelKeys.has(key)) return;
    seenModelKeys.add(key);
    models.push(entry);
  };
  pushModel(latestModelEntry);
  for (const stat of turnModelsByLastDesc) {
    pushModel(resolveTeamModelEntry(catalog, stat.model, null));
  }
  for (const row of rows) {
    pushModel(resolveTeamModelEntry(catalog, row.model, null));
  }
  return {
    rows,
    durationSeconds: null,
    engines: [...new Set(rowEngines)],
    machines: [],
    turns,
    latest: {
      engine: latestEngine,
      engineRuntime: latestEngineRuntime,
      model: latestModelEntry,
      machine: null,
    },
    models,
    machineDetails: [],
  };
}
