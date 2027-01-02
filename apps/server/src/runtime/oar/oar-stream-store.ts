import {
  chmodSync,
  closeSync,
  existsSync,
  fdatasyncSync,
  mkdirSync,
  openSync,
  writeFileSync,
} from 'node:fs';
import { join } from 'node:path';
import {
  foldsStreamTokenUsageForRole,
  isNonSubagentWorkspaceRole,
  streamViewKindForRole,
} from '@cairn/oar-runtime';
import {
  CLIENT_ERROR_CODES,
  DEFAULT_CHECKPOINT_EVERY_RECORDS,
  EMPTY_STREAM_SUMMARY,
  FOLDED_PAGE,
  type FoldedRecord,
  foldedPageStart,
  foldRecords,
  foldStreamSummary,
  foldStreamViewCheckpointRecord,
  type OarSessionKind,
  type RecordStream,
  redactSecrets,
  STREAM_RECORD_FORMAT_VERSION,
  type StreamAppendRequest,
  type StreamFileRecord,
  type StreamReadRequest,
  type StreamReadResponse,
  type StreamRecord,
  type StreamServerEvent,
  type StreamSummary,
  type StreamViewCheckpoint,
  type StreamViewCheckpointState,
  snapshotStreamViewCheckpointState,
  streamAppendRequestSchema,
  streamAppendResponseSchema,
  streamReadRequestSchema,
  streamWriteCheckpointRequestSchema,
} from '@cairn/shared';
import { and, desc, eq } from 'drizzle-orm';
import { upsertTokenUsageWithCost } from '../../accounts/providers/token-usage-cost.js';
import { recordWorkerUsageMinute } from '../../accounts/providers/worker-usage-minutes.js';
import { session, streamCheckpoint } from '../../db/schema.js';
import type { Db } from '../../db/types.js';
import { HttpError } from '../../lib/errors.js';
import { newRecordId, nowMs } from '../../lib/ids.js';
import {
  readCachedOarSessionMetadata,
  seedOarSessionMetadataCache,
} from './oar-session-meta-cache.js';
import { OarStreamCache } from './oar-stream-cache.js';
import {
  consumeWorkerUsageRecord,
  fingerprintFrame,
  oarStreamPath,
  redactStreamRecordPayload,
} from './oar-stream-file-io.js';
import {
  foldProviderFailureRecord,
  resolveProviderFailurePayload,
} from './oar-stream-provider-failure.js';
import {
  admitOarSessionWrite,
  type CreateOarSessionIfAbsentInput,
  type CreateOarSessionInput,
  frameKeyOf,
  type ListOarSessionsInput,
  OAR_OPENING_TIMEOUT_MS,
  type OarSessionListener,
  type OarSessionStreamMetadata,
  type OarStreamAppendResult,
  type OpeningSessionFailureReason,
  type ReconciledOpeningSession,
  type ReconcileOpeningSessionsInput,
  type SessionRow,
  StreamSequenceConflictError,
  StreamSequenceGapError,
  type UpdateOarSessionStatusInput,
  type WorkerTokenCounts,
  type WriteStreamCheckpointInput,
} from './oar-stream-store-types.js';
import { writeSessionStatus } from './session-writers.js';

export {
  admitOarSessionWrite,
  type CreateOarSessionIfAbsentInput,
  type CreateOarSessionInput,
  type ListOarSessionsInput,
  OAR_OPENING_TIMEOUT_MS,
  type OarSessionListener,
  type OarSessionStreamMetadata,
  type OarStreamAppendResult,
  oarStreamPath,
  type ReconciledOpeningSession,
  type ReconcileOpeningSessionsInput,
  StreamSequenceConflictError,
  StreamSequenceGapError,
  type UpdateOarSessionStatusInput,
  type WriteStreamCheckpointInput,
};

