import { existsSync, readFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import type {
  GithubRepoRef,
  GitIdentity,
  OarStructuredError,
  Phase,
  QuotaWait,
  RetryReasonCode,
  SecretBox,
  TaskMergeConflict,
  TaskShip,
  TodoDeliverables,
  TodoExecution,
  TodoRecord,
  TodoSection,
  TodoWaitingOn,
  UserRecord,
} from '@cairn/shared';
import {
  BRAND,
  DELIVERABLES_MESSAGE_PREFIX,
  deliverablesMessageSchema,
  ENV_VARS,
  IN_PROGRESS_PHASES,
  missingSetupCommand,
  type StreamFileRecord,
  systemRowOf,
  WORKSPACE_HOOK_ROW_KIND,
} from '@cairn/shared';
import { and, asc, desc, eq, inArray, isNull, like, sql } from 'drizzle-orm';
import type { Db } from '../../db/client.js';
import type { CommitEffects } from '../../db/commit-effects.js';
import {
  build,
  machine,
  message,
  session,
  todo,
  todoGithubLabel,
  todoRun,
  tokenUsage,
} from '../../db/schema.js';
import type { FetchLike } from '../../lib/github.js';
import type { GithubWriteToken } from '../../lib/github-token.js';
import { nowMs } from '../../lib/ids.js';
import type { OAuthClientConfig } from '../../lib/oauth-client.js';
import { machineRowDisplayName } from '../machines/machine-display.js';
import type { MachineWakeHub } from '../machines/machine-wake-hub.js';
import type { VapidKeys } from '../notifications/push.js';
import {
  type OarStreamTailSummary,
  type OarWaitSignal,
  oarFailureReasonOf,
  readCachedOarStreamTailSummary,
} from '../oar/oar-stream-tail-cache.js';
import { readWaitingQuotaWaits, TERMINAL_QUOTA_PHASES } from '../providers/quota-classifier.js';
import type { ConversationStreamHub, TeamStreamHub } from '../system/events.js';
import {
  activeOrchestrationTodoIds,
  type Ownership,
  ownershipsOf,
  sectionOf,
} from '../system/owner-state.js';
import {
  aheadInMergeQueue,
  isMerging,
  type MergeQueueEntry,
  mergeQueueEntries,
  waitsInMergeQueue,
} from './merge-queue.js';
import {
  failureCodeOfBuild,
  failureCodeOfOarError,
  type RetryBuildSlice,
  todoRetryStateOf,
} from './retry-policy.js';

export { type OarWaitSignal, oarFailureReasonOf };

export type TodoRow = typeof todo.$inferSelect;

export interface TodoRecordOptions {
  readonly machinesById?: ReadonlyMap<string, typeof machine.$inferSelect>;
  readonly ownershipByTodoId?: ReadonlyMap<string, Ownership | null>;
  readonly orchestratingIds?: ReadonlySet<string>;
}

const QUESTION_ABANDONING_PHASES: readonly Phase[] = ['todo', 'done', 'stopped', 'closed'];

export function abandonsQuestions(to: Phase): boolean {
  return QUESTION_ABANDONING_PHASES.includes(to);
}

export interface TodoDeps extends CommitEffects {
  githubAppTokenSocket?: string | null | undefined;
  githubAppIdentity?: GitIdentity | null | undefined;
  githubWriteTokenForRepo?: (
    teamId: string,
    repo: GithubRepoRef,
  ) => Promise<GithubWriteToken | null>;
  db: Db;
  hub: TeamStreamHub;
  machineHub?: MachineWakeHub;
  user: UserRecord;
  vapidKeys?: VapidKeys | null;
  convHub?: ConversationStreamHub;
  box?: SecretBox;
  githubFetch?: FetchLike;
  oauthClient?: OAuthClientConfig | null;
  /** Cairn home directory; used to read OAR JSONL stream tails when no explicit streamsDir is supplied. */
  homeDir?: string | null;
  /** Test/direct injection point for the OAR stream directory. */
  streamsDir?: string | null;
}

export type OarStatusDeps = Pick<TodoDeps, 'db' | 'homeDir' | 'streamsDir'>;

type SessionRow = typeof session.$inferSelect;

const EMPTY_TAIL_SUMMARY: OarStreamTailSummary = {
  records: [],
  lastStreamAt: null,
  wait: null,
  failureError: null,
};

export function oarStreamsDirOf(deps: Pick<TodoDeps, 'homeDir' | 'streamsDir'>): string {
  if (typeof deps.streamsDir === 'string' && deps.streamsDir !== '') return deps.streamsDir;
  if (typeof deps.homeDir === 'string' && deps.homeDir !== '') return join(deps.homeDir, 'streams');
  const home = process.env[ENV_VARS.home] ?? join(homedir(), BRAND.homeDirName);
  return join(home, 'streams');
}

export function readOarStreamTailSummary(
  deps: Pick<TodoDeps, 'homeDir' | 'streamsDir'>,
  sessionId: string,
): OarStreamTailSummary {
  if (!/^[A-Za-z0-9_-]+$/.test(sessionId)) return EMPTY_TAIL_SUMMARY;
  return readCachedOarStreamTailSummary(
    join(oarStreamsDirOf(deps), `${sessionId}.jsonl`),
    sessionId,
  );
}

/**
 * Synchronously read the newest complete JSONL records in a bounded tail window.
 * Status readers are sync serializers; keeping this local to the read path avoids
 * turning todo/bootstrap APIs async while still using the same on-disk stream truth
 * written by OarStreamStore. Corrupt or partial tail lines are ignored rather than
 * breaking board/bootstrap reads.
 */
export function readOarSessionMetaModel(
  deps: Pick<TodoDeps, 'homeDir' | 'streamsDir'>,
  sessionId: string,
): string | null {
  if (!/^[A-Za-z0-9][A-Za-z0-9-_]*$/.test(sessionId)) return null;
  const path = join(oarStreamsDirOf(deps), `${sessionId}.meta.json`);
  if (!existsSync(path)) return null;
  try {
    const parsed = JSON.parse(readFileSync(path, 'utf8')) as unknown;
    if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) return null;
    const model = (parsed as Record<string, unknown>).model;
    return typeof model === 'string' && model.trim() !== '' ? model.trim() : null;
  } catch {
    return null;
  }
}

