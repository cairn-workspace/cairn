import {
  acpProviderId,
  type ConversationModel,
  isChiefSideThreadId,
  isFastModeServiceTier,
  type ModelRef,
  machineOarWorkerDisposeEventSchema,
  parseAcpWireModel,
  type TopModel,
} from '@cairn/shared';
import { and, eq } from 'drizzle-orm';
import type { Db } from '../../db/client.js';
import { chiefThread, session, todo } from '../../db/schema.js';
import { HttpError, notFound } from '../../lib/errors.js';
import { coordinatorModelChanging } from '../../services/coordinator/coordinator-mode.js';
import { requireWritableThread } from '../../services/coordinator/helpers.js';
import { installMissingCoordinatorRuntime } from '../../services/coordinator/host-runtime-block.js';
import type { ChiefDeps } from '../../services/coordinator/service.js';
import type { MachineWakeHub } from '../../services/machines/machine-wake-hub.js';
import type { OarStreamStore } from '../../services/oar/oar-stream-store.js';
import { taskDefaultModel, workerRunModel } from '../../services/oar/oar-worker-dispatch.js';
import {
  stoppedChiefModel,
  stoppedWorkerSessionModel,
} from '../../services/providers/model-pick.js';
import { getModelSources } from '../../services/providers/providers.js';
import {
  coordinatorProfile,
  type TeamRoutingSnapshot,
} from '../../services/providers/routing-rules.js';
import type { BuildDeps } from '../../services/tasks/builds.js';
import { isEndedOarSessionStatus } from '../../services/tasks/queued-send.js';
import { readOarStreamTail } from '../../services/tasks/todo-read.js';
import { getTodo } from '../../services/tasks/todos.js';
import { assertTodoWritable } from '../../state/projects/project-writable.js';
import { saveTaskModel, saveThreadModel, type TodoRow } from './conversation-model-store.js';

type ThreadRow = typeof chiefThread.$inferSelect;

function refOf(
  profile: { provider: string | null; modelId: string | null } | null,
): ModelRef | null {
  return profile?.provider == null || profile.modelId == null
    ? null
    : { provider: profile.provider, modelId: profile.modelId };
}

function sameModel(a: ModelRef | null, b: ModelRef | null): boolean {
  return a?.provider === b?.provider && a?.modelId === b?.modelId;
}

export function requireOfferedModel(db: Db, teamId: string, model: TopModel): void {
  const offered = getModelSources({ db }, teamId).sources.some(
    (source) =>
      (source.provider ?? source.runtime) === model.provider &&
      source.runnable === true &&
      source.auth?.state !== 'not-logged-in' &&
      source.models.some(
        (m) => m.id === model.modelId && m.liveness !== 'dead' && m.updateRequired === undefined,
      ),
  );
  if (!offered) {
    throw new HttpError(
      400,
      `model ${model.provider}/${model.modelId} is not offered by a connected model source`,
    );
  }
}

function usageModelOf(payload: unknown): ModelRef | null {
  if (typeof payload !== 'object' || payload === null || Array.isArray(payload)) return null;
  const raw = (payload as Record<string, unknown>).model;
  if (typeof raw !== 'string' || raw === '') return null;
  const slash = raw.indexOf('/');
  if (slash > 0 && slash < raw.length - 1) {
    return { provider: raw.slice(0, slash), modelId: raw.slice(slash + 1) };
  }
  const provider = (payload as Record<string, unknown>).provider;
  return typeof provider === 'string' && provider !== '' ? { provider, modelId: raw } : null;
}

function runningModel(
  db: Db,
  buildId: string,
  kind: 'chief' | null,
  deps: Pick<{ db: Db; homeDir?: string | null; streamsDir?: string | null }, 'db'> & {
    homeDir?: string | null;
    streamsDir?: string | null;
  } = { db },
  snapshot?: TeamRoutingSnapshot,
): ModelRef | null {
  if (kind === 'chief') {
    const thread = db.select().from(chiefThread).where(eq(chiefThread.id, buildId)).get();
    if (thread?.activeRun == null) return null;
    // In-server Coordinator usage rows are mirrored per turn, but only after a model
    // call finishes. While the first call is still open the current routed model is
    // the honest best resolution available in durable state.
    return refOf(coordinatorProfile(db, thread.teamId, thread.projectId, thread.id, snapshot));
  }
  const row = db
    .select()
    .from(session)
    .where(and(eq(session.id, buildId), eq(session.kind, 'worker')))
    .get();
  if (row === undefined || (row.status !== 'opening' && row.status !== 'active')) return null;
  const tail = readOarStreamTail(deps, row.id);
  for (let index = tail.length - 1; index >= 0; index -= 1) {
    const record = tail[index];
    if (record?.kind === 'usage') {
      const model = usageModelOf(record.payload);
      if (model !== null) return model;
    }
    if (
      record?.kind === 'lifecycle' &&
      typeof record.payload === 'object' &&
      record.payload !== null &&
      !Array.isArray(record.payload) &&
      (record.payload as Record<string, unknown>).event === 'model'
    ) {
      const model = usageModelOf(record.payload);
      if (model !== null) return model;
    }
  }
  return null;
}

