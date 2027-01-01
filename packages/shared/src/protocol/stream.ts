import { z } from 'zod';
import { serviceTierSchema } from '../models/fast-mode.js';
import { oarSessionAccountSchema } from '../models/runner-accounts.js';
import {
  epochMs,
  messageArrivalSchema,
  nonBlankText,
  recordId,
  sessionProcessStateSchema,
} from './common.js';
import { contextUsageSummarySchema } from './context-breakdown.js';
import { streamViewCheckpointSchema } from './stream-checkpoint.js';

export const STREAM_RECORD_FORMAT_VERSION = 1;
export const DEFAULT_CHECKPOINT_EVERY_RECORDS = 1000;
export const OAR_TOOL_PAYLOAD_TRUNCATED_KEY = '__cairnTruncated';
export const OAR_TOOL_PAYLOAD_ORIGINAL_CHARS_KEY = '__cairnOriginalChars';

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
  /** The server added this record, so the runner's own numbering does not count it. */
  serverOwned: z.literal(true).optional(),
});
export type StreamFileRecord = z.infer<typeof streamFileRecordSchema>;

export const oarStructuredErrorSchema = z.object({
  code: z.string().min(1).max(128),
  message: z.string().min(1).max(4000),
  detail: z.string().max(8000).optional(),
});
export type OarStructuredError = z.infer<typeof oarStructuredErrorSchema>;

export const TASK_SHIP_STATES = ['shipping', 'shipped', 'failed'] as const;
export const taskShipStateSchema = z.enum(TASK_SHIP_STATES);
export type TaskShipState = z.infer<typeof taskShipStateSchema>;

export const TASK_SHIP_CONFLICT_REASONS = [
  'not-a-project-task',
  'no-git-workspace',
  'nothing-to-ship',
  'already-shipping',
  'session-running',
  'head-moved',
] as const;
export const taskShipConflictReasonSchema = z.enum(TASK_SHIP_CONFLICT_REASONS);
export type TaskShipConflictReason = z.infer<typeof taskShipConflictReasonSchema>;

const taskShipReasonCodeSchema = z.enum(['direct_push_failed', 'custom_instruction_no_update']);

export const taskShipSchema = z.object({
  state: taskShipStateSchema,
  reasonCode: taskShipReasonCodeSchema.optional(),
  target: z.string().min(1).max(256).optional(),
  headSha: z
    .string()
    .regex(/^[0-9a-f]{40}(?:[0-9a-f]{24})?$/)
    .optional(),
  prUrl: z.string().min(1).max(2048).optional(),
  reason: z.string().min(1).max(2000).optional(),
  detail: z.string().min(1).max(2000).optional(),
  ownerMessageId: z.string().min(1).max(256).optional(),
  at: epochMs,
});
export type TaskShip = z.infer<typeof taskShipSchema>;

export const taskMergeConflictSchema = z.discriminatedUnion('state', [
  z.object({ state: z.literal('handing_back') }),
  z.object({
    state: z.literal('conflict'),
    files: z.array(z.string().min(1).max(512)).max(200),
  }),
  z.object({
    state: z.literal('stuck'),
    files: z.array(z.string().min(1).max(512)).max(200),
    reason: z.string().min(1).max(2000),
  }),
]);
export type TaskMergeConflict = z.infer<typeof taskMergeConflictSchema>;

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

export const secondaryGitReceiptSchema = z.object({
  repo: z.string().min(1).max(200),
  branch: z.string().min(1).max(256),
  headSha: z
    .string()
    .regex(/^[0-9a-f]{40}(?:[0-9a-f]{24})?$/)
    .nullable(),
  ahead: z.number().int().min(0),
  files: z.array(z.string().min(1)).max(GIT_RECEIPT_MAX_FILES),
  omittedFiles: z.number().int().min(1).optional(),
  pushed: z.boolean(),
  reason: gitReceiptReasonSchema.nullable(),
  detail: z.string().max(2000).optional(),
  ship: taskShipSchema.optional(),
});
export type SecondaryGitReceipt = z.infer<typeof secondaryGitReceiptSchema>;