function todoExecutionOf(
  row: TodoRow,
  sessionRow: { runtime: string; machineId: string | null } | undefined,
  metaModel: string | null,
): TodoExecution | undefined {
  const overrideModel = row.routeOverride?.model ?? null;
  const runtime = sessionRow?.runtime;
  const machineId = sessionRow?.machineId ?? row.routeOverride?.machineId ?? undefined;
  let modelId: string | undefined;
  let provider: string | undefined;
  if (metaModel !== null) {
    if (runtime === 'pi') {
      const slash = metaModel.indexOf('/');
      if (slash > 0 && slash < metaModel.length - 1) {
        provider = metaModel.slice(0, slash);
        modelId = metaModel.slice(slash + 1);
      } else {
        provider = overrideModel?.provider ?? 'pi';
        modelId = metaModel;
      }
    } else {
      modelId = metaModel;
      provider = overrideModel?.provider ?? runtime;
    }
  } else if (overrideModel !== null) {
    provider = overrideModel.provider;
    modelId = overrideModel.modelId;
  }
  if (
    runtime === undefined &&
    modelId === undefined &&
    provider === undefined &&
    machineId === undefined
  ) {
    return undefined;
  }
  return {
    ...(runtime !== undefined ? { runtime } : {}),
    ...(modelId !== undefined ? { modelId } : {}),
    ...(provider !== undefined ? { provider } : {}),
    ...(machineId !== undefined ? { machineId } : {}),
  };
}

export function readOarStreamTail(
  deps: Pick<TodoDeps, 'homeDir' | 'streamsDir'>,
  sessionId: string,
): StreamFileRecord[] {
  return [...readOarStreamTailSummary(deps, sessionId).records];
}