export class OarStreamStore implements RecordStream {
  private readonly listeners = new Map<string, Set<OarSessionListener>>();
  private readonly cache: OarStreamCache;
  constructor(
    private readonly deps: {
      db: Db;
      streamsDir: string;
      now?: () => number;
      newId?: () => string;
      openingTimeoutMs?: number;
      maxCachedSessions?: number;
      maxCachedRecords?: number;
    },
  ) {
    mkdirSync(deps.streamsDir, { recursive: true, mode: 0o700 });
    chmodSync(deps.streamsDir, 0o700);
    this.cache = new OarStreamCache(deps.streamsDir, deps);
  }
  cacheStats() {
    return this.cache.cacheStats();
  }
  streamsDir(): string {
    return this.deps.streamsDir;
  }
  subscribe(sessionId: string, listener: OarSessionListener): () => void {
    let listeners = this.listeners.get(sessionId);
    if (listeners === undefined) {
      listeners = new Set();
      this.listeners.set(sessionId, listeners);
    }
    listeners.add(listener);
    return () => {
      listeners?.delete(listener);
      if (listeners?.size === 0) this.listeners.delete(sessionId);
    };
  }

  subscriberCount(sessionId: string): number {
    return this.listeners.get(sessionId)?.size ?? 0;
  }

  private publish(sessionId: string, event: StreamServerEvent): void {
    for (const listener of this.listeners.get(sessionId) ?? []) listener(event);
  }

  async createSession(input: CreateOarSessionInput): Promise<SessionRow> {
    return (await this.createSessionIfAbsent(input)).session;
  }

  async createSessionIfAbsent(
    input: CreateOarSessionIfAbsentInput,
  ): Promise<{ session: SessionRow; created: boolean }> {
    if (input.dispatchClientMessageId !== undefined) {
      const existing = this.sessionByDispatchClientMessageId(
        input.teamId,
        input.kind,
        input.dispatchClientMessageId,
      );
      if (existing !== undefined) return { session: existing, created: false };
    }
    const checkpointEveryRecords = input.checkpointEveryRecords ?? DEFAULT_CHECKPOINT_EVERY_RECORDS;
    if (!Number.isInteger(checkpointEveryRecords) || checkpointEveryRecords <= 0) {
      throw new Error('checkpointEveryRecords must be a positive integer');
    }
    const now = this.now();
    const row: SessionRow = {
      id: this.newId(),
      teamId: input.teamId,
      kind: input.kind,
      runtime: input.runtime,
      runtimeSessionId: input.runtimeSessionId ?? null,
      machineId: input.machineId ?? null,
      projectId: input.projectId ?? null,
      parentChiefThreadId: input.parentChiefThreadId ?? null,
      parentSessionId: null,
      workspaceMode: null,
      sharedWrite: false,
      queuedAt: null,
      dispatchClientMessageId: input.dispatchClientMessageId ?? null,
      status: 'opening',
      runEpoch: 1,
      nextGlobalSeq: 1,
      epochCursors: {},
      checkpointEveryRecords,
      disposeAfterIdleMs: null,
      dispatchLossCount: 0,
      createdAt: now,
      updatedAt: now,
      closedAt: null,
      ship: null,
      mergeConflict: null,
    };
    const inserted = this.deps.db
      .insert(session)
      .values(row)
      .onConflictDoNothing({
        target: [session.teamId, session.kind, session.dispatchClientMessageId],
      })
      .run();
    if (inserted.changes > 0) return { session: row, created: true };
    if (input.dispatchClientMessageId !== undefined) {
      const existing = this.sessionByDispatchClientMessageId(
        input.teamId,
        input.kind,
        input.dispatchClientMessageId,
      );
      if (existing !== undefined) return { session: existing, created: false };
    }
    throw new Error(`OAR session insert conflict for ${row.id}`);
  }

  sessionByDispatchClientMessageId(
    teamId: string,
    kind: OarSessionKind,
    dispatchClientMessageId: string,
  ): SessionRow | undefined {
    return this.deps.db
      .select()
      .from(session)
      .where(
        and(
          eq(session.teamId, teamId),
          eq(session.kind, kind),
          eq(session.dispatchClientMessageId, dispatchClientMessageId),
        ),
      )
      .get();
  }

