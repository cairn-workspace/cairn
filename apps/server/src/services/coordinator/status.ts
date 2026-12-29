import {
  type ChiefGetResponse,
  type ChiefOrchestration,
  type ChiefOutage,
  type ChiefThread,
  type ChiefWatch,
  classifyRetryFailureWithCode,
  orchestratedTodoIdOf,
  stepFailureCodeSchema,
} from '@cairn/shared';
import { and, asc, desc, eq, inArray, isNull, like, notLike, sql } from 'drizzle-orm';
import type { Db } from '../../db/client.js';
import {
  chief,
  chiefThread,
  coordinatorInput,
  machine,
  project,
  provider,
  todo,
} from '../../db/schema.js';
import { loadTeamModelCatalog, resolveTeamModelEntry } from '../providers/model-catalog.js';
import { modelKey } from '../providers/model-fallback.js';
import {
  coordinatorProfile,
  type RouteProfile,
  type TeamRoutingSnapshot,
} from '../providers/routing-rules.js';
import {
  antigravityUsable,
  antigravityUsesHostLogin,
  harnessRuntimeForTeamProvider,
  runtimeGatePasses,
} from '../tasks/dispatch-eligibility.js';
import { selectCoordinatorAccount } from './coordinator-account.js';
import { channelUsageSummary, lastTurnContext } from './coordinator-context.js';
import { existingCoordinatorThread, notChiefSideThread } from './coordinator-rows.js';
import { type ChiefDeps, ensureChief, type ThreadRow } from './coordinator-store.js';
import { chiefPendingMessages, hasRunningChiefTurn } from './coordinator-turns.js';
import {
  coordinatorRecordOf,
  getChiefThread,
  latestThreadTurnError,
  toChiefRecord,
  turnErrorOf,
} from './helpers.js';
import { getThreadHoldingUpdates } from './holding-updates.js';
import { coordinatorRuntimeBlock } from './host-runtime-block.js';
import { isTodoActiveForWatch } from './watch-store.js';

function refreshWatches(deps: ChiefDeps, watches: ChiefWatch[]): ChiefWatch[] {
  if (watches.length === 0) return [];
  const todoIds = [...new Set(watches.map((w) => w.todoId))];
  const rows = deps.db
    .select({
      id: todo.id,
      phase: todo.phase,
      archivedAt: todo.archivedAt,
      projectArchivedAt: project.archivedAt,
    })
    .from(todo)
    .leftJoin(project, eq(project.id, todo.projectId))
    .where(inArray(todo.id, todoIds))
    .all();
  const byId = new Map(rows.map((row) => [row.id, row]));
  return watches.flatMap((w) => {
    const todoRow = byId.get(w.todoId);
    return todoRow !== undefined && isTodoActiveForWatch(todoRow)
      ? [{ ...w, phase: todoRow.phase }]
      : [];
  });
}

function machineByIdWithSnapshot(
  db: Db,
  machineId: string,
  snapshot?: TeamRoutingSnapshot,
): typeof machine.$inferSelect | undefined {
  const found = snapshot?.machines?.find((row) => row.id === machineId);
  if (found !== undefined) return found;
  return db.select().from(machine).where(eq(machine.id, machineId)).get();
}