interface TodoUsage {
  rows: number;
  input: number;
  output: number;
  cacheRead: number;
  cacheWrite: number;
  total: number;
  priced: number;
}

function groupBy<T, K>(items: readonly T[], keyOf: (item: T) => K): Map<K, T[]> {
  const groups = new Map<K, T[]>();
  for (const item of items) {
    const group = groups.get(keyOf(item));
    if (group === undefined) groups.set(keyOf(item), [item]);
    else group.push(item);
  }
  return groups;
}

const DELIVERABLE_KIND_ORDER = { slides: 0, page: 1, image: 2 } as const;

function todoDeliverablesOf(content: unknown): TodoDeliverables | null {
  let raw = content;
  if (typeof raw === 'string') {
    try {
      raw = JSON.parse(raw);
    } catch {
      return null;
    }
  }
  const parsed = deliverablesMessageSchema.safeParse(raw);
  if (!parsed.success) return null;
  const { items, skipped } = parsed.data;
  if (items.length === 0 && skipped.length === 0) return null;
  return {
    items: items
      .map(({ attachmentId, kind, name, sizeBytes }) => ({ attachmentId, kind, name, sizeBytes }))
      .sort(
        (a, b) =>
          DELIVERABLE_KIND_ORDER[a.kind] - DELIVERABLE_KIND_ORDER[b.kind] ||
          a.name.localeCompare(b.name),
      ),
    skipped,
  };
}