  replaceDispatchedSession(replacedId: string, replacementId: string): void {
    const replaced = this.requireSession(replacedId);
    this.deps.db.transaction((tx) => {
      tx.update(session)
        .set({ dispatchClientMessageId: null })
        .where(eq(session.id, replacedId))
        .run();
      tx.update(session)
        .set({ dispatchClientMessageId: replaced.dispatchClientMessageId })
        .where(eq(session.id, replacementId))
        .run();
    });
  }

  async listSessions(input: ListOarSessionsInput): Promise<SessionRow[]> {
    const filters = [eq(session.teamId, input.teamId)];
    if (input.kind !== undefined) filters.push(eq(session.kind, input.kind));
    if (input.status !== undefined) filters.push(eq(session.status, input.status));
    if (input.parentChiefThreadId !== undefined) {
      filters.push(eq(session.parentChiefThreadId, input.parentChiefThreadId));
    }
    return this.deps.db
      .select()
      .from(session)
      .where(and(...filters))
      .orderBy(desc(session.updatedAt), desc(session.id))
      .limit(input.limit ?? 100)
      .all();
  }

  reconcileOpeningSessions(input: ReconcileOpeningSessionsInput): ReconciledOpeningSession[] {
    const filters = [eq(session.kind, input.kind), eq(session.status, 'opening')];
    if (input.teamId !== undefined) filters.push(eq(session.teamId, input.teamId));
    if (input.machineId !== undefined) filters.push(eq(session.machineId, input.machineId));
    const now = this.now();
    const timeoutMs = this.deps.openingTimeoutMs ?? OAR_OPENING_TIMEOUT_MS;
    const reconciled: ReconciledOpeningSession[] = [];
    for (const row of this.deps.db
      .select()
      .from(session)
      .where(and(...filters))
      .all()) {
      // A SIGKILL between the stream append and the DB status update leaves the row `opening`
      // while the JSONL already proves the runner streamed. That task is active, not a
      // dead opening: failing it here would misclassify live work after a server restart.
      if (this.runnerStreamedEpoch(row)) continue;
      // Cold boot / reconnect: a disconnected runner must not fail opening sessions on the
      // first list call. Offline grace + presence reconciliation own that judgment (s25/b02).
      const reason: OpeningSessionFailureReason | null =
        now - row.updatedAt >= timeoutMs ? 'opening_timeout' : null;
      if (reason === null) continue;
      const changed = writeSessionStatus(this.deps.db, {
        sessionId: row.id,
        status: 'failed',
        allowedFromStatuses: ['opening'],
        closedAt: row.closedAt ?? now,
        updatedAt: now,
      });
      if (changed > 0) {
        const meta = this.readSessionMetadata(row.id);
        const message = 'worker did not open before timeout';
        void this.appendServerOwned(
          {
            sessionId: row.id,
            runEpoch: row.runEpoch,
            records: [
              {
                oarSeq: 0,
                at: now,
                kind: 'error',
                payload: {
                  code: 'opening_timeout',
                  event: 'opening_timeout',
                  outcome: 'failed',
                  failure: 'runtime_exited',
                  reason: message,
                  message,
                  ...(row.machineId !== null ? { detail: `machineId=${row.machineId}` } : {}),
                  ...(meta?.model ? { model: meta.model } : {}),
                },
              },
            ],
          },
          { assumeEmpty: true },
        ).catch(() => {});
        reconciled.push({ sessionId: row.id, machineId: row.machineId, reason });
      }
    }
    return reconciled;
  }

  /** Records of an earlier epoch say nothing about whether this one ever started. */
  private runnerStreamedEpoch(row: SessionRow): boolean {
    if (!this.cache.hasDurableRecords(row.id)) return false;
    return (
      row.runEpoch === 1 || this.cache.positionFor(row).runnerCursors[row.runEpoch] !== undefined
    );
  }

  /** The first epoch at or after the session's own that has no record on disk yet. */
  unusedRunEpoch(sessionId: string): number {
    const row = this.requireSession(sessionId);
    const used = Object.keys(this.cache.positionFor(row).cursors).map(Number);
    return Math.max(row.runEpoch, ...used.map((epoch) => epoch + 1));
  }

