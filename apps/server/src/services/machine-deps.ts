import type {
  GitIdentity,
  StepFailureCode,
  StepKind,
  StepPromptOrigin,
  StepRecord,
  TranscriptUserOrigin,
  TurnOrigin,
  UserRecord,
} from '@cairn/shared';
import { isChiefConversationId, redactPostContent, stripSystemReminder } from '@cairn/shared';
import { and, desc, eq, inArray, sql } from 'drizzle-orm';
import type { Db } from '../db/client.js';
import {
  type CommitEffects,
  type EffectHubs,
  type ScheduleEffect,
  withCommitEffects,
} from '../db/commit-effects.js';
import {
  build,
  chiefThread,
  coordinatorInput,
  type MessageFileSource,
  mcpConnector,
  message,
  type StepStallMeta,
  todo,
} from '../db/schema.js';
import { NotFoundError } from '../lib/errors.js';
import type { FetchLike } from '../lib/github.js';
import { nowMs } from '../lib/ids.js';
import type { KeySecretBox } from '../lib/secret-box.js';
import { includingArchived } from './active-records.js';
import { upsertChiefMessage } from './chief-store.js';
import { coordinatorTurnRow } from './coordinator-inputs.js';
import type { ConversationStreamHub, TeamStreamHub } from './events.js';
import { publicFileSourceRow, resolveFileSource } from './file-source.js';
import type { MachineWakeHub } from './machine-wake-hub.js';
import type { McpOAuthState } from './mcp-servers.js';
import type { OarWorkerDispatchDeps } from './oar-worker-dispatch-deps.js';
import type { OAuthClientConfig } from './oauth.js';
import type { VapidKeys } from './push.js';
import { profileForStep as profileForStepRoute } from './routing-rules.js';

// The legacy `step` table was physically dropped (0310_retire_step_tables.sql).
// Live OAR code no longer persists step rows, so this structural type keeps the
// shape that legacy callers read without importing the retired table definition.
export type StepRow = {
  id: string;
  buildId: string;
  kind: StepKind;
  machineId: string | null;
  status: 'pending' | 'claimed' | 'done' | 'failed' | 'stopped' | 'waiting_quota';
  archiveStop: 'requested' | 'acknowledged' | null;
  stallState: StepStallMeta | null;
  sessionId: string | null;
  checkpointCommit: string | null;
  claimedAt: number | null;
  lastHeartbeatAt: number | null;
  lastProgressAt: number | null;
  finishedAt: number | null;
  prompt: string | null;
  turnOrigin: TurnOrigin | null;
  promptOrigin: StepPromptOrigin | null;
  scopeProjectId: string | null;
  ownerMessageIds: string[] | null;
  ownerSaid: string | null;
  byPerson: boolean;
  freshSession: boolean;
  holdReason: string | null;
  holdUntil: number | null;
  holdCount: number;
  claimCount: number;
  failureCode: StepFailureCode | null;
  mcpGrant: string[] | null;
  claimedRepo: string | null;
  claimedRepoId: number | null;
  targetMachineId: string | null;
  routedFromMachineId: string | null;
  routedReason: 'offline' | 'busy' | null;
  createdAt: number;
};

export function isChiefConversation(id: string): boolean {
  return isChiefConversationId(id);
}

export interface MachineDeps extends CommitEffects {
  githubAppTokenSocket?: string | null | undefined;
  githubAppIdentity?: GitIdentity | null | undefined;
  db: Db;
  assertClaim?: () => void;
  hub: TeamStreamHub;
  machineHub: MachineWakeHub;
  box: KeySecretBox;
  user: UserRecord;
  vapidKeys?: VapidKeys | null;
  reposDir: string;
  workspacesDir?: string | undefined;
  attachmentsDir: string;
  skillsDir: string;
  dataDir?: string | undefined;
  mcpConfigPath?: string;
  convHub?: ConversationStreamHub;
  githubFetch?: FetchLike;
  githubBaseFetch?: FetchLike;
  oauthFetch?: FetchLike;
  oauthClient?: OAuthClientConfig | null;
  githubApp?: Readonly<{ clientId: string; slug: string }> | null | undefined;
  mcpFetch?: typeof fetch;
  mcpOAuthState?: McpOAuthState;
  oarWorkers?: (() => OarWorkerDispatchDeps) | undefined;
}

const DEFERRED_SIGNALS = new Set(['wake']);

function deferMethods<T extends object>(
  hub: T,
  schedule: ScheduleEffect,
  shouldDefer: (name: string) => boolean,
): T {
  return new Proxy(hub, {
    get(target, key) {
      const value: unknown = Reflect.get(target, key, target);
      if (typeof value !== 'function') return value;
      const call = value as (...args: unknown[]) => unknown;
      if (typeof key === 'string' && shouldDefer(key)) {
        return (...args: unknown[]) => {
          schedule(key, () => call.apply(target, args));
        };
      }
      return call.bind(target);
    },
  });
}

