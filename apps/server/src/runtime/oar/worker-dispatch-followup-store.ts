import {
  ASK_USER_QUESTION_KIND,
  buildQuestionAnswerRecordPayload,
  type InputOrigin,
  isMainCatchUpClientMessageId,
  LIVE_OR_WARM_OAR_SESSION_STATUSES,
  machineOarWorkerDisposeEventSchema,
  type OarWorkerShipSpec,
  type QuestionAnswerRecordPayload,
  type StreamRecord,
  SYSTEM_INPUT,
  shipClientMessageId,
} from '@cairn/shared';
import { and, asc, eq, inArray, sql } from 'drizzle-orm';
import type { Db } from '../../db/client.js';
import {
  chiefMessage,
  type FollowupState,
  message,
  oarSessionFollowup,
  PENDING_FOLLOWUP_STATES,
} from '../../db/schema.js';
import { newRecordId, nowMs } from '../../lib/ids.js';
import {
  QUESTION_ANSWER_FOLLOWUP_PREFIX,
  QUESTION_CANCEL_FOLLOWUP_PREFIX,
} from './oar-card-markers.js';
import type { OarSessionStreamMetadata, OarStreamStore } from './oar-stream-store.js';
import { StreamSequenceConflictError, StreamSequenceGapError } from './oar-stream-store.js';
import type { OarWorkerDispatchDeps } from './oar-worker-dispatch-deps.js';

import type { SessionRow } from './worker-dispatch-runner-selection.js';

const _SETTLED_OAR_INPUT_STATUSES: readonly string[] = [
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
  origin?: InputOrigin | undefined;
  interrupt?: boolean | undefined;
  sentAt: number;
  outcome?: 'landed' | 'queued' | 'rejected';
  confirmedAt?: number;
};

const pendingOarInputs = new Map<string, PendingOarInput>();
const OAR_INPUT_DELIVERY_TIMEOUT_MS = 10_000;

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
  options?: { minAgeMs?: number },
): PendingOarInput[] {
  const minAgeMs = options?.minAgeMs ?? OAR_INPUT_DELIVERY_TIMEOUT_MS;
  const out: PendingOarInput[] = [];
  for (const item of pendingOarInputs.values()) {
    if (item.machineId !== machineId) continue;
    if (item.confirmedAt !== undefined) continue;
    if (now - item.sentAt < minAgeMs) continue;
    out.push(item);
  }
  return out;
}

export type FollowupRow = {
  id: string;
  sessionId: string;
  teamId: string;
  machineId: string;
  clientMessageId: string;
  text: string;
  origin: string | null;
  state: FollowupState;
  targetEpoch: number | null;
  userRecordEmitted: number;
  failureStreak: number;
  failureCause: string | null;
  createdAt: number;
  updatedAt: number;
};

export const LIVE_OAR_INPUT_STATUSES = LIVE_OR_WARM_OAR_SESSION_STATUSES;
export type LiveOarInputStatus = (typeof LIVE_OAR_INPUT_STATUSES)[number];

const SETTLED_OAR_FOLLOWUP_STATUSES = new Set<string>([
  'completed',
  'failed',
  'disposed',
  'parked_offline',
  'rate_limited',
  'aborted',
  'interrupted',
]);

export function isLiveOarInputStatus(status: string): status is LiveOarInputStatus {
  return (LIVE_OR_WARM_OAR_SESSION_STATUSES as readonly string[]).includes(status);
}

export function isSettledOarFollowupStatus(status: string): boolean {
  return SETTLED_OAR_FOLLOWUP_STATUSES.has(status);
}

export function isStoppingOarStatus(status: string): boolean {
  return status === 'stopping';
}

export function pendingShipForFollowup(
  deps: Pick<OarWorkerDispatchDeps, 'store'>,
  sessionId: string,
  clientMessageId: string,
): { shipId: string } | null {
  const pendingShip = deps.store.readSessionMetadata(sessionId)?.pendingShip;
  return pendingShip != null && clientMessageId === shipClientMessageId(pendingShip.shipId)
    ? pendingShip
    : null;
}

