import { isNonSubagentWorkspaceRole } from '@cairn/oar-runtime';
import {
  CLIENT_ERROR_CODES,
  helperPolicySchema,
  type OarSessionKind,
  type OarSessionStatus,
  oarPreparingSchema,
  oarWorkerAdditionalWorkspaceSchema,
  oarWorkerShipSpecSchema,
  oarWorkerWorkspaceSchema,
  type RunUsage,
  recordId,
  type StreamAppendResponse,
  type StreamCreateSessionRequest,
  type StreamFileRecord,
  type StreamServerEvent,
  type StreamViewCheckpointAccumulator,
  type StreamWriteCheckpointRequest,
  serviceTierSchema,
  topModelSchema,
  workspaceFileInstanceSchema,
} from '@cairn/shared';
import { z } from 'zod';
import type { session } from '../../db/schema.js';
import { HttpError } from '../../lib/errors.js';
import type { ProviderFailureFoldState } from './oar-stream-provider-failure.js';

export type SessionRow = typeof session.$inferSelect;

export type WorkerTokenCounts = Pick<RunUsage, 'input' | 'output' | 'cacheRead' | 'cacheWrite'>;

export interface WorkerUsageScopeState {
  model: string | null;
  cumulative: WorkerTokenCounts | null;
}

export interface WorkerUsageFoldState {
  scopes: Record<string, WorkerUsageScopeState>;
}

export interface StreamPosition {
  /** Last stored `oarSeq` of each epoch. */
  cursors: Record<string, number>;
  /**
   * Last number the runner used in each epoch. The runner numbers only its own records, so this
   * falls behind `cursors` by one for every record the server added to that epoch.
   */
  runnerCursors: Record<string, number>;
  /** Keyed by `frameKeyOf`. */
  fingerprints: Map<string, string>;
  maxGlobalSeq: number;
  /**
   * Highest global seq this process has fdatasync'd. Zero after a cold load: anything read
   * from the file may still live only in the page cache, so a duplicate replay must sync again.
   */
  syncedGlobalSeq: number;
  fileFingerprint: StreamFileFingerprint | null;
  workerUsage: WorkerUsageFoldState;
  viewFold: StreamViewCheckpointAccumulator;
  providerFailure: ProviderFailureFoldState;
}

export interface StreamFileFingerprint {
  dev: number;
  ino: number;
  fileSize: number;
  mtimeMs: number;
  ctimeMs: number;
}

export interface CachedStreamEntry {
  fingerprint: StreamFileFingerprint;
  validBytes: number;
  records: StreamFileRecord[];
}

export class StreamSequenceGapError extends Error {
  constructor(
    message: string,
    readonly expectedSeq: number,
    readonly actualSeq: number,
  ) {
    super(message);
    this.name = 'StreamSequenceGapError';
  }
}

export function frameKeyOf(runEpoch: number, seq: number, serverOwned: boolean): string {
  return `${serverOwned ? 'server' : 'runner'}:${runEpoch}:${seq}`;
}

export class StreamSequenceConflictError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'StreamSequenceConflictError';
  }
}

export const OAR_OPENING_TIMEOUT_MS = 60_000;

export type OpeningSessionFailureReason = 'machine_disconnected' | 'opening_timeout';

export interface ReconcileOpeningSessionsInput {
  kind: OarSessionKind;
  isMachineConnected: (machineId: string) => boolean;
  teamId?: string;
  machineId?: string;
}

export interface ReconciledOpeningSession {
  sessionId: string;
  machineId: string | null;
  reason: OpeningSessionFailureReason;
}

export type CreateOarSessionInput = StreamCreateSessionRequest;
export type CreateOarSessionIfAbsentInput = CreateOarSessionInput & {
  dispatchClientMessageId?: string;
  parentChiefThreadId?: string | null;
  projectId?: string | null;
};
export type WriteStreamCheckpointInput = StreamWriteCheckpointRequest;
export type OarStreamAppendResult = StreamAppendResponse & {
  readonly acceptedRecords: readonly StreamFileRecord[];
};

export interface UpdateOarSessionStatusInput {
  sessionId: string;
  status: OarSessionStatus;
  runtimeSessionId?: string;
}

export interface ListOarSessionsInput {
  teamId: string;
  kind?: OarSessionKind;
  status?: OarSessionStatus;
  parentSessionId?: string;
  parentChiefThreadId?: string;
  limit?: number;
}

/**
 * Dispatch-time facts the runtime never repeats on its own stream: the initial
 * prompt and the append-only context the worker was opened with. Stored next to
 * the session's JSONL as `<sessionId>.meta.json`; it is not a stream record, so
 * it never consumes an epoch-local `oarSeq`.
 */
