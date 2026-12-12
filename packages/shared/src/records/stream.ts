import { z } from 'zod';
import { epochMs, recordId } from './common.js';
import { oarSessionAccountSchema } from './runner-accounts.js';

export const STREAM_RECORD_FORMAT_VERSION = 1;

export const streamRecordKindSchema = z.enum([
  'lifecycle',
  'user',
  'assistant',
  'thinking',
  'tool',
  'question',
  'approval',
  'usage',
  'error',
  'checkpoint',
  'raw',
]);
export type StreamRecordKind = z.infer<typeof streamRecordKindSchema>;

export const streamRecordInputSchema = z.object({
  oarSeq: z.number().int().min(0),
  at: epochMs,
  kind: streamRecordKindSchema,
  payload: z.unknown(),
});
export type StreamRecordInput = z.infer<typeof streamRecordInputSchema>;

export const streamRecordSchema = streamRecordInputSchema.extend({
  sessionId: recordId,
  runEpoch: z.number().int().positive(),
  globalSeq: z.number().int().positive(),
});
export type StreamRecord = z.infer<typeof streamRecordSchema>;

export const streamFileRecordSchema = streamRecordSchema.extend({
  v: z.literal(STREAM_RECORD_FORMAT_VERSION),
});
export type StreamFileRecord = z.infer<typeof streamFileRecordSchema>;

export const TASK_SHIP_STATES = ['shipping', 'shipped', 'failed'] as const;
export const taskShipStateSchema = z.enum(TASK_SHIP_STATES);
export type TaskShipState = z.infer<typeof taskShipStateSchema>;

export const TASK_SHIP_CONFLICT_REASONS = [
  'not-a-project-task',
  'no-git-workspace',
  'nothing-to-ship',
  'already-shipping',
  'session-running',
] as const;
export const taskShipConflictReasonSchema = z.enum(TASK_SHIP_CONFLICT_REASONS);
export type TaskShipConflictReason = z.infer<typeof taskShipConflictReasonSchema>;

export const taskShipSchema = z.object({
  state: taskShipStateSchema,
  target: z.string().min(1).max(256).optional(),
  headSha: z
    .string()
    .regex(/^[0-9a-f]{40}(?:[0-9a-f]{24})?$/)
    .optional(),
  prUrl: z.string().min(1).max(2048).optional(),
  reason: z.string().min(1).max(2000).optional(),
  at: epochMs,
});
export type TaskShip = z.infer<typeof taskShipSchema>;

export const taskShipResponseSchema = z.object({
  shipId: z.string().min(1).max(128),
});
export type TaskShipResponse = z.infer<typeof taskShipResponseSchema>;

export const gitReceiptReasonSchema = z.enum([
  'no_changes',
  'push_refused',
  'repo_missing',
  'commit_failed',
  'receipt_failed',
]);
export type GitReceiptReason = z.infer<typeof gitReceiptReasonSchema>;

/** Upper bound on `files` in one receipt; longer lists are cut and counted in `omittedFiles`. */
export const GIT_RECEIPT_MAX_FILES = 10_000;

export const gitReceiptSchema = z.object({
  branch: z.string().min(1).max(256),
  headSha: z
    .string()
    .regex(/^[0-9a-f]{40}(?:[0-9a-f]{24})?$/)
    .nullable(),
  ahead: z.number().int().min(0),
  files: z.array(z.string().min(1)).max(GIT_RECEIPT_MAX_FILES),
  /** Entries cut from `files` to stay within the bound; absent when nothing was cut. */
  omittedFiles: z.number().int().min(1).optional(),
  pushed: z.boolean(),
  reason: gitReceiptReasonSchema.nullable(),
  detail: z.string().max(2000).optional(),
  ship: taskShipSchema.optional(),
});
export type GitReceipt = z.infer<typeof gitReceiptSchema>;

export const GIT_RECEIPT_STREAM_TYPE = 'git_receipt';

/** Machine-readable one-line receipt used in Coordinator wakes and stream detail text. */
export function formatGitReceiptLine(receipt: GitReceipt): string {
  const files = receipt.files.join(',');
  const omitted = receipt.omittedFiles === undefined ? '' : ` omittedFiles=${receipt.omittedFiles}`;
  const base = `Git receipt: branch=${receipt.branch} headSha=${receipt.headSha ?? 'none'} ahead=${receipt.ahead} files=${files}${omitted} pushed=${receipt.pushed}`;
  return receipt.reason === null ? base : `${base} reason=${receipt.reason}`;
}