function todoRelations(
  deps: OarStatusDeps,
  rows: readonly TodoRow[],
  now: number,
  options?: TodoRecordOptions,
) {
  const { db } = deps;
  const ids = rows.map((row) => row.id);
  const latestBuildIds = [
    ...new Set(rows.flatMap((row) => (row.latestBuildId === null ? [] : [row.latestBuildId]))),
  ];
  const labels = groupBy(
    db
      .select({ todoId: todoGithubLabel.todoId, labelId: todoGithubLabel.labelId })
      .from(todoGithubLabel)
      .where(inArray(todoGithubLabel.todoId, ids))
      .all(),
    (r) => r.todoId,
  );
  const history = groupBy(
    db
      .select({ todoId: todoRun.todoId, buildId: todoRun.runId, createdAt: todoRun.createdAt })
      .from(todoRun)
      .where(inArray(todoRun.todoId, ids))
      .orderBy(asc(todoRun.createdAt), sql`rowid`)
      .all(),
    (r) => r.todoId,
  );
  const missingCommands = new Map<string, string>();
  const latestBuildErrors =
    latestBuildIds.length === 0
      ? []
      : db
          .select({ buildId: build.id, errorMessage: build.errorMessage })
          .from(build)
          .where(inArray(build.id, latestBuildIds))
          .all();
  for (const b of latestBuildErrors) {
    if (b.errorMessage === null) continue;
    const cmd = missingSetupCommand(b.errorMessage);
    if (cmd !== null) missingCommands.set(b.buildId, cmd);
  }
  const failedBuildIds = rows.flatMap((row) =>
    row.phase === 'failed' && row.latestBuildId !== null && !missingCommands.has(row.latestBuildId)
      ? [row.latestBuildId]
      : [],
  );
  if (failedBuildIds.length > 0) {
    const setupRows = db
      .select({ conversationId: message.conversationId, content: message.content })
      .from(message)
      .where(
        and(
          inArray(message.conversationId, failedBuildIds),
          eq(message.role, 'system'),
          like(message.id, 'hook-setup-%'),
        ),
      )
      .orderBy(desc(message.createdAt))
      .all();
    for (const setupRow of setupRows) {
      if (missingCommands.has(setupRow.conversationId)) continue;
      const parsed = systemRowOf(setupRow.content);
      if (parsed === null || parsed.kind !== WORKSPACE_HOOK_ROW_KIND || parsed.status === 'ok') {
        continue;
      }
      const cmd = missingSetupCommand(parsed.output);
      if (cmd !== null) missingCommands.set(setupRow.conversationId, cmd);
    }
  }
  const buildRows = db
    .select({ todoId: build.todoId, buildId: build.id })
    .from(build)
    .where(inArray(build.todoId, ids))
    .all();
  const todoOfOwner = new Map<string, string>([
    ...buildRows.map((b): [string, string] => [b.buildId, b.todoId]),
    ...rows.flatMap((row): [string, string][] =>
      row.latestBuildId === null ? [] : [[row.latestBuildId, row.id]],
    ),
  ]);
  const usage = new Map<string, TodoUsage>();
  if (todoOfOwner.size > 0) {
    for (const u of db
      .select({
        buildId: tokenUsage.buildId,
        costInput: tokenUsage.costInput,
        costOutput: tokenUsage.costOutput,
        costCacheRead: tokenUsage.costCacheRead,
        costCacheWrite: tokenUsage.costCacheWrite,
        costTotal: tokenUsage.costTotal,
      })
      .from(tokenUsage)
      .where(inArray(tokenUsage.buildId, [...todoOfOwner.keys()]))
      .all()) {
      const todoId = todoOfOwner.get(u.buildId);
      if (todoId === undefined) continue;
      const sums = usage.get(todoId) ?? {
        rows: 0,
        input: 0,
        output: 0,
        cacheRead: 0,
        cacheWrite: 0,
        total: 0,
        priced: 0,
      };
      sums.rows += 1;
      sums.input += u.costInput ?? 0;
      sums.output += u.costOutput ?? 0;
      sums.cacheRead += u.costCacheRead ?? 0;
      sums.cacheWrite += u.costCacheWrite ?? 0;
      sums.total += u.costTotal ?? 0;
      if (u.costTotal !== null) sums.priced += 1;
      usage.set(todoId, sums);
    }
  }
  const deliverables = new Map(
    latestBuildIds.length === 0
      ? []
      : db
          .select({ id: message.id, content: message.content })
          .from(message)
          .where(
            inArray(
              message.id,
              latestBuildIds.map((id) => `${DELIVERABLES_MESSAGE_PREFIX}${id}`),
            ),
          )
          .all()
          .flatMap((m): [string, TodoDeliverables][] => {
            const set = todoDeliverablesOf(m.content);
            return set === null ? [] : [[m.id.slice(DELIVERABLES_MESSAGE_PREFIX.length), set]];
          }),
  );
  const latestBuilds = new Map<string, RetryBuildSlice>(
    latestBuildIds.length === 0
      ? []
      : db
          .select({
            id: build.id,
            errorMessage: build.errorMessage,
            failureCode: build.failureCode,
            failureDetail: build.failureDetail,
            retryAttempt: build.retryAttempt,
            retryClass: build.retryClass,
            retryNextAt: build.retryNextAt,
            retryParkReason: build.retryParkReason,
          })
          .from(build)
          .where(inArray(build.id, latestBuildIds))
          .all()
          .map((row) => [row.id, row]),
  );
  const teamIds = new Set(rows.map((row) => row.teamId));
  const workerSessionsById = new Map<string, SessionRow>();
  const oarSessionIds = new Set<string>();
  const oarSessionsById = new Map<string, SessionRow>();
  const sessionMetaModels = new Map<string, string | null>();
  const sessionShips = new Map<string, TaskShip>();
  if (latestBuildIds.length > 0) {
    const workerRows = db
      .select()
      .from(session)
      .where(and(inArray(session.id, latestBuildIds), eq(session.kind, 'worker')))
      .all();
    for (const s of workerRows) {
      workerSessionsById.set(s.id, s);
      if (teamIds.has(s.teamId)) {
        oarSessionIds.add(s.id);
        oarSessionsById.set(s.id, s);
        sessionMetaModels.set(s.id, readOarSessionMetaModel(deps, s.id));
        if (s.ship != null) sessionShips.set(s.id, s.ship);
      }
    }
  }
  const mergeQueues = new Map<string, MergeQueueEntry[]>();
  if ([...sessionShips.values()].some((ship) => ship.state === 'queued')) {
    for (const teamId of teamIds) mergeQueues.set(teamId, mergeQueueEntries(db, teamId));
  }
  const quotaSessionIds = rows.flatMap((row) =>
    row.archivedAt === null &&
    !TERMINAL_QUOTA_PHASES.has(row.phase) &&
    row.latestBuildId !== null &&
    workerSessionsById.has(row.latestBuildId)
      ? [row.latestBuildId]
      : [],
  );
  const quotaWaits =
    quotaSessionIds.length > 0
      ? readWaitingQuotaWaits(db, quotaSessionIds)
      : new Map<string, QuotaWait>();
  const machinesById = new Map<string, typeof machine.$inferSelect>();
  const missingMachineIds: string[] = [];
  const seenNeededMachines = new Set<string>();
  for (const row of rows) {
    if (row.latestBuildId === null) continue;
    const workerSession = workerSessionsById.get(row.latestBuildId);
    if (workerSession === undefined || workerSession.machineId === null) continue;
    const runningOrCatchingUp =
      row.archivedAt === null &&
      (IN_PROGRESS_PHASES as readonly string[]).includes(row.phase) &&
      (workerSession.status === 'opening' ||
        workerSession.status === 'active' ||
        workerSession.status === 'parked_offline' ||
        workerSession.mergeConflict?.state === 'handing_back');
    if (!runningOrCatchingUp && !queuedToMerge(row, workerSession.ship)) continue;
    const mid = workerSession.machineId;
    if (seenNeededMachines.has(mid)) continue;
    seenNeededMachines.add(mid);
    const cachedMachine = options?.machinesById?.get(mid);
    if (cachedMachine !== undefined) machinesById.set(mid, cachedMachine);
    else missingMachineIds.push(mid);
  }
  if (missingMachineIds.length > 0) {
    for (const m of db.select().from(machine).where(inArray(machine.id, missingMachineIds)).all()) {
      machinesById.set(m.id, m);
    }
  }
  const failureReasons = new Map<string, string>();
  const failureErrors = new Map<string, OarStructuredError>();
  const failureCodes = new Map<string, RetryReasonCode>();
  for (const row of rows) {
    if (row.phase !== 'failed' || row.latestBuildId === null) continue;
    if (row.archivedAt === null && oarSessionIds.has(row.latestBuildId)) {
      const streamError = readOarStreamTailSummary(deps, row.latestBuildId).failureError;
      if (streamError !== null) {
        failureReasons.set(row.id, streamError.message);
        failureErrors.set(row.id, streamError);
        failureCodes.set(row.id, failureCodeOfOarError(streamError));
        continue;
      }
    }
    const latestBuild = latestBuilds.get(row.latestBuildId);
    const buildErr = latestBuild?.errorMessage?.trim();
    if (latestBuild !== undefined && buildErr) {
      failureReasons.set(row.id, buildErr);
      failureErrors.set(row.id, { code: 'build_failed', message: buildErr });
      failureCodes.set(row.id, failureCodeOfBuild(latestBuild, now));
    }
  }
  const orchestratingIds =
    options?.orchestratingIds !== undefined
      ? options.orchestratingIds
      : rows.some((row) => row.archivedAt === null && row.phase === 'todo')
        ? activeOrchestrationTodoIds(db, teamIds.size === 1 ? rows[0]?.teamId : undefined)
        : new Set<string>();
  const rowsNeedingOwnership =
    options?.ownershipByTodoId === undefined
      ? rows
      : rows.filter((row) => !options.ownershipByTodoId?.has(row.id));
  const computedOwnership =
    rowsNeedingOwnership.length > 0
      ? ownershipsOf(db, rowsNeedingOwnership, now)
      : new Map<string, Ownership | null>();
  return (row: TodoRow) => {
    const workerSession =
      row.latestBuildId === null ? undefined : workerSessionsById.get(row.latestBuildId);
    const machineRow =
      workerSession?.machineId != null ? machinesById.get(workerSession.machineId) : undefined;
    const activeQuotaWait =
      row.archivedAt === null && !TERMINAL_QUOTA_PHASES.has(row.phase) && row.latestBuildId !== null
        ? (quotaWaits.get(row.latestBuildId) ?? null)
        : null;
    return {
      deliverables: row.latestBuildId === null ? undefined : deliverables.get(row.latestBuildId),
      githubLabelIds: (labels.get(row.id) ?? []).map((r) => r.labelId),
      history: (history.get(row.id) ?? []).map(({ buildId, createdAt }) => ({
        buildId,
        createdAt,
      })),
      oarSessionId:
        row.latestBuildId !== null && oarSessionIds.has(row.latestBuildId)
          ? row.latestBuildId
          : undefined,
      ship:
        row.latestBuildId !== null && oarSessionIds.has(row.latestBuildId)
          ? projectedShip(row, sessionShips.get(row.latestBuildId), mergeQueues.get(row.teamId))
          : undefined,
      execution: todoExecutionOf(
        row,
        row.latestBuildId !== null ? oarSessionsById.get(row.latestBuildId) : undefined,
        row.latestBuildId !== null ? (sessionMetaModels.get(row.latestBuildId) ?? null) : null,
      ),
      quotaWait:
        activeQuotaWait !== null &&
        row.latestBuildId !== null &&
        oarSessionIds.has(row.latestBuildId)
          ? activeQuotaWait
          : null,
      workerQuotaWait: activeQuotaWait,
      workerSession,
      machineRow,
      latestBuild: row.latestBuildId === null ? undefined : latestBuilds.get(row.latestBuildId),
      missingCommand:
        row.latestBuildId === null ? undefined : missingCommands.get(row.latestBuildId),
      failureReason: failureReasons.get(row.id),
      failureError: failureErrors.get(row.id),
      failureCode: failureCodes.get(row.id),
      usage: usage.get(row.id),
      orchestrating: orchestratingIds.has(row.id),
      ownership: options?.ownershipByTodoId?.has(row.id)
        ? (options.ownershipByTodoId.get(row.id) ?? null)
        : (computedOwnership.get(row.id) ?? null),
    };
  };
}