export function shipSpecForClientMessage(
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

export function shipFollowupOwningEpoch(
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

export function markProvenResumingFollowupsDelivered(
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

export function resolveFollowupEpochRestartInTransaction(
  deps: Pick<OarWorkerDispatchDeps, 'db' | 'store'>,
  input: { sessionId: string; fromEpoch: number; nextEpoch: number },
): OarFollowupEpochRestart | undefined {
  markProvenResumingFollowupsDelivered(deps, input.sessionId, input.fromEpoch);
  const restart = selectFollowupEpochRestart(deps, input.sessionId, input.fromEpoch);
  retargetFollowupsForEpochRestart(deps.db, { ...input, restart });
  return restart;
}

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

export function disposeWarmIdleForShip(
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

export async function appendServerOarRecords(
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

export function getFollowup(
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

export function insertFollowup(
  db: Db,
  input: {
    sessionId: string;
    teamId: string;
    machineId: string;
    clientMessageId: string;
    text: string;
    origin?: string | null;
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
    origin: input.origin ?? null,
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
      origin: row.origin,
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

export function updateFollowup(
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
        inArray(oarSessionFollowup.state, [...PENDING_FOLLOWUP_STATES]),
      ),
    )
    .run();
  return result.changes;
}

export function listPendingFollowupsForSession(db: Db, sessionId: string): FollowupRow[] {
  return db
    .select()
    .from(oarSessionFollowup)
    .where(
      and(
        eq(oarSessionFollowup.sessionId, sessionId),
        inArray(oarSessionFollowup.state, [...PENDING_FOLLOWUP_STATES]),
      ),
    )
    .orderBy(asc(oarSessionFollowup.createdAt), asc(sql`rowid`))
    .all() as FollowupRow[];
}

const QUESTION_FOLLOWUP_PREFIXES = [
  QUESTION_ANSWER_FOLLOWUP_PREFIX,
  QUESTION_CANCEL_FOLLOWUP_PREFIX,
] as const;

export function isQuestionOutcomeClientMessageId(clientMessageId: string): boolean {
  return QUESTION_FOLLOWUP_PREFIXES.some((prefix) => clientMessageId.startsWith(prefix));
}

export function hasPendingQuestionFollowup(db: Db, sessionId: string): boolean {
  return listPendingFollowupsForSession(db, sessionId).some((row) =>
    isQuestionOutcomeClientMessageId(row.clientMessageId),
  );
}

export function listFollowupsWaitingTheirTurn(db: Db, sessionId: string): FollowupRow[] {
  return listPendingFollowupsForSession(db, sessionId).filter((row) => row.state === 'queued_turn');
}

/** Owner-typed words no turn has taken yet; they enter the conversation when one does. */
function ownerWordsNotSent(row: FollowupRow): boolean {
  return (
    row.state === 'queued_offline' &&
    row.targetEpoch === null &&
    row.userRecordEmitted !== 1 &&
    row.origin === 'user' &&
    !isQuestionOutcomeClientMessageId(row.clientMessageId)
  );
}

export function listFollowupsNotSent(db: Db, sessionId: string): FollowupRow[] {
  return listPendingFollowupsForSession(db, sessionId).filter(
    (row) => row.state === 'queued_turn' || ownerWordsNotSent(row),
  );
}

export function followupWaits(
  db: Db,
  sessionId: string,
  clientMessageId: string,
): { queued?: true } {
  return getFollowup(db, sessionId, clientMessageId)?.state === 'queued_offline'
    ? { queued: true }
    : {};
}

export interface FollowupDrainOptions {
  resendInFlight?: boolean;
  reopenTodo?: boolean;
  allowTerminalRetry?: boolean;
  interruptWith?: string | undefined;
}

export function turnIsOver(status: string): boolean {
  return status === 'warm_idle' || isSettledOarFollowupStatus(status);
}

export function recordOwnerInput(
  deps: Pick<OarWorkerDispatchDeps, 'store'>,
  sessionId: string,
  text: string,
): void {
  const meta = deps.store.readSessionMetadata(sessionId);
  const ownerInputs = [...(meta?.ownerInputs ?? []), { text, at: nowMs() }].slice(-100);
  deps.store.writeSessionMetadata(sessionId, { ...(meta ?? {}), ownerInputs });
}

export function releaseQueuedFollowup(
  deps: Pick<OarWorkerDispatchDeps, 'db' | 'hub' | 'store'>,
  teamId: string,
  followup: FollowupRow,
): void {
  recordOwnerInput(deps, followup.sessionId, followup.text);
  updateFollowup(deps.db, followup.id, { state: 'queued_offline', targetEpoch: null });
  deps.hub?.publish?.(teamId, () => ({ type: 'session.updated' }));
}

export function withdrawQueuedFollowup(
  db: Db,
  sessionId: string,
  clientMessageId: string,
): boolean {
  const waiting = listFollowupsNotSent(db, sessionId).find(
    (row) => row.clientMessageId === clientMessageId,
  );
  if (waiting === undefined) return false;
  return (
    db.delete(oarSessionFollowup).where(eq(oarSessionFollowup.id, waiting.id)).run().changes > 0
  );
}

export function listQueuedFollowupsForMachine(db: Db, machineId: string): FollowupRow[] {
  return db
    .select()
    .from(oarSessionFollowup)
    .where(
      and(
        eq(oarSessionFollowup.machineId, machineId),
        inArray(oarSessionFollowup.state, [...PENDING_FOLLOWUP_STATES]),
      ),
    )
    .orderBy(asc(oarSessionFollowup.createdAt), asc(sql`rowid`))
    .all() as FollowupRow[];
}

export function markFollowupDelivered(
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

export function markOarFollowupsDeliveredForEpoch(db: Db, sessionId: string, epoch: number): void {
  for (const row of listPendingFollowupsForSession(db, sessionId)) {
    if (row.state === 'resuming' && row.targetEpoch === epoch) {
      updateFollowup(db, row.id, { state: 'delivered', userRecordEmitted: 1 });
    }
  }
}

export function epochHasRecords(
  store: OarStreamStore,
  sessionId: string,
  runEpoch: number,
): boolean {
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

export function epochEndedAtTurnBoundary(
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

export function epochHasExecutionEvidence(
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

function isCoordinatorFollowup(
  db: Db | undefined,
  sessionId: string,
  followup: FollowupRow,
): boolean {
  if (followup.origin === 'coordinator') return true;
  if (followup.origin === 'user' || followup.origin === 'system') return false;
  if (
    followup.clientMessageId?.startsWith('steer-followup-') ||
    followup.clientMessageId?.startsWith('ship-')
  ) {
    return true;
  }
  if (!db || !followup.clientMessageId) return false;
  const row = db
    .select({ origin: message.origin })
    .from(message)
    .where(
      and(
        eq(message.conversationId, sessionId),
        eq(message.clientMessageId, followup.clientMessageId),
      ),
    )
    .get();
  return row?.origin === 'synthetic' || row?.origin === 'task-prompt';
}

export function resolveFollowupInputOrigin(
  db: Db | undefined,
  sessionId: string,
  followup: FollowupRow,
): InputOrigin {
  if (
    followup.clientMessageId !== undefined &&
    isMainCatchUpClientMessageId(followup.clientMessageId)
  ) {
    return SYSTEM_INPUT.mainCatchUp;
  }
  if (followup.origin === 'system' || followup.clientMessageId?.startsWith('schedule-')) {
    return { kind: 'automation', source: 'schedule' };
  }
  if (isCoordinatorFollowup(db, sessionId, followup)) {
    return { kind: 'user', source: 'coordinator' };
  }
  return { kind: 'user', source: 'owner' };
}

function questionAnswerPayloadForClientMessage(
  db: Db | undefined,
  clientMessageId: string | null | undefined,
): QuestionAnswerRecordPayload | null {
  if (!db || !clientMessageId?.startsWith(QUESTION_ANSWER_FOLLOWUP_PREFIX)) {
    return null;
  }
  const requestId = clientMessageId.slice(QUESTION_ANSWER_FOLLOWUP_PREFIX.length).trim();
  if (!requestId) return null;
  const row = db
    .select({ content: chiefMessage.content })
    .from(chiefMessage)
    .where(eq(chiefMessage.id, requestId))
    .get();
  if (!row || typeof row.content !== 'string') return null;
  try {
    const parsed = JSON.parse(row.content) as {
      kind?: unknown;
      questions?: unknown;
      answers?: unknown;
      origin?: { kind?: unknown } | null;
    };
    if (parsed.kind !== ASK_USER_QUESTION_KIND || !Array.isArray(parsed.questions)) return null;
    const source = parsed.origin?.kind === 'coordinator' ? 'coordinator' : 'worker';
    return buildQuestionAnswerRecordPayload(
      {
        questions: parsed.questions as Array<{ header: string; question: string }>,
        answers: Array.isArray(parsed.answers)
          ? (parsed.answers as Array<{
              text?: string;
              choices?: string[];
              attachments?: string[];
            }>)
          : null,
      },
      requestId,
      source,
    );
  } catch {
    return null;
  }
}

export function enrichLegacyUserRecordOrigin(
  db: Db,
  sessionId: string,
  payload: Record<string, unknown>,
): Record<string, unknown> {
  const clientMessageId =
    typeof payload.clientMessageId === 'string' && payload.clientMessageId.trim() !== ''
      ? payload.clientMessageId
      : null;
  const questionAnswer =
    payload.questionAnswer !== undefined
      ? null
      : questionAnswerPayloadForClientMessage(db, clientMessageId);
  const withQa = questionAnswer !== null ? { ...payload, questionAnswer } : payload;
  if (withQa.origin !== undefined) return withQa;
  if (clientMessageId === null) return withQa;
  if (questionAnswer !== null) {
    return { ...withQa, origin: { kind: 'user', source: 'owner' } };
  }
  const followup = getFollowup(db, sessionId, clientMessageId);
  if (followup !== undefined) {
    return { ...withQa, origin: resolveFollowupInputOrigin(db, sessionId, followup) };
  }
  if (isMainCatchUpClientMessageId(clientMessageId)) {
    return { ...withQa, origin: SYSTEM_INPUT.mainCatchUp };
  }
  if (clientMessageId.startsWith('schedule-')) {
    return { ...withQa, origin: { kind: 'automation', source: 'schedule' } };
  }
  if (clientMessageId.startsWith('steer-followup-') || clientMessageId.startsWith('ship-')) {
    return { ...withQa, origin: { kind: 'user', source: 'coordinator' } };
  }
  return withQa;
}

function followupUserRecordBatch(
  db: Db | undefined,
  followup: FollowupRow,
  coordinatorOrigin: boolean,
) {
  const questionAnswer = questionAnswerPayloadForClientMessage(db, followup.clientMessageId);
  const origin =
    followup.clientMessageId !== undefined && isMainCatchUpClientMessageId(followup.clientMessageId)
      ? SYSTEM_INPUT.mainCatchUp
      : followup.origin === 'system' || followup.clientMessageId?.startsWith('schedule-')
        ? ('system' as const)
        : coordinatorOrigin
          ? ('coordinator' as const)
          : ('user' as const);
  return [
    {
      kind: 'user' as const,
      payload: {
        text: followup.text,
        ...(followup.clientMessageId ? { clientMessageId: followup.clientMessageId } : {}),
        origin,
        ...(questionAnswer !== null ? { questionAnswer } : {}),
      },
    },
  ];
}

export async function appendFollowupUserRecord(
  deps: Pick<OarWorkerDispatchDeps, 'store'> & Partial<Pick<OarWorkerDispatchDeps, 'db'>>,
  row: SessionRow,
  followup: FollowupRow,
): Promise<void> {
  if (followupUserRecordExists(deps.store, row.id, followup.clientMessageId)) return;
  const coordinatorOrigin = isCoordinatorFollowup(deps.db, row.id, followup);
  await appendServerOarRecords(deps.store, {
    sessionId: row.id,
    runEpoch: row.runEpoch,
    records: followupUserRecordBatch(deps.db, followup, coordinatorOrigin),
  });
}

/** Marks the row first: from here on the message can no longer be withdrawn. */
export async function recordFollowupInConversation(
  deps: Pick<OarWorkerDispatchDeps, 'db' | 'store'>,
  row: SessionRow,
  followup: FollowupRow,
): Promise<void> {
  updateFollowup(deps.db, followup.id, { userRecordEmitted: 1 });
  try {
    await appendFollowupUserRecord(deps, row, followup);
  } catch (error) {
    updateFollowup(deps.db, followup.id, { userRecordEmitted: 0 });
    throw error;
  }
}

function appendFollowupUserRecordToSupersededEpochSync(
  deps: Pick<OarWorkerDispatchDeps, 'store'> & Partial<Pick<OarWorkerDispatchDeps, 'db'>>,
  input: { sessionId: string; runEpoch: number },
  followup: FollowupRow,
): void {
  if (followupUserRecordExists(deps.store, input.sessionId, followup.clientMessageId)) return;
  const coordinatorOrigin = isCoordinatorFollowup(deps.db, input.sessionId, followup);
  appendServerOarRecordsToSupersededEpochSync(deps.store, {
    sessionId: input.sessionId,
    runEpoch: input.runEpoch,
    records: followupUserRecordBatch(deps.db, followup, coordinatorOrigin),
  });
}

export async function queueFollowupOffline(
  deps: OarWorkerDispatchDeps,
  row: SessionRow,
  followup: FollowupRow,
): Promise<{ ok: true; queued: true }> {
  updateFollowup(deps.db, followup.id, { state: 'queued_offline', targetEpoch: null });
  const waiting = getFollowup(deps.db, row.id, followup.clientMessageId);
  if (
    waiting !== undefined &&
    waiting.userRecordEmitted !== 1 &&
    !ownerWordsNotSent(waiting) &&
    isSettledOarFollowupStatus(row.status)
  ) {
    await recordFollowupInConversation(deps, row, waiting);
  }
  deps.hub?.publish?.(row.teamId, () => ({ type: 'session.updated' }));
  return { ok: true, queued: true };
}