/** Payload shape intentionally uses the existing visible `tool` stream kind. */
export function gitReceiptStreamPayload(receipt: GitReceipt): Record<string, unknown> {
  const clean = gitReceiptSchema.parse(receipt);
  const successful = gitReceiptDelivered(clean);
  return {
    type: GIT_RECEIPT_STREAM_TYPE,
    name: 'git_receipt',
    title: 'Git receipt',
    stage: 'ended',
    result: successful ? 'ok' : 'failed',
    output: clean,
    text: formatGitReceiptLine(clean),
  };
}

export function gitReceiptOfStreamPayload(payload: unknown): GitReceipt | null {
  if (typeof payload !== 'object' || payload === null || Array.isArray(payload)) return null;
  const object = payload as { type?: unknown; output?: unknown; receipt?: unknown };
  if (object.type !== GIT_RECEIPT_STREAM_TYPE) return null;
  const direct = gitReceiptSchema.safeParse(object.output);
  if (direct.success) return direct.data;
  const nested = gitReceiptSchema.safeParse(object.receipt);
  return nested.success ? nested.data : null;
}

/**
 * True when everything the worker did is in the owner's repo, or there was nothing to deliver.
 * A pushed receipt that still names a reason (failed auto-commit) left work behind.
 */
export function gitReceiptDelivered(receipt: GitReceipt): boolean {
  return receipt.reason === 'no_changes' || (receipt.pushed && receipt.reason === null);
}

/** The receipt a given epoch recorded, or null when that epoch has none. */
export function gitReceiptOfEpoch(
  records: readonly Pick<StreamRecord, 'kind' | 'payload' | 'runEpoch'>[],
  runEpoch: number,
): GitReceipt | null {
  for (let index = records.length - 1; index >= 0; index -= 1) {
    const record = records[index];
    if (record?.kind !== 'tool' || record.runEpoch !== runEpoch) continue;
    const receipt = gitReceiptOfStreamPayload(record.payload);
    if (receipt !== null) return receipt;
  }
  return null;
}

export function latestGitReceipt(
  records: readonly Pick<StreamRecord, 'kind' | 'payload'>[],
): GitReceipt | null {
  for (let index = records.length - 1; index >= 0; index -= 1) {
    const record = records[index];
    if (record?.kind !== 'tool') continue;
    const receipt = gitReceiptOfStreamPayload(record.payload);
    if (receipt !== null) return receipt;
  }
  return null;
}

export const streamAppendRequestSchema = z.object({
  sessionId: recordId,
  runEpoch: z.number().int().positive(),
  records: z.array(streamRecordInputSchema).min(1).max(500),
});
export type StreamAppendRequest = z.infer<typeof streamAppendRequestSchema>;

export const streamAppendResponseSchema = z.object({
  sessionId: recordId,
  runEpoch: z.number().int().positive(),
  accepted: z.number().int().min(0),
  duplicates: z.number().int().min(0),
  lastGlobalSeq: z.number().int().min(0),
});
export type StreamAppendResponse = z.infer<typeof streamAppendResponseSchema>;

export const streamReadRequestSchema = z
  .object({
    sessionId: recordId,
    viewKind: z.enum(['coordinator', 'worker']),
    afterSeq: z.number().int().min(0).optional(),
    beforeSeq: z.number().int().positive().optional(),
    limit: z.number().int().positive().max(1000).default(100),
  })
  .refine((input) => input.afterSeq === undefined || input.beforeSeq === undefined, {
    message: 'afterSeq and beforeSeq are exclusive windows',
    path: ['beforeSeq'],
  });
export type StreamReadRequest = z.input<typeof streamReadRequestSchema>;

export const streamViewCheckpointSchema = z.object({
  sessionId: recordId,
  globalSeq: z.number().int().positive(),
  viewKind: z.enum(['coordinator', 'worker']),
  state: z.unknown(),
  createdAt: epochMs,
});
export type StreamViewCheckpoint = z.infer<typeof streamViewCheckpointSchema>;

export const streamReadResponseSchema = z.object({
  sessionId: recordId,
  records: z.array(streamRecordSchema),
  checkpoint: streamViewCheckpointSchema.nullable(),
  latestGlobalSeq: z.number().int().min(0),
  nextBeforeSeq: z.number().int().positive().nullable(),
});
export type StreamReadResponse = z.infer<typeof streamReadResponseSchema>;