export const oarSessionStreamMetadataSchema = z.object({
  handoffOwed: z.boolean().optional(),
  handoffSince: z.number().int().optional(),
  harnessKey: z.string().optional(),
  leftHarnessSessions: z
    .record(
      z.string(),
      z.object({
        nativeSessionId: z.string(),
        accountId: z.string().optional(),
        seenUntil: z.number().int(),
      }),
    )
    .optional(),
  prompt: z.string().optional(),
  lastPrompt: z.string().optional(),
  workspace: oarWorkerWorkspaceSchema.optional(),
  projectFolder: recordId.optional(),
  additionalWorkspaces: z.array(oarWorkerAdditionalWorkspaceSchema).optional(),
  workspaceFileInstance: workspaceFileInstanceSchema.optional(),
  projectId: z.string().nullable().optional(),
  model: z.string().optional(),
  serviceTier: serviceTierSchema.optional(),
  fastMode: z.boolean().optional(),
  helperPolicy: helperPolicySchema.optional(),
  preparing: oarPreparingSchema.nullable().optional(),
  modelChoice: topModelSchema.nullable().optional(),
  pendingModelSwitchEpoch: z.number().int().nonnegative().optional(),
  pendingAccountSwitchEpoch: z.number().int().nonnegative().optional(),
  pendingAccountSwitchToId: z.string().min(1).max(64).optional(),
  accountId: z.string().optional(),
  nativeSessionAccountId: z.string().optional(),
  compaction: z
    .object({
      lastAt: z.number().int().nonnegative(),
      trigger: z.enum(['context_threshold', 'idle_pre_ttl', 'account_switch']),
      route: z.enum(['native', 'handoff']),
    })
    .optional(),
  appendSystemPrompt: z
    .object({
      present: z.boolean(),
      chars: z.number().int().nonnegative(),
      sha256: z.string().nullable(),
      memoryIds: z.array(z.string()).optional(),
      memoriesOmitted: z.number().int().nonnegative().optional(),
    })
    .nullable()
    .optional(),
  projectInstructions: z
    .object({
      source: z.string(),
      present: z.boolean(),
      chars: z.number().int().nonnegative(),
      name: z.string().nullable().optional(),
    })
    .nullable()
    .optional(),
  grantedAttachmentIds: z.array(z.string()).optional(),
  announcedAttachmentIds: z.array(z.string()).optional(),
  ownerInputs: z
    .array(z.object({ text: z.string(), at: z.number().int().nonnegative() }))
    .optional(),
  parkedFollowupIds: z.array(z.string()).optional(),
  pendingShip: oarWorkerShipSpecSchema
    .extend({
      startedAt: z.number().int().nonnegative(),
    })
    .nullable()
    .optional(),
  lastLandingAttempt: z
    .object({
      step: z.enum(['start_ship', 'test_merge', 'main_catch_up', 'relay_ship_turn', 'ship_turn']),
      outcome: z.enum(['started', 'succeeded', 'conflict', 'failed', 'cancelled']),
      errorCode: z.string().max(128).nullable().optional(),
      message: z.string().max(1000).nullable().optional(),
      at: z.number().int().nonnegative(),
      targetBranch: z.string().max(256).nullable().optional(),
      commitSha: z.string().max(64).nullable().optional(),
      prUrl: z.string().max(1000).nullable().optional(),
    })
    .nullable()
    .optional(),
});
export type LastLandingAttempt = NonNullable<
  z.infer<typeof oarSessionStreamMetadataSchema>['lastLandingAttempt']
>;
export type OarSessionStreamMetadata = z.infer<typeof oarSessionStreamMetadataSchema>;

export type OarSessionListener = (event: StreamServerEvent) => void;

export function admitOarSessionWrite(
  row: Pick<SessionRow, 'kind' | 'status' | 'runEpoch'>,
  runEpoch: number,
  options: { allowStopping?: boolean; reportedStatus?: OarSessionStatus; backfill?: boolean } = {},
): void {
  const completedToWarmIdle = row.status === 'completed' && options.reportedStatus === 'warm_idle';
  const helperBackfill = options.backfill === true && isNonSubagentWorkspaceRole(row.kind);
  if (
    !completedToWarmIdle &&
    !helperBackfill &&
    (row.status === 'completed' ||
      row.status === 'failed' ||
      row.status === 'disposed' ||
      (isNonSubagentWorkspaceRole(row.kind) && row.status === 'interrupted') ||
      (row.status === 'stopping' && options.allowStopping !== true))
  ) {
    throw new HttpError(409, `OAR session is ${row.status}`, undefined, {
      code: CLIENT_ERROR_CODES.sessionClosed,
    });
  }
  if (runEpoch < row.runEpoch) {
    throw new HttpError(
      409,
      `OAR session runEpoch ${runEpoch} is superseded by ${row.runEpoch}`,
      undefined,
      { code: CLIENT_ERROR_CODES.staleRunEpoch },
    );
  }
  if (runEpoch > row.runEpoch) {
    throw new HttpError(
      409,
      `OAR session runEpoch ${runEpoch} is ahead of ${row.runEpoch}`,
      undefined,
      { code: 'future_run_epoch' },
    );
  }
}