function inProgressOarStatusOf(
  deps: OarStatusDeps,
  row: TodoRow,
  sessionRow: SessionRow | undefined,
  machineRow: typeof machine.$inferSelect | undefined,
  quotaWait: QuotaWait | null,
): { waitingOn: TodoWaitingOn | undefined; lastProgressAt: number | undefined } {
  if (queuedToMerge(row, sessionRow?.ship) && sessionRow?.machineId != null) {
    const offline =
      machineRow === undefined || machineRow.retiredAt !== null || machineRow.online !== true;
    return {
      waitingOn: offline
        ? {
            on: 'machine',
            retryAt: null,
            ...(machineRow !== undefined
              ? {
                  waitingFor: { machineId: machineRow.id, name: machineRowDisplayName(machineRow) },
                }
              : {}),
          }
        : undefined,
      lastProgressAt: undefined,
    };
  }
  if (
    row.archivedAt !== null ||
    !(IN_PROGRESS_PHASES as readonly string[]).includes(row.phase) ||
    row.latestBuildId === null ||
    sessionRow === undefined
  ) {
    return { waitingOn: undefined, lastProgressAt: undefined };
  }
  const runnerOffline =
    machineRow === undefined || machineRow.retiredAt !== null || machineRow.online !== true;
  const machineWait = (): TodoWaitingOn => ({
    on: 'machine',
    retryAt: null,
    ...(machineRow !== undefined
      ? { waitingFor: { machineId: machineRow.id, name: machineRowDisplayName(machineRow) } }
      : {}),
  });
  if (sessionRow.status === 'rate_limited') {
    const summary = readOarStreamTailSummary(deps, sessionRow.id);
    const streamRetryAt = summary.wait?.kind === 'rate-limited' ? summary.wait.retryAt : null;
    const probeAt =
      quotaWait !== null && Number.isFinite(quotaWait.probeAt) ? quotaWait.probeAt : null;
    return {
      waitingOn: { on: 'quota', retryAt: streamRetryAt ?? probeAt },
      lastProgressAt: undefined,
    };
  }
  if (sessionRow.status === 'parked_offline') {
    return { waitingOn: machineWait(), lastProgressAt: undefined };
  }
  if (sessionRow.status !== 'opening' && sessionRow.status !== 'active') {
    return {
      waitingOn:
        sessionRow.mergeConflict?.state === 'handing_back' && runnerOffline
          ? machineWait()
          : undefined,
      lastProgressAt: undefined,
    };
  }
  const summary = readOarStreamTailSummary(deps, sessionRow.id);
  const lastProgressAt = Math.max(sessionRow.updatedAt, summary.lastStreamAt ?? 0);
  if (runnerOffline) {
    return { waitingOn: machineWait(), lastProgressAt };
  }
  if (summary.wait?.kind === 'rate-limited') {
    return { waitingOn: { on: 'quota', retryAt: summary.wait.retryAt }, lastProgressAt };
  }
  return { waitingOn: undefined, lastProgressAt };
}