export const streamReadQuerySchema = z
  .object({
    viewKind: z.enum(['coordinator', 'worker']),
    afterSeq: z.coerce.number().int().min(0).optional(),
    beforeSeq: z.coerce.number().int().positive().optional(),
    limit: z.coerce.number().int().positive().max(1000).default(100),
  })
  .refine((input) => input.afterSeq === undefined || input.beforeSeq === undefined, {
    message: 'afterSeq and beforeSeq are exclusive windows',
    path: ['beforeSeq'],
  });
export type StreamReadQuery = z.input<typeof streamReadQuerySchema>;

export const streamSubscribeRequestSchema = z.object({
  sessionId: recordId,
  afterSeq: z.number().int().min(0).default(0),
});
export type StreamSubscribeRequest = z.input<typeof streamSubscribeRequestSchema>;

export const streamServerEventSchema = z.discriminatedUnion('type', [
  z.object({
    type: z.literal('records'),
    sessionId: recordId,
    records: z.array(streamRecordSchema).min(1),
  }),
  z.object({
    type: z.literal('checkpoint'),
    sessionId: recordId,
    checkpoint: streamViewCheckpointSchema,
  }),
  z.object({
    type: z.literal('gap'),
    sessionId: recordId,
    afterSeq: z.number().int().min(0),
    expectedSeq: z.number().int().positive(),
  }),
]);
export type StreamServerEvent = z.infer<typeof streamServerEventSchema>;

export const oarSessionKindSchema = z.enum(['coordinator', 'worker']);
export type OarSessionKind = z.infer<typeof oarSessionKindSchema>;

export const oarSessionStatusSchema = z.enum([
  'opening',
  'active',
  'warm_idle',
  'disposed',
  'waiting_approval',
  'waiting_question',
  'needs_attention',
  'rate_limited',
  'parked_offline',
  'completed',
  'failed',
]);
export type OarSessionStatus = z.infer<typeof oarSessionStatusSchema>;

export const harnessRuntimeSchema = z.enum([
  'claude',
  'codex',
  'antigravity',
  'devin',
  'pi',
  'acp',
]);
export type HarnessRuntime = z.infer<typeof harnessRuntimeSchema>;

export const oarSessionSchema = z.object({
  id: recordId,
  teamId: recordId,
  kind: oarSessionKindSchema,
  runtime: harnessRuntimeSchema,
  runtimeSessionId: z.string().min(1).nullable(),
  machineId: recordId.nullable(),
  /** The runner account the session runs on, proposed for s125 (escalations/s119-runner-accounts.md item 7). */
  account: oarSessionAccountSchema.nullable().optional(),
  parentChiefThreadId: z.string().min(1).nullable().optional(),
  status: oarSessionStatusSchema,
  runEpoch: z.number().int().positive(),
  nextGlobalSeq: z.number().int().positive(),
  epochCursors: z.record(z.string(), z.number().int().min(-1)),
  checkpointEveryRecords: z.number().int().positive(),
  disposeAfterIdleMs: z.number().int().positive().nullable(),
  createdAt: epochMs,
  updatedAt: epochMs,
  closedAt: epochMs.nullable(),
  ship: taskShipSchema.nullable().optional(),
});
export type OarSession = z.infer<typeof oarSessionSchema>;

export const oarSessionListQuerySchema = z.object({
  kind: oarSessionKindSchema.optional(),
  status: oarSessionStatusSchema.optional(),
  limit: z.coerce
    .number()
    .int()
    .positive()
    .default(100)
    .transform((value) => Math.min(value, 1000)),
});
export type OarSessionListQuery = z.input<typeof oarSessionListQuerySchema>;

export const oarSessionListResponseSchema = z.object({
  sessions: z.array(oarSessionSchema),
});
export type OarSessionListResponse = z.infer<typeof oarSessionListResponseSchema>;

export const oarSessionEventsQuerySchema = z.object({
  afterSeq: z.coerce.number().int().min(0).default(0),
});
export type OarSessionEventsQuery = z.input<typeof oarSessionEventsQuerySchema>;