export function withFencedTransaction<D extends EffectHubs & CommitEffects & { db: Db }, T>(
  deps: D,
  run: (deps: D) => T,
): T {
  const shouldDefer = (name: string) => name.startsWith('publish') || DEFERRED_SIGNALS.has(name);
  return withCommitEffects(deps, run, (hubs, schedule) => ({
    hub: deferMethods(hubs.hub, schedule, shouldDefer),
    ...(hubs.machineHub !== undefined
      ? { machineHub: deferMethods(hubs.machineHub, schedule, shouldDefer) }
      : {}),
    ...(hubs.convHub !== undefined
      ? { convHub: deferMethods(hubs.convHub, schedule, shouldDefer) }
      : {}),
  }));
}

export function withPublishFencedTransaction<D extends EffectHubs & CommitEffects & { db: Db }, T>(
  deps: D,
  run: (deps: D) => T,
): T {
  const isPublish = (name: string) => name.startsWith('publish');
  return withCommitEffects(deps, run, (hubs, schedule) => ({
    hub: deferMethods(hubs.hub, schedule, isPublish),
    ...(hubs.convHub !== undefined
      ? { convHub: deferMethods(hubs.convHub, schedule, isPublish) }
      : {}),
  }));
}

export function publishStepStatus(deps: MachineDeps, stepId: string): void {
  // The legacy `step` table is retired; there is no row left to publish.
  void deps;
  void stepId;
}

export function profileForStep(
  deps: MachineDeps,
  todoRow: typeof todo.$inferSelect,
  kind: StepRecord['kind'],
) {
  return profileForStepRoute(deps.db, todoRow, kind);
}

export function ownedStepRow(deps: MachineDeps, machineId: string | null, stepId: string): StepRow {
  deps.assertClaim?.();
  if (machineId !== null) {
    // Remote worker claims still used the legacy `step` table, which is retired.
    throw new NotFoundError(`step ${stepId}`);
  }
  // In-server Coordinator turns live on the `coordinator_input` queue. Resolve the
  // current attempt: the latest `initial` row for this step that is still live —
  // `pending` until its receipt lands, `consumed` after the user entry commits
  // (which is the normal mid-turn state, so consumed must stay allowed). A
  // `released` row is terminal (failed, aborted, or steered away), and an older
  // attempt for the same step is superseded, so neither may authorize a
  // tool / ask / workspace relay once the turn is gone.
  const input = deps.db
    .select()
    .from(coordinatorInput)
    .where(
      and(
        eq(coordinatorInput.stepId, stepId),
        eq(coordinatorInput.kind, 'initial'),
        inArray(coordinatorInput.state, ['pending', 'consumed']),
      ),
    )
    .orderBy(desc(coordinatorInput.createdAt), sql`rowid desc`)
    .get();
  if (input === undefined) throw new NotFoundError(`step ${stepId}`);
  const thread = deps.db
    .select({ projectId: chiefThread.projectId, teamId: chiefThread.teamId })
    .from(chiefThread)
    .where(eq(chiefThread.id, input.threadId))
    .get();
  // The claim's connector grant lived on the retired step row; the live turn row
  // derives it from the team's connected HTTP connectors, like `claimHead` does.
  const mcpGrant =
    thread === undefined
      ? null
      : deps.db
          .select({ slug: mcpConnector.slug })
          .from(mcpConnector)
          .where(and(eq(mcpConnector.teamId, thread.teamId), eq(mcpConnector.transport, 'http')))
          .all()
          .map((row) => row.slug);
  return coordinatorTurnRow(input, thread, {
    status: 'claimed',
    claimedAt: input.createdAt,
    mcpGrant,
  });
}

export function ownedStep(deps: MachineDeps, machineId: string | null, stepId: string) {
  const row = ownedStepRow(deps, machineId, stepId);
  if (row.status !== 'claimed') throw new NotFoundError(`step ${stepId} (not running)`);
  return row;
}

export function stepTeamId(
  deps: Pick<MachineDeps, 'db'>,
  stepRow: Pick<StepRow, 'buildId'>,
): string | null {
  const { db } = deps;
  if (isChiefConversation(stepRow.buildId)) {
    return (
      db
        .select({ teamId: chiefThread.teamId })
        .from(chiefThread)
        .where(eq(chiefThread.id, stepRow.buildId))
        .get()?.teamId ?? null
    );
  }
  const todoRow = db
    .select({ teamId: todo.teamId })
    .from(build)
    .innerJoin(todo, eq(build.todoId, todo.id))
    .where(and(eq(build.id, stepRow.buildId), includingArchived()))
    .get();
  return todoRow?.teamId ?? null;
}

type MessageRowInput = {
  id: string;
  role: 'system' | 'user' | 'assistant';
  content: unknown;
  createdAt: number;
};