function queuedToMerge(row: TodoRow, ship: TaskShip | null | undefined): boolean {
  return ship?.state === 'queued' && waitsInMergeQueue(row.phase, row.archivedAt !== null);
}

function mergingOrQueued(row: TodoRow, ship: TaskShip | null | undefined): boolean {
  return (
    ship !== null &&
    ship !== undefined &&
    isMerging(ship) &&
    waitsInMergeQueue(row.phase, row.archivedAt !== null)
  );
}

function projectedShip(
  row: TodoRow,
  ship: TaskShip | undefined,
  queue: readonly MergeQueueEntry[] | undefined,
): TaskShip | undefined {
  if (ship?.state !== 'queued') return ship;
  if (!queuedToMerge(row, ship) || row.latestBuildId === null) return undefined;
  const ahead = queue === undefined ? null : aheadInMergeQueue(queue, row.latestBuildId);
  return ahead === null || ahead === 0 ? ship : { ...ship, ahead };
}

function taskMergeConflictOf(
  row: TodoRow,
  sessionRow: SessionRow | undefined,
): { mergeConflict?: TaskMergeConflict } {
  const conflict = sessionRow?.mergeConflict;
  if (row.archivedAt !== null || conflict == null) return {};
  if (
    conflict.state === 'handing_back' &&
    (row.phase === 'waiting_merge' || (IN_PROGRESS_PHASES as readonly string[]).includes(row.phase))
  ) {
    return { mergeConflict: { state: 'handing_back' } };
  }
  if (
    conflict.state === 'conflict' &&
    row.phase === 'waiting_merge' &&
    !isMerging(sessionRow?.ship)
  ) {
    return { mergeConflict: { state: 'conflict', files: conflict.files.slice(0, 200) } };
  }
  if (conflict.state === 'stuck' && row.phase === 'waiting_merge') {
    return {
      mergeConflict: {
        state: 'stuck',
        files: conflict.files.slice(0, 200),
        reason: conflict.reason,
      },
    };
  }
  return {};
}