function chiefOrchestration(
  deps: ChiefDeps,
  teamId: string,
  precomputedProfile?: RouteProfile | null,
  snapshot?: TeamRoutingSnapshot,
): ChiefGetResponse['orchestration'] {
  // Pending/consumed coordinator inputs replace the retired chief step queue as the source of
  // queued and running Coordinator turns.
  const rows = deps.db
    .select({ state: coordinatorInput.state, activeRun: chiefThread.activeRun })
    .from(coordinatorInput)
    .innerJoin(chiefThread, eq(chiefThread.id, coordinatorInput.threadId))
    .where(
      and(
        eq(chiefThread.teamId, teamId),
        notLike(chiefThread.id, 'chief-memory-%'),
        inArray(coordinatorInput.state, ['pending', 'consumed']),
      ),
    )
    .all();
  const agentRow =
    precomputedProfile !== undefined
      ? precomputedProfile
      : coordinatorProfile(deps.db, teamId, null, null, snapshot);
  const home = agentRow?.machineId ?? null;
  const counts = new Map<string, { running: number; waiting: number }>();
  const bump = (machineId: string): { running: number; waiting: number } => {
    let entry = counts.get(machineId);
    if (entry === undefined) {
      entry = { running: 0, waiting: 0 };
      counts.set(machineId, entry);
    }
    return entry;
  };
  let homeMachineLoaded = false;
  let homeMachineRow: typeof machine.$inferSelect | undefined;
  let hostLoginLoaded = false;
  let hostLogin = false;
  for (const row of rows) {
    if (home === null) continue;
    if (row.state === 'consumed' || row.activeRun !== null) {
      bump(home).running += 1;
      continue;
    }
    if (!homeMachineLoaded) {
      homeMachineRow = machineByIdWithSnapshot(deps.db, home, snapshot);
      homeMachineLoaded = true;
    }
    if (homeMachineRow?.online) {
      if (!hostLoginLoaded) {
        hostLogin = antigravityUsesHostLogin(deps.db, teamId, snapshot?.machines);
        hostLoginLoaded = true;
      }
      if (runtimeGatePasses(homeMachineRow, agentRow?.provider, hostLogin)) continue;
    }
    bump(home).waiting += 1;
  }
  return {
    homeMachineId: home,
    activity: [...counts.entries()].map(([machineId, { running, waiting }]) => ({
      machineId,
      running,
      waiting,
    })),
  };
}

function outageModel(
  profile: { provider: string | null; modelId: string | null } | null,
): string | null {
  if (profile?.modelId != null) return profile.modelId;
  return profile?.provider ?? null;
}

function blockedModelName(
  db: Db,
  teamId: string,
  profile: { provider: string | null; modelId: string | null } | null,
): string | null {
  if (profile?.provider == null || profile.modelId == null) return null;
  const { modelName, modelId } = resolveTeamModelEntry(
    loadTeamModelCatalog(db, teamId),
    modelKey({ provider: profile.provider, modelId: profile.modelId }),
  );
  return modelName === modelId ? null : modelName;
}

function errorMatchesProfile(
  db: Db,
  teamId: string,
  profile: { provider: string | null; modelId: string | null } | null,
  error: { providerId?: string; provider?: string; model?: string },
): boolean {
  if (profile?.provider == null) return true;
  if (error.providerId !== undefined) {
    const row = db
      .select({ providerId: provider.providerId })
      .from(provider)
      .where(and(eq(provider.id, error.providerId), eq(provider.teamId, teamId)))
      .get();
    if (row !== undefined) return row.providerId === profile.provider;
  }
  if (error.provider !== undefined && error.provider.trim() !== '') {
    const row = db
      .select({ providerId: provider.providerId, label: provider.label })
      .from(provider)
      .where(and(eq(provider.providerId, profile.provider), eq(provider.teamId, teamId)))
      .get();
    const norm = error.provider.trim().toLowerCase();
    if (
      norm !== profile.provider.toLowerCase() &&
      (row === undefined || row.label.trim().toLowerCase() !== norm)
    ) {
      return false;
    }
  }
  return true;
}

export function chiefOutageBeforeTurn(
  db: Db,
  chiefId: string,
  threadId: string | null,
): ChiefOutage | null {
  return chiefOutage(db, chiefId, threadId, undefined, false);
}