function requireThread(deps: { db: Db }, teamId: string, threadId: string): ThreadRow {
  const row = deps.db.select().from(chiefThread).where(eq(chiefThread.id, threadId)).get();
  if (row === undefined || row.teamId !== teamId || isChiefSideThreadId(row.id)) {
    throw notFound(`chief thread ${threadId}`);
  }
  return row;
}

export function threadModel(
  db: Db,
  teamId: string,
  thread: ThreadRow,
  snapshot?: TeamRoutingSnapshot,
): ConversationModel {
  const next = refOf(coordinatorProfile(db, teamId, thread.projectId, thread.id, snapshot));
  const running = runningModel(db, thread.id, 'chief', { db }, snapshot);
  return {
    choice: thread.modelChoice ?? null,
    next,
    projectDefault: refOf(coordinatorProfile(db, teamId, thread.projectId, null, snapshot)),
    fromNextTurn: running !== null && next !== null && !sameModel(running, next),
    out: stoppedChiefModel(db, teamId, thread.id),
  };
}

function validateThreadModel(
  deps: Pick<ChiefDeps, 'db'>,
  teamId: string,
  threadId: string,
  model: TopModel | null,
): ThreadRow {
  const thread = requireThread(deps, teamId, threadId);
  requireWritableThread(deps.db, thread);
  if (model !== null) requireOfferedModel(deps.db, teamId, model);
  return thread;
}

export function setThreadModel(
  deps: ChiefDeps,
  teamId: string,
  threadId: string,
  model: TopModel | null,
): ConversationModel {
  const thread = validateThreadModel(deps, teamId, threadId, model);
  const before = refOf(coordinatorProfile(deps.db, teamId, thread.projectId, threadId));
  const changed = coordinatorModelChanging(threadId);
  saveThreadModel(deps.db, threadId, model);
  changed();
  const after = refOf(coordinatorProfile(deps.db, teamId, thread.projectId, threadId));
  installMissingCoordinatorRuntime(deps, teamId, after?.provider);
  const idle = thread.activeRun === null;
  if (idle && before?.provider !== after?.provider) {
    deps.db.update(chiefThread).set({ sessionId: '' }).where(eq(chiefThread.id, threadId)).run();
  }
  deps.hub.publish(teamId, () => ({ type: 'chief.updated' }));
  return threadModel(deps.db, teamId, requireThread(deps, teamId, threadId));
}

function requireTask(db: Db, teamId: string, todoId: string): TodoRow {
  const row = db
    .select()
    .from(todo)
    .where(and(eq(todo.id, todoId), eq(todo.teamId, teamId)))
    .get();
  if (row === undefined) throw notFound(`todo ${todoId}`);
  return row;
}

export function taskModel(db: Db, teamId: string, todoId: string): ConversationModel {
  const row = requireTask(db, teamId, todoId);
  const projectDefault = refOf(taskDefaultModel(db, teamId));
  const next = refOf(row.routeOverride?.model ?? null) ?? projectDefault;
  const running =
    row.latestBuildId === null ? null : runningModel(db, row.latestBuildId, null, { db });
  const out =
    row.latestBuildId === null
      ? null
      : stoppedWorkerSessionModel(db, teamId, row.latestBuildId, next);
  return {
    choice: row.routeOverride?.model ?? null,
    next,
    projectDefault,
    fromNextTurn: running !== null && next !== null && !sameModel(running, next),
    out,
  };
}

export function setTaskModel(
  deps: BuildDeps,
  teamId: string,
  todoId: string,
  model: TopModel | null,
): ConversationModel {
  const row = requireTask(deps.db, teamId, todoId);
  assertTodoWritable(deps.db, row);
  if (model !== null) requireOfferedModel(deps.db, teamId, model);
  saveTaskModel(deps.db, row, model);
  const record = getTodo(deps, todoId);
  if (record !== null) deps.hub.publishTodoDoc(teamId, record);
  return taskModel(deps.db, teamId, todoId);
}

function parseSessionModelRef(raw: string | undefined, runtime: string): ModelRef | null {
  if (typeof raw !== 'string' || raw.trim() === '') return null;
  const trimmed = raw.trim();
  if (runtime === 'acp') {
    const parsed = parseAcpWireModel(trimmed);
    if (parsed !== null) {
      return {
        provider: acpProviderId(parsed.agentId),
        modelId: parsed.modelId ?? 'default',
      };
    }
  }
  const slash = trimmed.indexOf('/');
  if (slash > 0 && slash < trimmed.length - 1) {
    return { provider: trimmed.slice(0, slash), modelId: trimmed.slice(slash + 1) };
  }
  const provider = runtime === 'claude' ? 'claude-code' : runtime;
  return { provider, modelId: trimmed };
}

