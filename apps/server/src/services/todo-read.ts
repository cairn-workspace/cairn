import { closeSync, existsSync, fstatSync, openSync, readFileSync, readSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import type {
  GithubRepoRef,
  GitIdentity,
  OarStructuredError,
  Phase,
  QuotaWait,
  SecretBox,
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
  streamFileRecordSchema,
  systemRowOf,
  WORKSPACE_HOOK_ROW_KIND,
} from '@cairn/shared';
import { and, asc, desc, eq, inArray, isNull, like, sql } from 'drizzle-orm';
import type { Db } from '../db/client.js';
import type { CommitEffects } from '../db/commit-effects.js';
import {
  build,
  machine,
  message,
  session,
  todo,
  todoGithubLabel,
  tokenUsage,
} from '../db/schema.js';
import type { FetchLike } from '../lib/github.js';
import type { GithubWriteToken } from '../lib/github-token.js';
import { nowMs } from '../lib/ids.js';
import type { OAuthClientConfig } from '../lib/oauth-client.js';
import type { ConversationStreamHub, TeamStreamHub } from './events.js';
import type { MachineWakeHub } from './machine-wake-hub.js';
import { activeOrchestrationTodoIds, ownershipOf, sectionOf } from './owner-state.js';
import type { VapidKeys } from './push.js';
import {
  isQuotaOrRateLimitError,
  quotaResetsAtOf,
  readWaitingQuotaProbeAt,
  readWaitingQuotaWait,
  TERMINAL_QUOTA_PHASES,
} from './quota-classifier.js';
import { type RetryBuildSlice, todoRetryStateOf } from './retry-policy.js';
import { hydrateTodoSwarmSummaries } from './todo-board.js';

export type TodoRow = typeof todo.$inferSelect;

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

type Payload = Record<string, unknown>;

function payloadOf(record: StreamFileRecord): Payload {
  return typeof record.payload === 'object' &&
    record.payload !== null &&
    !Array.isArray(record.payload)
    ? (record.payload as Payload)
    : {};
}

function textOf(payload: Payload, key: string): string | null {
  const value = payload[key];
  return typeof value === 'string' && value !== '' ? value : null;
}

const STREAM_TAIL_BYTES = 256 * 1024;
const STREAM_TAIL_RECORDS = 200;

export function oarStreamsDirOf(deps: Pick<TodoDeps, 'homeDir' | 'streamsDir'>): string {
  if (typeof deps.streamsDir === 'string' && deps.streamsDir !== '') return deps.streamsDir;
  if (typeof deps.homeDir === 'string' && deps.homeDir !== '') return join(deps.homeDir, 'streams');
  const home = process.env[ENV_VARS.home] ?? join(homedir(), BRAND.homeDirName);
  return join(home, 'streams');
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
  if (!/^[A-Za-z0-9_-]+$/.test(sessionId)) return [];
  const path = join(oarStreamsDirOf(deps), `${sessionId}.jsonl`);
  if (!existsSync(path)) return [];
  let fd: number | null = null;
  try {
    fd = openSync(path, 'r');
    const size = fstatSync(fd).size;
    const start = Math.max(0, size - STREAM_TAIL_BYTES);
    const length = size - start;
    if (length <= 0) return [];
    const buffer = Buffer.alloc(length);
    readSync(fd, buffer, 0, length, start);
    let text = buffer.toString('utf8');
    if (start > 0) {
      const newline = text.indexOf('\n');
      text = newline === -1 ? '' : text.slice(newline + 1);
    }
    return text
      .split('\n')
      .flatMap((line): StreamFileRecord[] => {
        if (line.trim() === '') return [];
        try {
          const parsed = streamFileRecordSchema.safeParse(JSON.parse(line));
          return parsed.success && parsed.data.sessionId === sessionId ? [parsed.data] : [];
        } catch {
          return [];
        }
      })
      .slice(-STREAM_TAIL_RECORDS);
  } catch {
    return [];
  } finally {
    if (fd !== null) {
      try {
        closeSync(fd);
      } catch {
        // Best-effort status read only.
      }
    }
  }
}

export type OarWaitSignal =
  | { kind: 'question' | 'approval'; requestId: string | null }
  | { kind: 'rate-limited'; retryAt: number | null };

function rateLimited(payload: Payload): boolean {
  return isQuotaOrRateLimitError(payload);
}

function retryAtOf(payload: Payload): number | null {
  return quotaResetsAtOf(payload);
}

/** Derive the newest unanswered wait signal from an OAR stream tail, newest record wins. */
export function oarWaitSignalOf(records: readonly StreamFileRecord[]): OarWaitSignal | null {
  const answered = new Set<string>();
  for (let index = records.length - 1; index >= 0; index -= 1) {
    const record = records[index];
    if (record === undefined) continue;
    const payload = payloadOf(record);
    const requestId = textOf(payload, 'requestId');
    if (record.kind === 'lifecycle' && payload.event === 'app_answered' && requestId !== null) {
      answered.add(requestId);
      continue;
    }
    if (
      (record.kind === 'question' || record.kind === 'approval') &&
      (requestId === null || !answered.has(requestId))
    ) {
      return { kind: record.kind, requestId };
    }
    if (record.kind === 'lifecycle') {
      const outcome = textOf(payload, 'outcome') ?? textOf(payload, 'state');
      if (outcome === 'waiting_approval') return { kind: 'approval', requestId };
      if (outcome === 'rate_limited') return { kind: 'rate-limited', retryAt: retryAtOf(payload) };
      if (outcome === 'completed' || outcome === 'failed' || outcome === 'aborted') return null;
    }
    if (record.kind === 'error' && rateLimited(payload)) {
      return { kind: 'rate-limited', retryAt: retryAtOf(payload) };
    }
  }
  return null;
}

export function oarFailureErrorOf(records: readonly StreamFileRecord[]): OarStructuredError | null {
  for (let index = records.length - 1; index >= 0; index -= 1) {
    const record = records[index];
    if (record === undefined || record.kind !== 'error') continue;
    const payload = payloadOf(record);
    const message =
      textOf(payload, 'message') ??
      textOf(payload, 'reason') ??
      textOf(payload, 'error') ??
      textOf(payload, 'text');
    if (message === null || message.trim() === '') continue;
    const code =
      textOf(payload, 'code') ??
      textOf(payload, 'failure') ??
      textOf(payload, 'event') ??
      'worker_failed';
    const detail = textOf(payload, 'detail');
    return {
      code: code.trim(),
      message: message.trim(),
      ...(detail !== null && detail.trim() !== '' ? { detail: detail.trim() } : {}),
    };
  }
  return null;
}

export function oarFailureReasonOf(records: readonly StreamFileRecord[]): string | null {
  const err = oarFailureErrorOf(records);
  return err ? err.message : null;
}

export interface OarSessionActivity {
  row: SessionRow;
  tail: StreamFileRecord[];
  wait: OarWaitSignal | null;
  lastStreamAt: number | null;
}

export function oarSessionActivityOf(deps: OarStatusDeps, row: SessionRow): OarSessionActivity {
  const tail = readOarStreamTail(deps, row.id);
  const last = tail.at(-1);
  return {
    row,
    tail,
    wait: oarWaitSignalOf(tail),
    lastStreamAt: last?.at ?? null,
  };
}

export function workerSessionOf(db: Db, sessionId: string): SessionRow | undefined {
  return db
    .select()
    .from(session)
    .where(and(eq(session.id, sessionId), eq(session.kind, 'worker')))
    .get();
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

function todoRelations(deps: OarStatusDeps, rows: readonly TodoRow[]) {
  const { db } = deps;
  const ids = rows.map((row) => row.id);
  const latestBuildIds = rows.flatMap((row) =>
    row.latestBuildId === null ? [] : [row.latestBuildId],
  );
  const labels = groupBy(
    db
      .select({ todoId: todoGithubLabel.todoId, labelId: todoGithubLabel.labelId })
      .from(todoGithubLabel)
      .where(inArray(todoGithubLabel.todoId, ids))
      .all(),
    (r) => r.todoId,
  );
  const buildRows = db
    .select({
      todoId: build.todoId,
      buildId: build.id,
      createdAt: build.createdAt,
      errorMessage: build.errorMessage,
    })
    .from(build)
    .where(inArray(build.todoId, ids))
    .orderBy(asc(build.createdAt))
    .all();
  const history = groupBy(buildRows, (r) => r.todoId);
  const missingCommands = new Map<string, string>();
  const latestBuildSet = new Set(latestBuildIds);
  for (const b of buildRows) {
    if (!latestBuildSet.has(b.buildId) || b.errorMessage === null) continue;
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
  const usage = new Map<string, TodoUsage>(
    db
      .select({
        todoId: build.todoId,
        rows: sql<number>`count(*)`,
        input: sql<number>`coalesce(sum(${tokenUsage.costInput}), 0)`,
        output: sql<number>`coalesce(sum(${tokenUsage.costOutput}), 0)`,
        cacheRead: sql<number>`coalesce(sum(${tokenUsage.costCacheRead}), 0)`,
        cacheWrite: sql<number>`coalesce(sum(${tokenUsage.costCacheWrite}), 0)`,
        total: sql<number>`coalesce(sum(${tokenUsage.costTotal}), 0)`,
        priced: sql<number>`count(${tokenUsage.costTotal})`,
      })
      .from(tokenUsage)
      .innerJoin(build, eq(build.id, tokenUsage.buildId))
      .where(inArray(build.todoId, ids))
      .groupBy(build.todoId)
      .all()
      .map(({ todoId, ...sums }) => [todoId, sums]),
  );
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
  const oarSessionRows =
    latestBuildIds.length === 0
      ? []
      : db
          .select({
            id: session.id,
            runtime: session.runtime,
            machineId: session.machineId,
            ship: session.ship,
          })
          .from(session)
          .where(
            and(
              inArray(session.id, latestBuildIds),
              eq(session.kind, 'worker'),
              inArray(
                session.teamId,
                rows.map((row) => row.teamId),
              ),
            ),
          )
          .all();
  const oarSessionIds = new Set(oarSessionRows.map((row) => row.id));
  const oarSessionsById = new Map(oarSessionRows.map((row) => [row.id, row]));
  const sessionMetaModels = new Map<string, string | null>(
    oarSessionRows.map((row) => [row.id, readOarSessionMetaModel(deps, row.id)]),
  );
  const sessionShips = new Map<string, TaskShip>(
    oarSessionRows.flatMap((row): [string, TaskShip][] =>
      row.ship != null ? [[row.id, row.ship]] : [],
    ),
  );
  const quotaWaits = new Map<string, QuotaWait>();
  for (const sid of oarSessionIds) {
    const wait = readWaitingQuotaWait(db, sid);
    if (wait !== null) quotaWaits.set(sid, wait);
  }
  const failureReasons = new Map<string, string>();
  const failureErrors = new Map<string, OarStructuredError>();
  for (const row of rows) {
    if (row.phase !== 'failed' || row.latestBuildId === null) continue;
    if (oarSessionIds.has(row.latestBuildId)) {
      const streamError = oarFailureErrorOf(readOarStreamTail(deps, row.latestBuildId));
      if (streamError !== null) {
        failureReasons.set(row.latestBuildId, streamError.message);
        failureErrors.set(row.latestBuildId, streamError);
        continue;
      }
    }
    const buildErr = latestBuilds.get(row.latestBuildId)?.errorMessage?.trim();
    if (buildErr) {
      failureReasons.set(row.latestBuildId, buildErr);
      failureErrors.set(row.latestBuildId, { code: 'build_failed', message: buildErr });
    }
  }
  const teamIds = new Set(rows.map((row) => row.teamId));
  const orchestratingIds = rows.some((row) => row.phase === 'todo')
    ? activeOrchestrationTodoIds(db, teamIds.size === 1 ? rows[0]?.teamId : undefined)
    : new Set<string>();
  const swarmSummaries = hydrateTodoSwarmSummaries(
    { db, resolveModelId: (sid) => readOarSessionMetaModel(deps, sid) },
    rows,
  );
  return (row: TodoRow) => ({
    deliverables: row.latestBuildId === null ? undefined : deliverables.get(row.latestBuildId),
    githubLabelIds: (labels.get(row.id) ?? []).map((r) => r.labelId),
    history: (history.get(row.id) ?? []).map(({ buildId, createdAt }) => ({ buildId, createdAt })),
    oarSessionId:
      row.latestBuildId !== null && oarSessionIds.has(row.latestBuildId)
        ? row.latestBuildId
        : undefined,
    ship:
      row.latestBuildId !== null && oarSessionIds.has(row.latestBuildId)
        ? sessionShips.get(row.latestBuildId)
        : undefined,
    execution: todoExecutionOf(
      row,
      row.latestBuildId !== null ? oarSessionsById.get(row.latestBuildId) : undefined,
      row.latestBuildId !== null ? (sessionMetaModels.get(row.latestBuildId) ?? null) : null,
    ),
    quotaWait:
      row.archivedAt === null &&
      !TERMINAL_QUOTA_PHASES.has(row.phase) &&
      row.latestBuildId !== null &&
      oarSessionIds.has(row.latestBuildId)
        ? (quotaWaits.get(row.latestBuildId) ?? null)
        : null,
    latestBuild: row.latestBuildId === null ? undefined : latestBuilds.get(row.latestBuildId),
    missingCommand: row.latestBuildId === null ? undefined : missingCommands.get(row.latestBuildId),
    failureReason: row.latestBuildId === null ? undefined : failureReasons.get(row.latestBuildId),
    failureError: row.latestBuildId === null ? undefined : failureErrors.get(row.latestBuildId),
    usage: usage.get(row.id),
    orchestrating: orchestratingIds.has(row.id),
    swarm: swarmSummaries.get(row.id),
  });
}

function lastProgressOf(deps: OarStatusDeps, row: TodoRow): number | undefined {
  if (
    !(IN_PROGRESS_PHASES as readonly string[]).includes(row.phase) ||
    row.latestBuildId === null
  ) {
    return undefined;
  }
  const sessionRow = workerSessionOf(deps.db, row.latestBuildId);
  if (sessionRow === undefined) return undefined;
  if (sessionRow.status !== 'opening' && sessionRow.status !== 'active') return undefined;
  const activity = oarSessionActivityOf(deps, sessionRow);
  return Math.max(sessionRow.updatedAt, activity.lastStreamAt ?? 0);
}

function waitingOnOf(deps: OarStatusDeps, row: TodoRow): TodoWaitingOn | undefined {
  if (
    !(IN_PROGRESS_PHASES as readonly string[]).includes(row.phase) ||
    row.latestBuildId === null
  ) {
    return undefined;
  }
  const sessionRow = workerSessionOf(deps.db, row.latestBuildId);
  if (sessionRow === undefined) return undefined;
  const machineRow =
    sessionRow.machineId === null
      ? undefined
      : deps.db.select().from(machine).where(eq(machine.id, sessionRow.machineId)).get();
  const runnerOffline =
    machineRow === undefined || machineRow.retiredAt !== null || machineRow.online !== true;
  const machineWait = (): TodoWaitingOn => ({
    on: 'machine',
    retryAt: null,
    ...(machineRow !== undefined
      ? { waitingFor: { machineId: machineRow.id, name: machineRow.name } }
      : {}),
  });
  // OAR control-plane statuses are authoritative: a quota error parks the session
  // as `rate_limited`, a runner disconnect parks it as `parked_offline`. Derive the
  // wait from those statuses first so stalled work is surfaced even when the stream
  // tail has already scrolled past the originating frame.
  if (sessionRow.status === 'rate_limited') {
    const activity = oarSessionActivityOf(deps, sessionRow);
    const streamRetryAt = activity.wait?.kind === 'rate-limited' ? activity.wait.retryAt : null;
    return {
      on: 'quota',
      retryAt: streamRetryAt ?? readWaitingQuotaProbeAt(deps.db, sessionRow.id),
    };
  }
  if (sessionRow.status === 'parked_offline') return machineWait();
  if ((sessionRow.status === 'opening' || sessionRow.status === 'active') && runnerOffline) {
    return machineWait();
  }
  if (sessionRow.status !== 'opening' && sessionRow.status !== 'active') return undefined;
  const activity = oarSessionActivityOf(deps, sessionRow);
  if (activity.wait?.kind === 'rate-limited') {
    return { on: 'quota', retryAt: activity.wait.retryAt };
  }
  // Question and approval waits are surfaced through owner/needs-input state; the
  // shared TodoWaitingOn union has no question/approval variant, so they are not
  // misreported as machine or quota waits here.
  return undefined;
}

function todoRecordOf(
  deps: Pick<TodoDeps, 'db'>,
  row: TodoRow,
  {
    deliverables,
    githubLabelIds,
    history,
    oarSessionId,
    ship,
    execution,
    quotaWait,
    latestBuild,
    missingCommand,
    failureReason,
    failureError,
    usage,
    orchestrating,
    swarm,
  }: ReturnType<ReturnType<typeof todoRelations>>,
  now: number,
): TodoRecord & { section: TodoSection | null } {
  const waitingOn = waitingOnOf(deps, row);
  const lastProgressAt = lastProgressOf(deps, row);
  const ownership = ownershipOf(deps.db, row);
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
    section: sectionOf(row, ownership, now, false, orchestrating, waitingOn !== undefined),
    ...(waitingOn !== undefined ? { waitingOn } : {}),
    quotaWait,
    ...(retry !== null ? { retry } : {}),
    ...(row.phase === 'failed' && missingCommand !== undefined ? { missingCommand } : {}),
    ...(row.phase === 'failed' && failureReason !== undefined ? { failureReason } : {}),
    ...(row.phase === 'failed' && failureError !== undefined ? { failureError } : {}),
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
    ...(swarm?.stage === 'approved' ? { verified: true } : {}),
    ...(ship !== undefined ? { ship } : {}),
    ...(execution !== undefined ? { execution } : {}),
    ...(swarm !== undefined ? { swarm } : {}),
    ...(row.routeOverride != null ? { routeOverride: row.routeOverride } : {}),
    ...(row.request != null ? { request: row.request } : {}),
  };
}

export function toTodoRecords(
  deps: OarStatusDeps,
  rows: readonly TodoRow[],
  now = nowMs(),
): (TodoRecord & { section: TodoSection | null })[] {
  if (rows.length === 0) return [];
  const relationsOf = todoRelations(deps, rows);
  return rows.map((row) => todoRecordOf(deps, row, relationsOf(row), now));
}

export function toTodoRecord(
  deps: OarStatusDeps,
  row: TodoRow,
  now = nowMs(),
): TodoRecord & { section: TodoSection | null } {
  return todoRecordOf(deps, row, todoRelations(deps, [row])(row), now);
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