function chiefOutage(
  db: Db,
  chiefId: string,
  threadId: string | null = null,
  precomputed?: {
    readonly chiefRow?: typeof chief.$inferSelect;
    readonly threadRow?: ThreadRow | null;
    readonly profile?: RouteProfile | null;
    readonly snapshot?: TeamRoutingSnapshot;
  },
  includeTurnError = true,
): ChiefOutage | null {
  const chiefRow =
    precomputed?.chiefRow ?? db.select().from(chief).where(eq(chief.id, chiefId)).get();
  if (chiefRow === undefined) return null;
  const threadRow =
    precomputed?.threadRow != null
      ? precomputed.threadRow
      : threadId === null
        ? existingCoordinatorThread({ db }, chiefRow)
        : precomputed !== undefined && 'threadRow' in precomputed
          ? undefined
          : db.select().from(chiefThread).where(eq(chiefThread.id, threadId)).get();
  const snapshot = precomputed?.snapshot;
  const profile =
    precomputed !== undefined &&
    'profile' in precomputed &&
    (precomputed.threadRow ?? undefined)?.id === threadRow?.id
      ? (precomputed.profile ?? null)
      : coordinatorProfile(
          db,
          chiefRow.teamId,
          threadRow?.projectId ?? null,
          threadRow?.id ?? null,
          snapshot,
        );
  const model = outageModel(profile);
  if (
    profile?.provider === 'antigravity' &&
    !antigravityUsable(db, chiefRow.teamId, snapshot?.machines)
  ) {
    return { reason: 'subscription', model, retryAt: null };
  }
  const block = coordinatorRuntimeBlock(db, chiefRow.teamId, profile?.provider);
  if (block !== null) {
    return {
      reason: 'runtime-block',
      model: blockedModelName(db, chiefRow.teamId, profile),
      retryAt: null,
      block,
    };
  }
  if (profile?.provider != null) {
    const runtime = harnessRuntimeForTeamProvider(db, chiefRow.teamId, profile.provider);
    const pool = selectCoordinatorAccount(
      { db, homeDir: undefined },
      { teamId: chiefRow.teamId, runtime, model: profile.modelId ?? undefined },
    );
    if (pool.kind === 'exhausted') {
      return { reason: pool.pausedAlternatives ? 'paused' : 'quota', model, retryAt: pool.retryAt };
    }
  }
  const home = profile?.machineId ?? null;
  if (home !== null) {
    const machineRow = machineByIdWithSnapshot(db, home, snapshot);
    if (
      machineRow === undefined ||
      machineRow.retiredAt !== null ||
      !machineRow.online ||
      !runtimeGatePasses(
        machineRow,
        profile?.provider,
        antigravityUsesHostLogin(db, chiefRow.teamId, snapshot?.machines),
      )
    ) {
      return { reason: 'runner-offline', model, retryAt: null };
    }
  }
  if (includeTurnError && threadRow !== undefined && threadRow.activeRun === null) {
    const latestError = latestThreadTurnError(db, threadRow.id);
    if (
      latestError !== null &&
      errorMatchesProfile(db, chiefRow.teamId, profile, latestError.error)
    ) {
      const parsedFailureCode = stepFailureCodeSchema.safeParse(latestError.error.failureCode);
      const classified = classifyRetryFailureWithCode(
        latestError.error.message,
        parsedFailureCode.success ? parsedFailureCode.data : null,
      );
      if (classified.reasonCode === 'quota' || classified.reasonCode === 'spend_limit') {
        return { reason: 'quota', model, retryAt: classified.resetAt };
      }
      if (
        classified.reasonCode === 'rate_limit' ||
        classified.reasonCode === 'rate_limit_exhausted'
      ) {
        return { reason: 'capacity', model, retryAt: classified.resetAt };
      }
      if (/rate.?limit|quota|usage limit|credit balance/i.test(latestError.error.message)) {
        return { reason: 'quota', model, retryAt: classified.resetAt };
      }
    }
  }
  return null;
}

export function getChiefEnvelope(
  deps: ChiefDeps,
  teamId: string,
  threadId?: string,
  snapshot?: TeamRoutingSnapshot,
): Omit<ChiefGetResponse, 'conversationModel'> {
  const row = ensureChief(deps, teamId);
  const threadRow = threadId === undefined ? null : getChiefThread(deps, threadId);
  const agentRow = coordinatorProfile(
    deps.db,
    teamId,
    threadRow?.projectId ?? null,
    threadRow?.id ?? null,
    snapshot,
  );
  return {
    chief: toChiefRecord(row, agentRow),
    agentActor: agentRow ? coordinatorRecordOf(agentRow) : null,
    context: lastTurnContext(deps.db, row, threadId, snapshot),
    usage: channelUsageSummary(deps.db, row, threadId, snapshot),
    watches: refreshWatches(deps, row.watches),
    wakes: row.wakes,
    orchestration: chiefOrchestration(
      deps,
      teamId,
      threadId === undefined ? agentRow : undefined,
      snapshot,
    ),
    outage: chiefOutage(deps.db, row.id, threadRow?.id ?? null, {
      chiefRow: row,
      threadRow,
      profile: agentRow,
      snapshot,
    }),
  };
}