  /**
   * Server-side epoch allocation for in-process Coordinator sessions: persist the epoch the
   * next run will stream and open the row for it, so every report is admitted against the row
   * the server owns even when the previous run left it disposed.
   */
  setRunEpoch(sessionId: string, runEpoch: number): void {
    this.requireSession(sessionId);
    writeSessionStatus(this.deps.db, {
      sessionId,
      status: 'active',
      closedAt: null,
      updatedAt: this.now(),
      extra: { runEpoch },
    });
  }

  async updateSessionStatus(input: UpdateOarSessionStatusInput): Promise<SessionRow> {
    const row = this.requireSession(input.sessionId);
    const now = this.now();
    // A quota-parked worker always reports `failed` when its turn exits; keep `rate_limited`
    // so the session is not overwritten into a terminal failure.
    const nextStatus =
      row.status === 'rate_limited' && input.status === 'failed' ? 'rate_limited' : input.status;
    const terminal =
      nextStatus === 'completed' ||
      nextStatus === 'failed' ||
      nextStatus === 'disposed' ||
      (isNonSubagentWorkspaceRole(row.kind) && nextStatus === 'interrupted');
    const settledTurn = nextStatus === 'warm_idle' || nextStatus === 'completed';
    writeSessionStatus(this.deps.db, {
      sessionId: input.sessionId,
      status: nextStatus,
      closedAt: terminal ? (row.closedAt ?? now) : input.status === 'active' ? null : row.closedAt,
      updatedAt: now,
      extra: {
        runtimeSessionId: input.runtimeSessionId ?? row.runtimeSessionId,
        ...(settledTurn ? { dispatchLossCount: 0 } : {}),
        ...(terminal ? { queuedAt: null } : {}),
      },
    });
    return this.requireSession(input.sessionId);
  }

  async append(rawInput: StreamAppendRequest): Promise<OarStreamAppendResult> {
    return this.appendInternalSync(rawInput, false);
  }

  /**
   * Appends a server-authored record (owner follow-up echo, follow-up waiting notice) to an
   * epoch the runner has already settled. Runner writes stay refused for closed sessions;
   * this path is the server's own, so only the epoch must still match the row — a record for
   * a superseded epoch would be invisible to the session.
   */
  async appendServerOwned(
    rawInput: StreamAppendRequest,
    options?: { assumeEmpty?: boolean },
  ): Promise<OarStreamAppendResult> {
    return this.appendInternalSync(rawInput, true, options);
  }

  appendServerOwnedSync(rawInput: StreamAppendRequest): OarStreamAppendResult {
    return this.appendInternalSync(rawInput, true);
  }

  appendServerOwnedSupersededSync(rawInput: StreamAppendRequest): OarStreamAppendResult {
    const input = streamAppendRequestSchema.parse(rawInput);
    const row = this.requireSession(input.sessionId);
    if (input.runEpoch >= row.runEpoch) {
      throw new HttpError(
        409,
        `OAR session runEpoch ${input.runEpoch} is not superseded by ${row.runEpoch}`,
        undefined,
        { code: 'epoch_not_superseded' },
      );
    }
    return this.appendInternalSync(rawInput, true, { allowSupersededEpoch: true });
  }