function todoRecordOf(
  deps: OarStatusDeps,
  row: TodoRow,
  {
    deliverables,
    githubLabelIds,
    history,
    oarSessionId,
    ship,
    execution,
    quotaWait,
    workerQuotaWait,
    workerSession,
    machineRow,
    latestBuild,
    missingCommand,
    failureReason,
    failureError,
    failureCode,
    usage,
    orchestrating,
    ownership,
  }: ReturnType<ReturnType<typeof todoRelations>>,
  now: number,
): TodoRecord & { section: TodoSection | null } {
  const { waitingOn, lastProgressAt } = inProgressOarStatusOf(
    deps,
    row,
    workerSession,
    machineRow,
    workerQuotaWait,
  );
  const retry = todoRetryStateOf(deps.db, row, latestBuild, now);
  return {
    id: row.id,
    teamId: row.teamId,
    projectId: row.projectId,
    title: row.title,
    spec: row.spec,
    phase: row.phase,
    phaseAt: row.phaseAt,
    archivedAt: row.archivedAt,
    ...(row.decisions.length > 0 ? { decisions: row.decisions } : {}),
    seqNum: row.seqNum,
    orderIndex: row.orderIndex,
    githubLabelIds,
    latestBuildId: row.latestBuildId,
    ...(oarSessionId !== undefined ? { oarSessionId } : {}),
    lastRunAt: row.lastRunAt,
    hasChanges: row.hasChanges,
    hasPlan: row.hasPlan,
    buildHistory: history,
    sourceTodo: row.sourceTodo,
    blockedBy: row.blockedBy ?? null,
    v: row.v,
    createdBy: row.createdBy,
    ownerId: row.ownerId,
    sourceBuildId: row.sourceBuildId,
    sourceKind: row.sourceKind,
    sourceRef: row.sourceRef,
    output: row.output,
    owner: ownership?.owner ?? null,
    section: mergingOrQueued(row, ship)
      ? 'working'
      : sectionOf(row, ownership, now, false, orchestrating, waitingOn !== undefined),
    ...(waitingOn !== undefined ? { waitingOn } : {}),
    quotaWait,
    ...(retry !== null ? { retry } : {}),
    ...(row.phase === 'failed' && missingCommand !== undefined ? { missingCommand } : {}),
    ...(row.phase === 'failed' && failureReason !== undefined ? { failureReason } : {}),
    ...(row.phase === 'failed' && failureError !== undefined ? { failureError } : {}),
    ...(row.phase === 'failed' && failureCode !== undefined ? { failureCode } : {}),
    ...(lastProgressAt !== undefined ? { lastProgressAt } : {}),
    ...(usage !== undefined && usage.rows > 0
      ? {
          usageCost: {
            input: usage.input,
            output: usage.output,
            cacheRead: usage.cacheRead,
            cacheWrite: usage.cacheWrite,
            total: usage.total,
            priced: usage.priced === usage.rows,
          },
        }
      : {}),
    ...(deliverables !== undefined ? { deliverables } : {}),
    ...(ship !== undefined ? { ship } : {}),
    ...taskMergeConflictOf(row, workerSession),
    ...(execution !== undefined ? { execution } : {}),
    ...(row.routeOverride != null ? { routeOverride: row.routeOverride } : {}),
    ...(row.request != null ? { request: row.request } : {}),
  };
}