function requireWorkerSession(db: Db, teamId: string, sessionId: string) {
  const row = db
    .select()
    .from(session)
    .where(and(eq(session.id, sessionId), eq(session.teamId, teamId)))
    .get();
  if (row === undefined || row.kind !== 'worker') throw notFound(`OAR session ${sessionId}`);
  return row;
}

function linkedTodoForSession(db: Db, teamId: string, sessionId: string): TodoRow | undefined {
  return db
    .select()
    .from(todo)
    .where(and(eq(todo.latestBuildId, sessionId), eq(todo.teamId, teamId)))
    .get();
}

export function syncWorkerSessionModel(
  deps: { db: Db; store: OarStreamStore; machineHub?: MachineWakeHub | undefined },
  input: {
    teamId: string;
    sessionId: string;
    choice: TopModel | null;
  },
): { rateLimited: boolean; modelChanged: boolean } {
  const row = deps.db
    .select({
      id: session.id,
      status: session.status,
      runtime: session.runtime,
      machineId: session.machineId,
      runEpoch: session.runEpoch,
    })
    .from(session)
    .where(and(eq(session.id, input.sessionId), eq(session.teamId, input.teamId)))
    .get();
  if (row === undefined) return { rateLimited: false, modelChanged: false };
  const meta = deps.store.readSessionMetadata(input.sessionId);
  const next = workerRunModel(deps.db, input.teamId, row.runtime, input.choice, meta?.model);
  const rateLimited = row.status === 'rate_limited';
  const ended = isEndedOarSessionStatus(row.status);
  const modelChanged =
    next.runtime !== row.runtime ||
    next.model !== meta?.model ||
    (input.choice !== null &&
      (meta?.modelChoice?.provider !== input.choice.provider ||
        meta?.modelChoice?.modelId !== input.choice.modelId ||
        (meta?.modelChoice?.serviceTier ?? null) !== (input.choice.serviceTier ?? null)));
  const nextServiceTier = input.choice?.serviceTier ?? undefined;
  deps.store.writeSessionMetadata(input.sessionId, {
    ...(meta ?? {}),
    model: next.model,
    modelChoice: input.choice,
    serviceTier: nextServiceTier,
    fastMode: nextServiceTier !== undefined ? isFastModeServiceTier(nextServiceTier) : undefined,
    pendingModelSwitchEpoch: ended || rateLimited ? undefined : row.runEpoch,
    accountId: undefined,
  });
  if (row.status === 'warm_idle' && row.machineId !== null) {
    deps.machineHub?.sendToMachine(
      row.machineId,
      machineOarWorkerDisposeEventSchema.parse({
        type: 'oar.worker.dispose',
        sessionId: row.id,
        runEpoch: row.runEpoch,
      }),
    );
  }
  return { rateLimited, modelChanged };
}

export function workerSessionModel(
  db: Db,
  teamId: string,
  sessionId: string,
  store: OarStreamStore,
): ConversationModel {
  const row = requireWorkerSession(db, teamId, sessionId);
  const linked = linkedTodoForSession(db, teamId, sessionId);
  if (linked !== undefined) {
    return taskModel(db, teamId, linked.id);
  }
  const meta = store.readSessionMetadata(sessionId);
  const projectDefault = refOf(taskDefaultModel(db, teamId));
  const choice = meta?.modelChoice ?? null;
  const next =
    meta?.modelChoice === undefined
      ? (parseSessionModelRef(meta?.model, row.runtime) ?? projectDefault)
      : (refOf(choice) ?? projectDefault);
  const running = runningModel(db, sessionId, null, { db });
  return {
    choice,
    next,
    projectDefault,
    fromNextTurn: running !== null && next !== null && !sameModel(running, next),
    out: stoppedWorkerSessionModel(db, teamId, sessionId, next),
  };
}

export function setWorkerSessionModel(
  deps: BuildDeps & { store: OarStreamStore; machineHub?: MachineWakeHub | undefined },
  teamId: string,
  sessionId: string,
  model: TopModel | null,
): { model: ConversationModel; handOff: boolean } {
  requireWorkerSession(deps.db, teamId, sessionId);
  const linked = linkedTodoForSession(deps.db, teamId, sessionId);
  if (linked !== undefined) {
    const result = setTaskModel(deps, teamId, linked.id, model);
    const synced = syncWorkerSessionModel(deps, { teamId, sessionId, choice: model });
    return { model: result, handOff: synced.rateLimited && synced.modelChanged };
  }
  if (model !== null) requireOfferedModel(deps.db, teamId, model);
  const synced = syncWorkerSessionModel(deps, { teamId, sessionId, choice: model });
  return {
    model: workerSessionModel(deps.db, teamId, sessionId, deps.store),
    handOff: synced.rateLimited && synced.modelChanged,
  };
}