export const gitReceiptSchema = z.object({
  repo: z.string().min(1).max(200).optional(),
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
  additionalReceipts: z.array(secondaryGitReceiptSchema).optional(),
});
export type GitReceipt = z.infer<typeof gitReceiptSchema>;

export const GIT_RECEIPT_STREAM_TYPE = 'git_receipt';

/** Machine-readable one-line receipt used in Coordinator wakes and stream detail text. */
export function formatGitReceiptLine(receipt: GitReceipt): string {
  const files = receipt.files.join(',');
  const omitted = receipt.omittedFiles === undefined ? '' : ` omittedFiles=${receipt.omittedFiles}`;
  const repoPrefix = receipt.repo !== undefined ? `repo=${receipt.repo} ` : '';
  const parts = [
    `Git receipt: ${repoPrefix}branch=${receipt.branch} headSha=${receipt.headSha ?? 'none'} ahead=${receipt.ahead} files=${files}${omitted} pushed=${receipt.pushed}`,
  ];
  if (receipt.reason !== null) parts.push(`reason=${receipt.reason}`);
  if (receipt.ship !== undefined) {
    parts.push(`ship=${receipt.ship.state}`);
    if (receipt.ship.target !== undefined) parts.push(`shipTarget=${receipt.ship.target}`);
    if (receipt.ship.headSha !== undefined) parts.push(`shipHeadSha=${receipt.ship.headSha}`);
    if (receipt.ship.prUrl !== undefined) parts.push(`shipPrUrl=${receipt.ship.prUrl}`);
    if (receipt.ship.reason !== undefined) parts.push(`shipReason=${receipt.ship.reason}`);
  }
  if (receipt.additionalReceipts !== undefined && receipt.additionalReceipts.length > 0) {
    const extras = receipt.additionalReceipts.map((extra) => {
      const shipPart = extra.ship !== undefined ? `,ship=${extra.ship.state}` : '';
      return `${extra.repo}:${extra.branch}(pushed=${extra.pushed}${extra.reason !== null ? `,reason=${extra.reason}` : ''}${shipPart})`;
    });
    parts.push(`additional=[${extras.join(';')}]`);
  }
  return parts.join(' ');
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
  const primaryOk = receipt.reason === 'no_changes' || (receipt.pushed && receipt.reason === null);
  if (!primaryOk) return false;
  if (receipt.additionalReceipts === undefined) return true;
  return receipt.additionalReceipts.every(
    (extra) => extra.reason === 'no_changes' || (extra.pushed && extra.reason === null),
  );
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
  backfill: z.boolean().optional(),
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
    fold: z.boolean().optional(),
  })
  .refine((input) => input.afterSeq === undefined || input.beforeSeq === undefined, {
    message: 'afterSeq and beforeSeq are exclusive windows',
    path: ['beforeSeq'],
  });
export type StreamReadRequest = z.input<typeof streamReadRequestSchema>;

export const streamReadResponseSchema = z.object({
  sessionId: recordId,
  records: z.array(streamRecordSchema),
  checkpoint: streamViewCheckpointSchema.nullable(),
  latestGlobalSeq: z.number().int().min(0),
  nextBeforeSeq: z.number().int().positive().nullable(),
});
export type StreamReadResponse = z.infer<typeof streamReadResponseSchema>;

export const streamRecordDetailResponseSchema = z.object({
  record: streamRecordSchema,
});
export type StreamRecordDetailResponse = z.infer<typeof streamRecordDetailResponseSchema>;