export function toChiefThreadRecord(row: ThreadRow): ChiefThread {
  return {
    id: row.id,
    chiefId: row.chiefId,
    userId: row.userId,
    teamId: row.teamId,
    projectId: row.projectId,
    title: row.title,
    createdAt: row.createdAt,
    updatedAt: row.updatedAt,
    lastTurnAt: row.lastTurnAt,
    session: { runtime: 'pi', id: row.sessionId, openedAt: row.sessionOpenedAt },
    pendingSessionResumeAt: row.pendingSessionResumeAt,
    toolDefHashes: row.toolDefHashes,
    toolResultHashes: row.toolResultHashes,
    activeRun: row.activeRun,
  };
}

export function toLiveChiefThreadRecord(db: Db, _teamId: string, row: ThreadRow): ChiefThread {
  return {
    ...toChiefThreadRecord(row),
    turnRunning: hasRunningChiefTurn(db, row.id),
    pending: chiefPendingMessages(db, row.id),
    holdingUpdates: getThreadHoldingUpdates(db, row.id),
  };
}

type OrchestrationStepRow = { id: string; status: string; prompt: string | null };

const ORCHESTRATION_SCAN_BATCH = 8;
export const ORCHESTRATE_REQUEST_MARK = '\n\n编排请求：[';

function latestOrchestrationStep(db: Db, threadId: string): OrchestrationStepRow | undefined {
  const candidates = db
    .select({
      id: coordinatorInput.stepId,
      state: coordinatorInput.state,
      prompt: coordinatorInput.content,
    })
    .from(coordinatorInput)
    .where(
      and(
        eq(coordinatorInput.threadId, threadId),
        like(coordinatorInput.content, `%${ORCHESTRATE_REQUEST_MARK}%`),
      ),
    )
    .orderBy(desc(coordinatorInput.createdAt), sql`rowid desc`);
  for (let offset = 0; ; offset += ORCHESTRATION_SCAN_BATCH) {
    const batch = candidates.limit(ORCHESTRATION_SCAN_BATCH).offset(offset).all();
    const found = batch.find((row) => orchestratedTodoIdOf(row.prompt) !== null);
    if (found !== undefined) return { ...found, status: found.state };
    if (batch.length < ORCHESTRATION_SCAN_BATCH) return undefined;
  }
}

const ORCHESTRATION_STATE_OF_STATUS: Partial<Record<string, ChiefOrchestration['state']>> = {
  pending: 'queued',
  consumed: 'running',
  released: 'failed',
};

function orchestrationOf(
  db: Db,
  latest: OrchestrationStepRow | undefined,
): ChiefOrchestration | null {
  if (latest === undefined) return null;
  const todoId = orchestratedTodoIdOf(latest.prompt);
  const state = ORCHESTRATION_STATE_OF_STATUS[latest.status];
  if (todoId === null || state === undefined) return null;
  return { todoId, state, error: state === 'failed' ? turnErrorOf(db, latest.id) : null };
}

export function chiefThreadView(deps: ChiefDeps, teamId: string, r: ThreadRow): ChiefThread {
  const record = toLiveChiefThreadRecord(deps.db, teamId, r);
  const latest = deps.db
    .select({ id: coordinatorInput.stepId })
    .from(coordinatorInput)
    .where(eq(coordinatorInput.threadId, r.id))
    .orderBy(desc(coordinatorInput.createdAt), sql`rowid desc`)
    .limit(1)
    .get();
  return {
    ...record,
    archived: r.archivedAt !== null,
    lastTurnError: latest === undefined ? null : turnErrorOf(deps.db, latest.id),
    orchestration: orchestrationOf(deps.db, latestOrchestrationStep(deps.db, r.id)),
  };
}

export function listChiefThreads(deps: ChiefDeps, teamId: string): ChiefThread[] {
  const chiefRow = ensureChief(deps, teamId);
  return deps.db
    .select()
    .from(chiefThread)
    .where(
      and(
        eq(chiefThread.chiefId, chiefRow.id),
        notChiefSideThread(chiefRow.id),
        isNull(chiefThread.archivedAt),
      ),
    )
    .orderBy(sql`${chiefThread.projectId} is not null`, asc(chiefThread.createdAt))
    .all()
    .map((row) => chiefThreadView(deps, teamId, row));
}