  private appendInternalSync(
    rawInput: StreamAppendRequest,
    serverOwned: boolean,
    options: { assumeEmpty?: boolean; allowSupersededEpoch?: boolean } = {},
  ): OarStreamAppendResult {
    const input = streamAppendRequestSchema.parse(rawInput);
    const row = this.requireSession(input.sessionId);
    if (serverOwned) {
      const superseded = options.allowSupersededEpoch === true && input.runEpoch < row.runEpoch;
      if (input.runEpoch !== row.runEpoch && !superseded) {
        throw new HttpError(
          409,
          `OAR session runEpoch ${input.runEpoch} does not match ${row.runEpoch}`,
          undefined,
          {
            code:
              input.runEpoch < row.runEpoch ? CLIENT_ERROR_CODES.staleRunEpoch : 'future_run_epoch',
          },
        );
      }
    } else {
      admitOarSessionWrite(row, input.runEpoch, {
        allowStopping: true,
      });
    }
    const position = this.cache.positionFor(row, options);
    const key = String(input.runEpoch);
    const sender = serverOwned ? position.cursors : position.runnerCursors;
    let cursor = sender[key] ?? -1;
    let storedSeq = position.cursors[key] ?? -1;
    let nextGlobalSeq = position.maxGlobalSeq + 1;
    let duplicates = 0;
    const expectedBranch = this.readSessionMetadata(input.sessionId)?.workspace?.branch ?? null;
    const accepted: StreamFileRecord[] = [];
    const acceptedFingerprints: Array<[string, string]> = [];
    for (const record of input.records) {
      const redacted = redactStreamRecordPayload(input.sessionId, record.payload, expectedBranch);
      const fingerprint = fingerprintFrame({
        at: record.at,
        kind: record.kind,
        payload: redacted.value,
      });
      const frameKey = frameKeyOf(input.runEpoch, record.oarSeq, serverOwned);
      if (record.oarSeq <= cursor) {
        if (position.fingerprints.get(frameKey) !== fingerprint) {
          throw new StreamSequenceConflictError(
            `stream sequence conflict for session ${input.sessionId} epoch ${input.runEpoch} seq ${record.oarSeq}`,
          );
        }
        duplicates += 1;
        continue;
      }
      if (record.oarSeq !== cursor + 1) {
        throw new StreamSequenceGapError(
          `stream sequence gap for session ${input.sessionId} epoch ${input.runEpoch}: expected ${cursor + 1}, got ${record.oarSeq}`,
          cursor + 1,
          record.oarSeq,
        );
      }
      storedSeq += 1;
      accepted.push({
        v: STREAM_RECORD_FORMAT_VERSION,
        ...(serverOwned ? { serverOwned: true as const } : {}),
        sessionId: input.sessionId,
        runEpoch: input.runEpoch,
        oarSeq: storedSeq,
        globalSeq: nextGlobalSeq,
        at: record.at,
        kind: record.kind,
        payload: redacted.value,
      });
      acceptedFingerprints.push([frameKey, fingerprint]);
      cursor = record.oarSeq;
      nextGlobalSeq += 1;
    }
    if (accepted.length > 0) {
      const path = oarStreamPath(this.deps.streamsDir, input.sessionId);
      const serialized = accepted.map((record) => `${JSON.stringify(record)}\n`).join('');
      const writtenBytes = Buffer.byteLength(serialized, 'utf8');
      // A lazy create leaves the new directory entry unsynced even after fdatasync, so the
      // directory itself must be durable before the first ack or a power loss drops the file.
      const created = !existsSync(path);
      // The runner advances its watermark the moment append returns, so the bytes must reach
      // the disk before this batch is acknowledged: an acked frame is never lost to power loss.
      const fd = openSync(path, 'a', 0o600);
      try {
        writeFileSync(fd, serialized, { encoding: 'utf8' });
        fdatasyncSync(fd);
      } finally {
        closeSync(fd);
      }
      if (created) this.cache.syncStreamsDirectory();
      chmodSync(path, 0o600);
      position.fileFingerprint = this.cache.recordAppended(
        input.sessionId,
        path,
        accepted,
        writtenBytes,
      );
      for (const [frameKey, fingerprint] of acceptedFingerprints) {
        position.fingerprints.set(frameKey, fingerprint);
      }
      position.cursors[key] = storedSeq;
      if (!serverOwned) position.runnerCursors[key] = cursor;
      const prevMaxGlobalSeq = position.maxGlobalSeq;
      position.maxGlobalSeq = accepted[accepted.length - 1]?.globalSeq ?? position.maxGlobalSeq;
      position.syncedGlobalSeq = position.maxGlobalSeq;
      if (foldsStreamTokenUsageForRole(row.kind)) {
        for (const record of accepted) {
          const folded = consumeWorkerUsageRecord(position.workerUsage, record);
          if (folded === null) continue;
          this.upsertWorkerTokenUsage(
            row.id,
            row.teamId,
            folded.model ?? row.runtime,
            folded.tokens,
            record.at,
          );
        }
      }
      const checkpointInterval = row.checkpointEveryRecords;
      const checkpointTargetSeq =
        checkpointInterval > 0
          ? Math.floor(position.maxGlobalSeq / checkpointInterval) * checkpointInterval
          : 0;
      const shouldCheckpoint = checkpointTargetSeq > prevMaxGlobalSeq;
      let autoCheckpointState: StreamViewCheckpointState | null = null;
      const autoViewKind = streamViewKindForRole(row.kind);
      for (const record of accepted) {
        foldProviderFailureRecord(position.providerFailure, record);
        foldStreamViewCheckpointRecord(position.viewFold, record);
        if (shouldCheckpoint && record.globalSeq === checkpointTargetSeq) {
          try {
            autoCheckpointState = snapshotStreamViewCheckpointState(
              position.viewFold,
              autoViewKind,
            );
          } catch {
            // Never abort folding or committed append updates on a checkpoint snapshot failure.
            autoCheckpointState = null;
          }
        }
      }
      writeSessionStatus(this.deps.db, {
        sessionId: input.sessionId,
        status:
          !serverOwned && (row.status === 'opening' || row.status === 'parked_offline')
            ? 'active'
            : row.status,
        updatedAt: this.now(),
        extra: {
          nextGlobalSeq: position.maxGlobalSeq + 1,
          epochCursors: { ...position.runnerCursors },
        },
      });
      this.publish(input.sessionId, {
        type: 'records',
        sessionId: input.sessionId,
        records: accepted,
      });
      if (autoCheckpointState !== null) {
        try {
          const autoCheckpoint = this.persistCheckpoint(row, {
            globalSeq: checkpointTargetSeq,
            viewKind: autoViewKind,
            state: autoCheckpointState,
          });
          this.publish(input.sessionId, {
            type: 'checkpoint',
            sessionId: input.sessionId,
            checkpoint: autoCheckpoint,
          });
        } catch {
          // Auto-checkpoint persistence is isolated from committed records and session state.
        }
      }
    } else if (duplicates > 0 && position.syncedGlobalSeq < position.maxGlobalSeq) {
      // A batch can be complete in the page cache yet still unsynced: the process died after
      // writeFileSync but before fdatasync, or fdatasync threw and the runner replayed it. The
      // duplicate check passes either way, so sync the file before acking these bytes.
      const fd = openSync(oarStreamPath(this.deps.streamsDir, input.sessionId), 'r');
      try {
        fdatasyncSync(fd);
      } finally {
        closeSync(fd);
      }
      position.syncedGlobalSeq = position.maxGlobalSeq;
    }
    return {
      ...streamAppendResponseSchema.parse({
        sessionId: input.sessionId,
        runEpoch: input.runEpoch,
        accepted: accepted.length,
        duplicates,
        lastGlobalSeq: position.maxGlobalSeq,
      }),
      acceptedRecords: accepted,
    };
  }