export const streamReadQuerySchema = z
  .object({
    viewKind: z.enum(['coordinator', 'worker']),
    afterSeq: z.coerce.number().int().min(0).optional(),
    beforeSeq: z.coerce.number().int().positive().optional(),
    limit: z.coerce.number().int().positive().max(1000).default(100),
    fold: z
      .literal('1')
      .transform(() => true)
      .optional(),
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

export const oarSessionKindSchema = z.enum(['coordinator', 'worker', 'helper']);
export type OarSessionKind = z.infer<typeof oarSessionKindSchema>;

export const helperWorkspaceModeSchema = z.enum(['shared', 'own']);
export type HelperWorkspaceMode = z.infer<typeof helperWorkspaceModeSchema>;

export const helperPolicySchema = z.enum(['inherit', 'none']);
export type HelperPolicy = z.infer<typeof helperPolicySchema>;

export const helperReportOutcomeSchema = z.enum(['completed', 'failed', 'aborted', 'rate_limited']);
export type HelperReportOutcome = z.infer<typeof helperReportOutcomeSchema>;

export const helperReportDeliveryStateSchema = z.enum([
  'pending',
  'delivered',
  'undelivered_parent_stopped',
]);
export type HelperReportDeliveryState = z.infer<typeof helperReportDeliveryStateSchema>;

export const agentProfileRoleSchema = z.enum(['worker', 'helper']);
export type AgentProfileRole = z.infer<typeof agentProfileRoleSchema>;

export const OAR_SESSION_STATUS_VALUES = [
  'opening',
  'active',
  'stopping',
  'warm_idle',
  'disposed',
  'waiting_approval',
  'waiting_question',
  'needs_attention',
  'rate_limited',
  'parked_offline',
  'completed',
  'failed',
  'interrupted',
] as const;

export const oarSessionStatusSchema = z.enum(OAR_SESSION_STATUS_VALUES);
export type OarSessionStatus = z.infer<typeof oarSessionStatusSchema>;

export const OAR_PREPARING_STEPS = [
  'fetching',
  'worktree',
  'dependencies',
  'starting-agent',
] as const;
export const oarPreparingStepSchema = z.enum(OAR_PREPARING_STEPS);
export type OarPreparingStep = z.infer<typeof oarPreparingStepSchema>;

export const oarPreparingSchema = z.object({
  step: oarPreparingStepSchema,
  since: epochMs,
});
export type OarPreparing = z.infer<typeof oarPreparingSchema>;

export const ENDED_OAR_SESSION_STATUSES = [
  'completed',
  'failed',
  'disposed',
  'interrupted',
] as const satisfies readonly OarSessionStatus[];

export const NON_ENDED_OAR_SESSION_STATUSES = [
  'opening',
  'active',
  'stopping',
  'warm_idle',
  'waiting_approval',
  'waiting_question',
  'needs_attention',
  'rate_limited',
  'parked_offline',
] as const satisfies readonly OarSessionStatus[];

export const ACTIVE_WORKER_SLOT_STATUSES = [
  'opening',
  'active',
  'stopping',
  'waiting_approval',
  'waiting_question',
  'needs_attention',
] as const satisfies readonly OarSessionStatus[];

export const INPUT_ACCEPTING_OAR_WORKER_STATUSES = [
  'opening',
  'active',
  'waiting_approval',
  'waiting_question',
  'needs_attention',
] as const satisfies readonly OarSessionStatus[];

export const TURN_RUNNING_OAR_SESSION_STATUSES = [
  'opening',
  'active',
  'waiting_approval',
  'waiting_question',
] as const satisfies readonly OarSessionStatus[];

export const LIVE_OR_WARM_OAR_SESSION_STATUSES = [
  'opening',
  'active',
  'warm_idle',
  'waiting_approval',
  'waiting_question',
  'needs_attention',
] as const satisfies readonly OarSessionStatus[];

export const WAITING_FOR_RUNNER_OAR_STATUSES = [
  'opening',
  'active',
  'stopping',
  'waiting_approval',
  'waiting_question',
  'needs_attention',
  'rate_limited',
  'parked_offline',
] as const satisfies readonly OarSessionStatus[];

export const WAITING_HOLD_OAR_STATUSES = [
  'waiting_approval',
  'waiting_question',
  'rate_limited',
] as const satisfies readonly OarSessionStatus[];

export const STOPPED_PARENT_OAR_STATUSES = [
  'stopping',
  'failed',
  'interrupted',
  'disposed',
] as const satisfies readonly OarSessionStatus[];

const ENDED_OAR_SESSION_STATUS_SET: ReadonlySet<string> = new Set(ENDED_OAR_SESSION_STATUSES);
const NON_ENDED_OAR_SESSION_STATUS_SET: ReadonlySet<string> = new Set(
  NON_ENDED_OAR_SESSION_STATUSES,
);

export function isEndedOarSessionStatus(status: string): boolean {
  return ENDED_OAR_SESSION_STATUS_SET.has(status);
}

export function isNonEndedOarSessionStatus(status: string): boolean {
  return NON_ENDED_OAR_SESSION_STATUS_SET.has(status);
}

export const HARNESS_MANAGED_RUNTIMES = [
  'claude',
  'codex',
  'antigravity',
  'devin',
  'opencode',
  'pi',
  'cursor',
  'kimi',
  'grok',
  'qwen',
  'qoder',
  'codebuddy',
  'factory',
  'dsh',
  'muse',
  'dim',
  'bub',
  'minimax-code',
  'fx',
  'vibe',
  'oi',
] as const;

export const harnessRuntimeSchema = z.enum([...HARNESS_MANAGED_RUNTIMES, 'acp']);
export type HarnessRuntime = z.infer<typeof harnessRuntimeSchema>;

export const oarSessionSchema = z.object({
  id: recordId,
  teamId: recordId,
  kind: oarSessionKindSchema,
  runtime: harnessRuntimeSchema,
  runtimeSessionId: z.string().min(1).nullable(),
  machineId: recordId.nullable(),
  projectId: recordId.nullable().optional(),
  account: oarSessionAccountSchema.nullable().optional(),
  model: z.string().min(1).max(200).nullable().optional(),
  switchingAccount: z.boolean().optional(),
  queuedInputs: z
    .array(z.object({ clientMessageId: nonBlankText, text: nonBlankText, at: epochMs }))
    .optional(),
  parentChiefThreadId: z.string().min(1).nullable().optional(),
  parentSessionId: recordId.nullable().optional(),
  workspaceMode: helperWorkspaceModeSchema.nullable().optional(),
  sharedWrite: z.boolean().optional(),
  queuedAt: epochMs.nullable().optional(),
  status: oarSessionStatusSchema,
  processState: sessionProcessStateSchema.optional(),
  runEpoch: z.number().int().positive(),
  nextGlobalSeq: z.number().int().positive(),
  epochCursors: z.record(z.string(), z.number().int().min(-1)),
  checkpointEveryRecords: z.number().int().positive(),
  disposeAfterIdleMs: z.number().int().positive().nullable(),
  createdAt: epochMs,
  updatedAt: epochMs,
  closedAt: epochMs.nullable(),
  ship: taskShipSchema.nullable().optional(),
  serviceTier: serviceTierSchema.optional(),
  fastMode: z.boolean().optional(),
  context: contextUsageSummarySchema.nullable().optional(),
});
export type OarSession = z.infer<typeof oarSessionSchema>;

export const oarSessionListQuerySchema = z.object({
  kind: oarSessionKindSchema.optional(),
  status: oarSessionStatusSchema.optional(),
  parentSessionId: nonBlankText.max(200).optional(),
  parentChiefThreadId: nonBlankText.max(200).optional(),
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
  viewKind: z.enum(['coordinator', 'worker']).optional(),
});
export type OarSessionEventsQuery = z.input<typeof oarSessionEventsQuerySchema>;

export const streamCreateSessionRequestSchema = z.object({
  teamId: recordId,
  kind: oarSessionKindSchema,
  runtime: harnessRuntimeSchema,
  runtimeSessionId: z.string().min(1).optional(),
  machineId: recordId.optional(),
  checkpointEveryRecords: z.number().int().positive().optional(),
});
export type StreamCreateSessionRequest = z.infer<typeof streamCreateSessionRequestSchema>;

export const oarWarmRetentionSchema = z.enum(['reclaim_promptly', 'preserve']);
export type OarWarmRetention = z.infer<typeof oarWarmRetentionSchema>;

export const streamCreateSessionResponseSchema = z.object({
  session: oarSessionSchema,
  warmRetention: oarWarmRetentionSchema.optional(),
});
export type StreamCreateSessionResponse = z.infer<typeof streamCreateSessionResponseSchema>;

export const oarWorkerDispatchRequestSchema = z.object({
  machineId: recordId.optional(),
  runtime: harnessRuntimeSchema.optional(),
  accountId: nonBlankText.max(200).optional(),
  prompt: nonBlankText.max(100_000),
  clientMessageId: nonBlankText.max(200).optional(),
  helperPolicy: helperPolicySchema.optional(),
  serviceTier: serviceTierSchema.optional(),
  issueId: nonBlankText.max(200).optional(),
  plannedScopes: z.array(nonBlankText.max(500)).max(64).optional(),
});
export type OarWorkerDispatchRequest = z.infer<typeof oarWorkerDispatchRequestSchema>;

export const oarSessionAccountSwitchRequestSchema = z.object({
  accountId: nonBlankText.max(200),
});
export type OarSessionAccountSwitchRequest = z.infer<typeof oarSessionAccountSwitchRequestSchema>;

export const oarSessionAccountSwitchResponseSchema = z.object({
  ok: z.literal(true),
  restarted: z.boolean(),
  session: oarSessionSchema,
});
export type OarSessionAccountSwitchResponse = z.infer<typeof oarSessionAccountSwitchResponseSchema>;

export const oarHandoffTargetsResponseSchema = z.object({
  targets: z.array(z.object({ machineId: recordId, name: z.string().min(1).max(200) })),
});
export type OarHandoffTargetsResponse = z.infer<typeof oarHandoffTargetsResponseSchema>;

export const oarWorkerDispatchResponseSchema = z.object({
  requestId: z.string().min(1).max(200),
  workerSessionId: recordId,
  machineId: recordId.nullable(),
  status: oarSessionStatusSchema,
  deduplicated: z.boolean().optional(),
  session: oarSessionSchema,
  modelFallback: z
    .object({
      from: z.string().min(1).max(300),
      to: z.string().min(1).max(300),
      reason: z.enum(['rate_limited', 'unavailable']),
    })
    .optional(),
});
export type OarWorkerDispatchResponse = z.infer<typeof oarWorkerDispatchResponseSchema>;

export const oarWorkerInputRequestSchema = z.object({
  text: nonBlankText.max(100_000),
  clientMessageId: nonBlankText.max(200).optional(),
  attachmentIds: z.array(recordId).max(32).optional(),
  arrival: messageArrivalSchema.optional(),
});
export type OarWorkerInputRequest = z.infer<typeof oarWorkerInputRequestSchema>;

export const streamWriteCheckpointRequestSchema = z.object({
  sessionId: recordId,
  runEpoch: z.number().int().positive(),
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

export {
  createStreamViewCheckpointAccumulator,
  foldStreamViewCheckpointRecord,
  materializeStreamViewCheckpointState,
  STREAM_VIEW_CHECKPOINT_STATE_VERSION,
  type StreamViewCheckpoint,
  type StreamViewCheckpointAccumulator,
  type StreamViewCheckpointOpenTool,
  type StreamViewCheckpointState,
  type StreamViewCheckpointTerminalStatus,
  type StreamViewCheckpointUsage,
  snapshotStreamViewCheckpointState,
  streamViewCheckpointOpenToolSchema,
  streamViewCheckpointSchema,
  streamViewCheckpointStateSchema,
  streamViewCheckpointTerminalStatusSchema,
  streamViewCheckpointUsageSchema,
} from './stream-checkpoint.js';