function stripToolResultValue(value: unknown): unknown {
  if (typeof value === 'string') return stripSystemReminder(value);
  if (Array.isArray(value)) {
    const out: unknown[] = [];
    for (const item of value) {
      const cleaned = stripToolResultValue(item);
      if (
        typeof cleaned === 'object' &&
        cleaned !== null &&
        'type' in cleaned &&
        (cleaned as { type?: unknown }).type === 'text' &&
        (cleaned as { text?: unknown }).text === ''
      ) {
        continue;
      }
      out.push(cleaned);
    }
    return out;
  }
  if (typeof value !== 'object' || value === null) return value;
  const obj = value as Record<string, unknown>;
  let next: Record<string, unknown> | null = null;
  for (const key of ['text', 'content', 'output', 'stdout', 'result'] as const) {
    if (obj[key] !== undefined) {
      const cleaned = stripToolResultValue(obj[key]);
      if (cleaned !== obj[key]) {
        next ??= { ...obj };
        next[key] = cleaned;
      }
    }
  }
  return next ?? value;
}

function stripToolCallContentReminder(content: unknown): unknown {
  if (typeof content !== 'object' || content === null) return content;
  const block = content as Record<string, unknown>;
  if (block.kind !== 'toolcall' || typeof block.call !== 'object' || block.call === null) {
    return content;
  }
  const call = block.call as Record<string, unknown>;
  if (call.result === undefined) return content;
  const cleanedResult = stripToolResultValue(call.result);
  if (cleanedResult === call.result) return content;
  return { ...block, call: { ...call, result: cleanedResult } };
}

export function upsertMessage(
  deps: { db: Db; convHub?: ConversationStreamHub },
  row: MessageRowInput & {
    conversationId: string;
    origin?: TranscriptUserOrigin | null;
    fileSource?: MessageFileSource | null;
  },
): void {
  const sanitizedRow = {
    ...row,
    content: redactPostContent(stripToolCallContentReminder(row.content)),
  };
  const existing = deps.db
    .select({ fileSource: message.fileSource })
    .from(message)
    .where(eq(message.id, sanitizedRow.id))
    .get();
  const fileSource = resolveFileSource(existing?.fileSource, sanitizedRow.fileSource);
  deps.db
    .insert(message)
    .values({ ...sanitizedRow, fileSource })
    .onConflictDoUpdate({
      target: message.id,
      set: {
        role: sanitizedRow.role,
        content: sanitizedRow.content,
        createdAt: sanitizedRow.createdAt,
        actor: null,
        origin: sql`coalesce(excluded.origin, ${message.origin})`,
        fileSource,
      },
    })
    .run();
  const persisted = deps.db
    .select({ fileSource: message.fileSource })
    .from(message)
    .where(eq(message.id, sanitizedRow.id))
    .get();
  deps.convHub?.publishMessage(
    sanitizedRow.conversationId,
    publicFileSourceRow({ ...sanitizedRow, fileSource: persisted?.fileSource ?? null }),
  );
}

export function upsertChiefRow(
  deps: { db: Db; convHub?: ConversationStreamHub },
  row: MessageRowInput & {
    threadId: string;
    projectId?: string | null;
    origin?: TranscriptUserOrigin | null;
    fileSource?: MessageFileSource | null;
  },
): void {
  const sanitizedRow = {
    ...row,
    content: redactPostContent(stripToolCallContentReminder(row.content)),
  };
  const stored = upsertChiefMessage(deps.db, sanitizedRow);
  deps.convHub?.publishMessage(sanitizedRow.threadId, publicFileSourceRow(stored));
}

export const PROGRESS_WRITE_INTERVAL_MS = 30_000;

export function stepMessageCreatedAt(
  stepRow: Pick<StepRow, 'buildId' | 'claimedAt' | 'createdAt'>,
  rawCreatedAt: number,
): number {
  if (isChiefConversation(stepRow.buildId)) return rawCreatedAt;
  return Math.max(rawCreatedAt, stepRow.claimedAt ?? stepRow.createdAt);
}

export function clearedStallMeta(meta: StepStallMeta | null | undefined): {
  changed: boolean;
  value: StepStallMeta | null;
} {
  if (!meta) return { changed: false, value: null };
  if (
    meta.activity === undefined &&
    meta.reportedAt === undefined &&
    meta.reportedFingerprint === undefined
  ) {
    return { changed: false, value: meta };
  }
  const next: StepStallMeta = {};
  if (meta.recoveryCount !== undefined) next.recoveryCount = meta.recoveryCount;
  if (meta.lastCause !== undefined) next.lastCause = meta.lastCause;
  if (meta.lastRecoveredAt !== undefined) next.lastRecoveredAt = meta.lastRecoveredAt;
  if (meta.lastRecoveredFromMachineId !== undefined)
    next.lastRecoveredFromMachineId = meta.lastRecoveredFromMachineId;
  if (meta.liveActivity !== undefined) next.liveActivity = meta.liveActivity;
  return { changed: true, value: Object.keys(next).length > 0 ? next : null };
}

export function markStepProgress(
  db: Db,
  row: Pick<StepRow, 'id' | 'status' | 'lastProgressAt' | 'stallState'>,
  now: number = nowMs(),
): void {
  // The legacy `step` table is retired; progress no longer persists anywhere.
  void db;
  void row;
  void now;
}

export function touchStepProgress(db: Db, stepId: string, now: number = nowMs()): void {
  // The legacy `step` table is retired; progress no longer persists anywhere.
  void db;
  void stepId;
  void now;
}