  private upsertWorkerTokenUsage(
    buildId: string,
    teamId: string,
    model: string,
    tokens: WorkerTokenCounts,
    at: number,
  ): void {
    const accountId = this.readSessionMetadata(buildId)?.accountId?.trim() ?? '';
    upsertTokenUsageWithCost(this.deps.db, {
      buildId,
      teamId,
      model,
      accountId,
      delta: tokens,
    });
    recordWorkerUsageMinute(this.deps.db, {
      sessionId: buildId,
      model,
      accountId,
      at,
      tokens,
      now: this.now(),
    });
  }

  async read(rawInput: StreamReadRequest): Promise<StreamReadResponse> {
    const hasExplicitLimit =
      typeof rawInput === 'object' &&
      rawInput !== null &&
      'limit' in rawInput &&
      rawInput.limit !== undefined;
    const input = streamReadRequestSchema.parse(rawInput);
    this.requireSession(input.sessionId);
    const records = await this.cache.readFileRecordsAsync(input.sessionId);
    let window: FoldedRecord<StreamRecord>[];
    const afterSeq = input.afterSeq;
    const beforeSeq = input.beforeSeq;
    if (afterSeq !== undefined) {
      const start = Math.max(0, afterSeq);
      window = records.slice(start, start + input.limit);
    } else if (input.fold === true) {
      const end =
        beforeSeq !== undefined
          ? Math.max(0, Math.min(records.length, beforeSeq - 1))
          : records.length;
      const turns = beforeSeq === undefined ? FOLDED_PAGE.turnsAtFirst : 1;
      window = foldRecords(records.slice(foldedPageStart(records, end, input.limit, turns), end));
    } else if (!hasExplicitLimit) {
      const end =
        beforeSeq !== undefined
          ? Math.max(0, Math.min(records.length, beforeSeq - 1))
          : records.length;
      const floor = Math.max(0, end - 5000);
      let userTurns = 0;
      let earliestUserIndex = -1;
      let start = floor;
      for (let i = end - 1; i >= floor; i -= 1) {
        if (records[i]?.kind === 'user') {
          earliestUserIndex = i;
          userTurns += 1;
          if (userTurns >= 25) {
            start = i;
            break;
          }
        }
      }
      if (floor > 0 && earliestUserIndex !== -1 && userTurns < 25) {
        start = earliestUserIndex;
      }
      window = records.slice(start, end);
    } else if (beforeSeq !== undefined) {
      const end = Math.max(0, Math.min(records.length, beforeSeq - 1));
      window = records.slice(Math.max(0, end - input.limit), end);
    } else {
      window = records.slice(-input.limit);
    }
    const projected: FoldedRecord<StreamRecord>[] = window.map((record) => ({
      sessionId: record.sessionId,
      runEpoch: record.runEpoch,
      oarSeq: record.oarSeq,
      globalSeq: record.globalSeq,
      at: record.at,
      kind: record.kind,
      payload: record.payload,
      ...(record.lastSeq !== undefined ? { lastSeq: record.lastSeq } : {}),
    }));
    const first = projected[0];
    const nextBeforeSeq = first !== undefined && first.globalSeq > 1 ? first.globalSeq : null;
    const checkpoint = this.latestCheckpoint(input.sessionId, input.viewKind);
    return {
      sessionId: input.sessionId,
      records: projected,
      checkpoint,
      latestGlobalSeq: records.length,
      nextBeforeSeq,
    };
  }