export function toTodoRecords(
  deps: OarStatusDeps,
  rows: readonly TodoRow[],
  now = nowMs(),
  options?: TodoRecordOptions,
): (TodoRecord & { section: TodoSection | null })[] {
  if (rows.length === 0) return [];
  const relationsOf = todoRelations(deps, rows, now, options);
  return rows.map((row) => todoRecordOf(deps, row, relationsOf(row), now));
}

export function toTodoRecord(
  deps: OarStatusDeps,
  row: TodoRow,
  now = nowMs(),
): TodoRecord & { section: TodoSection | null } {
  return todoRecordOf(deps, row, todoRelations(deps, [row], now)(row), now);
}

export function getTodoRow(deps: Pick<TodoDeps, 'db'>, id: string): TodoRow | undefined {
  return deps.db.select().from(todo).where(eq(todo.id, id)).get();
}

export function getTodo<D extends Pick<TodoDeps, 'db'>>(deps: D, id: string): TodoRecord | null {
  const row = getTodoRow(deps, id);
  return row ? toTodoRecord(deps, row) : null;
}

export function childrenOfTodo(db: Db, parentId: string): TodoRow[] {
  return db
    .select()
    .from(todo)
    .where(and(eq(todo.sourceTodo, parentId), isNull(todo.archivedAt)))
    .orderBy(asc(todo.seqNum))
    .all();
}