export const streamCreateSessionRequestSchema = z.object({
  teamId: recordId,
  kind: oarSessionKindSchema,
  runtime: harnessRuntimeSchema,
  runtimeSessionId: z.string().min(1).optional(),
  machineId: recordId.optional(),
});
export type StreamCreateSessionRequest = z.infer<typeof streamCreateSessionRequestSchema>;

export const streamCreateSessionResponseSchema = z.object({ session: oarSessionSchema });
export type StreamCreateSessionResponse = z.infer<typeof streamCreateSessionResponseSchema>;

export const oarWorkerDispatchRequestSchema = z.object({
  machineId: recordId.optional(),
  prompt: z.string().min(1).max(100_000),
  cwd: z.string().min(1).max(4096),
  clientMessageId: z.string().min(1).max(200).optional(),
});
export type OarWorkerDispatchRequest = z.infer<typeof oarWorkerDispatchRequestSchema>;

export const oarWorkerDispatchResponseSchema = z.object({
  requestId: z.string().min(1).max(200),
  workerSessionId: recordId,
  machineId: recordId,
  status: oarSessionStatusSchema,
  session: oarSessionSchema,
});
export type OarWorkerDispatchResponse = z.infer<typeof oarWorkerDispatchResponseSchema>;

export const oarWorkerInputRequestSchema = z.object({
  text: z.string().min(1).max(100_000),
  clientMessageId: z.string().min(1).max(200).optional(),
});
export type OarWorkerInputRequest = z.infer<typeof oarWorkerInputRequestSchema>;

export const streamWriteCheckpointRequestSchema = z.object({
  sessionId: recordId,
  globalSeq: z.number().int().positive(),
  viewKind: z.enum(['coordinator', 'worker']),
  state: z.unknown(),
});
export type StreamWriteCheckpointRequest = z.infer<typeof streamWriteCheckpointRequestSchema>;

export const streamWriteCheckpointResponseSchema = z.object({
  checkpoint: streamViewCheckpointSchema,
});
export type StreamWriteCheckpointResponse = z.infer<typeof streamWriteCheckpointResponseSchema>;

export const streamWsClientMessageSchema = z.discriminatedUnion('type', [
  z.object({ type: z.literal('subscribe'), request: streamSubscribeRequestSchema }),
  z.object({ type: z.literal('unsubscribe'), sessionId: recordId }),
  z.object({ type: z.literal('append'), request: streamAppendRequestSchema }),
  z.object({ type: z.literal('writeCheckpoint'), request: streamWriteCheckpointRequestSchema }),
]);
export type StreamWsClientMessage = z.infer<typeof streamWsClientMessageSchema>;

export const OAR_STREAM_HTTP_ROUTES = {
  machineSessions: '/api/machine/oar/sessions',
  machineAppend: '/api/machine/oar/sessions/:id/append',
  machineCheckpoint: '/api/machine/oar/sessions/:id/checkpoint',
  machineStatus: '/api/machine/oar/sessions/:id/status',
  workerSessions: '/api/oar/worker-sessions',
  sessions: '/api/oar/sessions',
  records: '/api/oar/sessions/:id/records',
  events: '/api/oar/sessions/:id/events',
} as const;

export const capabilityStateSchema = z.enum(['supported', 'unsupported', 'unprobed']);
export type CapabilityState = z.infer<typeof capabilityStateSchema>;

export const harnessCapabilityMatrixSchema = z.object({
  runtime: harnessRuntimeSchema,
  version: z.string().min(1),
  probedAt: epochMs,
  operations: z.object({
    open: capabilityStateSchema,
    prompt: capabilityStateSchema,
    stream: capabilityStateSchema,
    abort: capabilityStateSchema,
    dispose: capabilityStateSchema,
    resume: capabilityStateSchema,
    appendSystemPrompt: capabilityStateSchema,
    replaceSystemPrompt: capabilityStateSchema,
    stdioHostTools: capabilityStateSchema,
    httpHostToolsWithCredentials: capabilityStateSchema,
    installation: capabilityStateSchema,
    login: capabilityStateSchema,
    accountUsage: capabilityStateSchema,
    upgrade: capabilityStateSchema,
  }),
});
export type HarnessCapabilityMatrix = z.infer<typeof harnessCapabilityMatrixSchema>;

export interface RecordStream {
  append(input: StreamAppendRequest): Promise<StreamAppendResponse>;
  read(input: StreamReadRequest): Promise<StreamReadResponse>;
}