  readRecord(sessionId: string, globalSeq: number): StreamRecord | null {
    this.requireSession(sessionId);
    if (!Number.isInteger(globalSeq) || globalSeq <= 0) return null;
    const records = this.cache.readFileRecords(sessionId);
    const direct = records[globalSeq - 1];
    const match =
      direct?.globalSeq === globalSeq
        ? direct
        : records.find((record) => record.globalSeq === globalSeq);
    if (match === undefined) return null;
    return {
      sessionId: match.sessionId,
      runEpoch: match.runEpoch,
      oarSeq: match.oarSeq,
      globalSeq: match.globalSeq,
      at: match.at,
      kind: match.kind,
      payload: match.payload,
    };
  }

  summarize(sessionId: string): StreamSummary {
    this.requireSession(sessionId);
    return foldStreamSummary(EMPTY_STREAM_SUMMARY, this.cache.readFileRecords(sessionId));
  }

  readProviderFailurePayload(sessionId: string): Record<string, unknown> | null {
    const row = this.requireSession(sessionId);
    return resolveProviderFailurePayload(this.cache.positionFor(row).providerFailure);
  }

  readLatestErrorPayload(sessionId: string): Record<string, unknown> {
    const row = this.requireSession(sessionId);
    return this.cache.positionFor(row).providerFailure.latestErrorPayload ?? {};
  }

  /** Synchronous full read for trace/list projections; reads never rewrite the file. */
  readAll(sessionId: string): StreamRecord[] {
    this.requireSession(sessionId);
    return this.cache.readFileRecords(sessionId).map((record) => ({
      sessionId: record.sessionId,
      runEpoch: record.runEpoch,
      oarSeq: record.oarSeq,
      globalSeq: record.globalSeq,
      at: record.at,
      kind: record.kind,
      payload: record.payload,
    }));
  }

  writeSessionMetadata(sessionId: string, metadata: OarSessionStreamMetadata): void {
    this.requireSession(sessionId);
    const path = this.metadataPath(sessionId);
    const redacted = redactSecrets(metadata).value;
    writeFileSync(path, `${JSON.stringify(redacted)}\n`, {
      encoding: 'utf8',
      mode: 0o600,
    });
    chmodSync(path, 0o600);
    seedOarSessionMetadataCache(path, redacted);
  }

  readSessionMetadata(sessionId: string): OarSessionStreamMetadata | null {
    return readCachedOarSessionMetadata(this.metadataPath(sessionId));
  }

  async writeCheckpoint(input: WriteStreamCheckpointInput): Promise<StreamViewCheckpoint> {
    const parsed = streamWriteCheckpointRequestSchema.parse(input);
    const row = this.requireSession(parsed.sessionId);
    admitOarSessionWrite(row, parsed.runEpoch);
    const latestGlobalSeq = this.cache.readFileRecords(parsed.sessionId).length;
    if (parsed.globalSeq > latestGlobalSeq) {
      throw new Error(
        `checkpoint globalSeq ${parsed.globalSeq} is ahead of session ${parsed.sessionId} tail ${latestGlobalSeq}`,
      );
    }
    const checkpoint = this.persistCheckpoint(row, {
      globalSeq: parsed.globalSeq,
      viewKind: parsed.viewKind,
      state: parsed.state,
    });
    this.publish(checkpoint.sessionId, {
      type: 'checkpoint',
      sessionId: checkpoint.sessionId,
      checkpoint,
    });
    return checkpoint;
  }

  private persistCheckpoint(
    row: SessionRow,
    input: {
      globalSeq: number;
      viewKind: StreamViewCheckpoint['viewKind'];
      state: unknown;
    },
  ): StreamViewCheckpoint {
    const checkpoint: StreamViewCheckpoint = {
      sessionId: row.id,
      globalSeq: input.globalSeq,
      viewKind: input.viewKind,
      state: redactSecrets(input.state).value,
      createdAt: this.now(),
    };
    this.deps.db
      .insert(streamCheckpoint)
      .values({
        id: this.newId(),
        teamId: row.teamId,
        sessionId: checkpoint.sessionId,
        globalSeq: checkpoint.globalSeq,
        viewKind: checkpoint.viewKind,
        state: checkpoint.state,
        createdAt: checkpoint.createdAt,
      })
      .onConflictDoUpdate({
        target: [streamCheckpoint.sessionId, streamCheckpoint.viewKind, streamCheckpoint.globalSeq],
        set: {
          state: checkpoint.state,
          createdAt: checkpoint.createdAt,
        },
      })
      .run();
    return checkpoint;
  }

  private latestCheckpoint(
    sessionId: string,
    viewKind: StreamViewCheckpoint['viewKind'],
  ): StreamViewCheckpoint | null {
    const row = this.deps.db
      .select()
      .from(streamCheckpoint)
      .where(
        and(eq(streamCheckpoint.sessionId, sessionId), eq(streamCheckpoint.viewKind, viewKind)),
      )
      .orderBy(desc(streamCheckpoint.globalSeq))
      .limit(1)
      .all()[0];
    if (!row) return null;
    return {
      sessionId: row.sessionId,
      globalSeq: row.globalSeq,
      viewKind: row.viewKind,
      state: row.state,
      createdAt: row.createdAt,
    };
  }

  private requireSession(sessionId: string): SessionRow {
    const row = this.deps.db.select().from(session).where(eq(session.id, sessionId)).all()[0];
    if (!row) throw new Error(`unknown OAR session ${sessionId}`);
    return row;
  }

  private metadataPath(sessionId: string): string {
    if (!/^[A-Za-z0-9][A-Za-z0-9-_]*$/.test(sessionId)) {
      throw new Error(`unsafe stream session id ${sessionId}`);
    }
    return join(this.deps.streamsDir, `${sessionId}.meta.json`);
  }

  private now(): number {
    return this.deps.now?.() ?? nowMs();
  }

  private newId(): string {
    return this.deps.newId?.() ?? newRecordId();
  }
}
