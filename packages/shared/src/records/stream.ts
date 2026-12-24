import { z } from 'zod';
import { serviceTierSchema } from '../fast-mode.js';
import { epochMs, messageArrivalSchema, nonBlankText, recordId } from './common.js';
import { oarSessionAccountSchema } from './runner-accounts.js';

export const STREAM_RECORD_FORMAT_VERSION = 1;
export const DEFAULT_CHECKPOINT_EVERY_RECORDS = 1000;
export const STREAM_VIEW_CHECKPOINT_STATE_VERSION = 1;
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
});
export type StreamFileRecord = z.infer<typeof streamFileRecordSchema>;

export const oarStructuredErrorSchema = z.object({
  code: z.string().min(1).max(128),
  message: z.string().min(1).max(4000),
  detail: z.string().max(8000).optional(),
});
export type OarStructuredError = z.infer<typeof oarStructuredErrorSchema>;

export const TASK_SHIP_STATES = ['queued', 'shipping', 'shipped', 'failed'] as const;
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
  ahead: z.number().int().min(0).max(1000).optional(),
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

export const WORKSPACE_CHECKOUT_STREAM_TYPE = 'workspace_checkout';

export const workspaceCheckoutSchema = z.object({
  branch: z.string(),
  baseBranch: z.string().nullable(),
  cwd: z.string().nullable(),
  status: z.enum(['ok', 'failed']),
  reason: z.string().nullable(),
});
export type WorkspaceCheckout = z.infer<typeof workspaceCheckoutSchema>;

export function formatWorkspaceCheckoutLine(checkout: WorkspaceCheckout): string {
  const base =
    checkout.baseBranch !== null && checkout.baseBranch !== ''
      ? ` base=${checkout.baseBranch}`
      : '';
  if (checkout.status === 'failed') {
    const reason =
      checkout.reason !== null && checkout.reason !== '' ? ` reason=${checkout.reason}` : '';
    return `Workspace checkout failed: branch=${checkout.branch}${base}${reason}`;
  }
  const cwd = checkout.cwd !== null && checkout.cwd !== '' ? ` cwd=${checkout.cwd}` : '';
  return `Workspace checkout: branch=${checkout.branch}${base}${cwd}`;
}

export function workspaceCheckoutStreamPayload(
  checkout: WorkspaceCheckout,
): Record<string, unknown> {
  const clean = workspaceCheckoutSchema.parse(checkout);
  return {
    type: WORKSPACE_CHECKOUT_STREAM_TYPE,
    name: 'workspace_checkout',
    title: 'Workspace checkout',
    stage: 'ended',
    result: clean.status,
    output: clean,
    text: formatWorkspaceCheckoutLine(clean),
  };
}

export function workspaceCheckoutOfStreamPayload(payload: unknown): WorkspaceCheckout | null {
  if (typeof payload !== 'object' || payload === null || Array.isArray(payload)) return null;
  const object = payload as { type?: unknown; output?: unknown };
  if (object.type !== WORKSPACE_CHECKOUT_STREAM_TYPE) return null;
  const parsed = workspaceCheckoutSchema.safeParse(object.output);
  return parsed.success ? parsed.data : null;
}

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

export const streamViewCheckpointOpenToolSchema = z.object({
  callId: z.string().min(1),
  name: z.string().min(1).nullable(),
  startedSeq: z.number().int().positive(),
  startedAt: epochMs,
});
export type StreamViewCheckpointOpenTool = z.infer<typeof streamViewCheckpointOpenToolSchema>;

export const streamViewCheckpointUsageSchema = z.object({
  input: z.number().int().min(0),
  output: z.number().int().min(0),
  cacheRead: z.number().int().min(0),
  cacheWrite: z.number().int().min(0),
  contextTokens: z.number().int().min(0).nullable(),
  contextWindow: z.number().int().min(0).nullable(),
});
export type StreamViewCheckpointUsage = z.infer<typeof streamViewCheckpointUsageSchema>;

export const streamViewCheckpointTerminalStatusSchema = z.enum([
  'completed',
  'failed',
  'rate_limited',
]);
export type StreamViewCheckpointTerminalStatus = z.infer<
  typeof streamViewCheckpointTerminalStatusSchema
>;

export const streamViewCheckpointStateSchema = z.object({
  v: z.literal(STREAM_VIEW_CHECKPOINT_STATE_VERSION),
  viewKind: z.enum(['coordinator', 'worker']),
  foldedThroughSeq: z.number().int().positive(),
  recordCount: z.number().int().positive(),
  lastRunEpoch: z.number().int().positive(),
  lastRecordAt: epochMs,
  kindCounts: z.record(z.string(), z.number().int().min(0)),
  usage: streamViewCheckpointUsageSchema,
  models: z.array(z.string().min(1)),
  openToolCalls: z.array(streamViewCheckpointOpenToolSchema),
  lastLifecycleState: z.string().min(1).nullable(),
  lastTerminalStatus: streamViewCheckpointTerminalStatusSchema.nullable(),
});
export type StreamViewCheckpointState = z.infer<typeof streamViewCheckpointStateSchema>;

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
  'bottega',
  'dsh',
  'muse',
  'morph',
  'cybion',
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
  queuedInputs: z
    .array(z.object({ clientMessageId: nonBlankText, text: nonBlankText, at: epochMs }))
    .optional(),
  parentChiefThreadId: z.string().min(1).nullable().optional(),
  parentSessionId: recordId.nullable().optional(),
  workspaceMode: helperWorkspaceModeSchema.nullable().optional(),
  sharedWrite: z.boolean().optional(),
  queuedAt: epochMs.nullable().optional(),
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
  serviceTier: serviceTierSchema.optional(),
  fastMode: z.boolean().optional(),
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

export const streamCreateSessionResponseSchema = z.object({ session: oarSessionSchema });
export type StreamCreateSessionResponse = z.infer<typeof streamCreateSessionResponseSchema>;

export const oarWorkerDispatchRequestSchema = z.object({
  machineId: recordId.optional(),
  runtime: harnessRuntimeSchema.optional(),
  accountId: nonBlankText.max(200).optional(),
  prompt: nonBlankText.max(100_000),
  clientMessageId: nonBlankText.max(200).optional(),
  helperPolicy: helperPolicySchema.optional(),
  serviceTier: serviceTierSchema.optional(),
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

const MAX_CHECKPOINT_OPEN_TOOLS = 256;
const MAX_CHECKPOINT_MODELS = 64;

interface CheckpointTokenTotals {
  input: number;
  output: number;
  cacheRead: number;
  cacheWrite: number;
}

export interface StreamViewCheckpointAccumulator {
  foldedThroughSeq: number;
  recordCount: number;
  lastRunEpoch: number;
  lastRecordAt: number;
  kindCounts: Record<string, number>;
  usage: StreamViewCheckpointUsage;
  cumulativeUsageScopes: Map<string, CheckpointTokenTotals>;
  models: string[];
  modelSet: Set<string>;
  openToolCalls: Map<string, StreamViewCheckpointOpenTool>;
  lastLifecycleState: string | null;
  lastTerminalStatus: StreamViewCheckpointTerminalStatus | null;
}

export function createStreamViewCheckpointAccumulator(): StreamViewCheckpointAccumulator {
  return {
    foldedThroughSeq: 0,
    recordCount: 0,
    lastRunEpoch: 0,
    lastRecordAt: 0,
    kindCounts: {},
    usage: {
      input: 0,
      output: 0,
      cacheRead: 0,
      cacheWrite: 0,
      contextTokens: null,
      contextWindow: null,
    },
    cumulativeUsageScopes: new Map(),
    models: [],
    modelSet: new Set(),
    openToolCalls: new Map(),
    lastLifecycleState: null,
    lastTerminalStatus: null,
  };
}

function checkpointPlainObject(value: unknown): Record<string, unknown> | null {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : null;
}

function checkpointNonEmptyString(value: unknown): string | null {
  if (typeof value !== 'string') return null;
  const trimmed = value.trim();
  return trimmed === '' ? null : trimmed;
}

function checkpointFirstString(
  object: Record<string, unknown>,
  keys: readonly string[],
): string | null {
  for (const key of keys) {
    const value = checkpointNonEmptyString(object[key]);
    if (value !== null) return value;
  }
  return null;
}

function checkpointClampSafeInt(value: number): number {
  if (!Number.isFinite(value) || value <= 0) return 0;
  return Math.min(Number.MAX_SAFE_INTEGER, Math.trunc(value));
}

function checkpointAddSafeInt(current: number, delta: number): number {
  const safeCurrent = checkpointClampSafeInt(current);
  const safeDelta = checkpointClampSafeInt(delta);
  return safeCurrent >= Number.MAX_SAFE_INTEGER - safeDelta
    ? Number.MAX_SAFE_INTEGER
    : safeCurrent + safeDelta;
}

function checkpointNonNegInt(value: unknown): number | null {
  if (typeof value !== 'number' || !Number.isFinite(value) || value < 0) return null;
  return Math.min(Number.MAX_SAFE_INTEGER, Math.trunc(value));
}

function checkpointFirstNonNegInt(
  object: Record<string, unknown>,
  keys: readonly string[],
): number | null {
  for (const key of keys) {
    const value = checkpointNonNegInt(object[key]);
    if (value !== null) return value;
  }
  return null;
}

function checkpointRecordModel(acc: StreamViewCheckpointAccumulator, raw: unknown): void {
  const model = checkpointNonEmptyString(raw);
  if (model === null || acc.modelSet.has(model)) return;
  if (acc.models.length >= MAX_CHECKPOINT_MODELS) return;
  acc.modelSet.add(model);
  acc.models.push(model);
}

function checkpointToolNameOf(payload: Record<string, unknown>): string | null {
  const direct = checkpointFirstString(payload, ['name', 'toolName', 'tool_name']);
  if (direct !== null) return direct;
  const tool = payload.tool;
  if (typeof tool === 'string') return checkpointNonEmptyString(tool);
  const toolObj = checkpointPlainObject(tool);
  if (toolObj !== null) return checkpointFirstString(toolObj, ['name', 'toolName', 'tool_name']);
  for (const key of ['toolCall', 'tool_call', 'call']) {
    const nested = checkpointPlainObject(payload[key]);
    if (nested !== null) {
      const name = checkpointFirstString(nested, ['name', 'toolName', 'tool_name']);
      if (name !== null) return name;
    }
  }
  return checkpointFirstString(payload, ['title']);
}

function checkpointToolHasOutput(payload: Record<string, unknown>): boolean {
  const containers: Array<Record<string, unknown>> = [payload];
  for (const key of ['toolResult', 'tool_result', 'toolCall', 'tool_call', 'call']) {
    const nested = checkpointPlainObject(payload[key]);
    if (nested !== null) containers.push(nested);
  }
  const result = payload.result;
  const resultIsSentinel = result === 'ok' || result === 'failed';
  for (const container of containers) {
    for (const key of ['output', 'content', 'response']) {
      if (container[key] !== undefined) return true;
    }
    if (!resultIsSentinel && container.result !== undefined) return true;
    for (const key of ['outputDelta', 'output_delta']) {
      if (container[key] !== undefined) return true;
    }
  }
  return false;
}

function checkpointToolIsEnded(payload: Record<string, unknown>): boolean {
  const rawStatus = checkpointFirstString(payload, ['status', 'state', 'outcome', 'phase']);
  if (rawStatus !== null) {
    const lower = rawStatus.toLowerCase();
    if (
      [
        'complete',
        'completed',
        'success',
        'succeeded',
        'done',
        'error',
        'errored',
        'failure',
        'failed',
        'cancelled',
        'canceled',
        'aborted',
        'stopped',
      ].includes(lower)
    ) {
      return true;
    }
  }
  if (payload.isError === true || payload.is_error === true) return true;
  if (payload.result === 'failed' || payload.result === 'ok') return true;
  const exitCode = payload.exitCode ?? payload.exit_code;
  if (typeof exitCode === 'number' && Number.isFinite(exitCode) && exitCode !== 0) return true;
  const error = payload.error;
  if (error !== undefined && error !== null && error !== false && error !== '') return true;

  const eventKind = checkpointFirstString(payload, ['kind', 'type']);
  if (eventKind === 'tool_call_ended') return true;
  const stage = checkpointFirstString(payload, ['stage'])?.toLowerCase() ?? null;
  if (stage === 'ended') return true;

  const isStartedOrRunningStage =
    stage === 'started' ||
    stage === 'running' ||
    stage === 'progress' ||
    stage === 'input' ||
    stage === 'input_delta';
  if (!eventKind?.startsWith('tool_call_') && !isStartedOrRunningStage) {
    if (checkpointToolHasOutput(payload)) return true;
    for (const key of ['endedAt', 'ended_at', 'finishedAt', 'finished_at', 'completedAt']) {
      if (payload[key] !== undefined) return true;
    }
  }
  return false;
}

function checkpointTokenCountsOf(object: Record<string, unknown>): CheckpointTokenTotals | null {
  const input = checkpointFirstNonNegInt(object, [
    'input',
    'inputTokens',
    'input_tokens',
    'promptTokens',
    'prompt_tokens',
  ]);
  const output = checkpointFirstNonNegInt(object, [
    'output',
    'outputTokens',
    'output_tokens',
    'completionTokens',
    'completion_tokens',
  ]);
  const cacheRead = checkpointFirstNonNegInt(object, [
    'cacheRead',
    'cache_read',
    'cacheReadTokens',
    'cache_read_input_tokens',
  ]);
  const cacheWrite = checkpointFirstNonNegInt(object, [
    'cacheWrite',
    'cache_write',
    'cacheWriteTokens',
    'cache_write_input_tokens',
  ]);
  if (input === null && output === null && cacheRead === null && cacheWrite === null) return null;
  return {
    input: input ?? 0,
    output: output ?? 0,
    cacheRead: cacheRead ?? 0,
    cacheWrite: cacheWrite ?? 0,
  };
}

function checkpointTerminalStatusValue(value: unknown): StreamViewCheckpointTerminalStatus | null {
  const raw = checkpointNonEmptyString(value)?.toLowerCase();
  if (raw === undefined) return null;
  if (raw === 'completed' || raw === 'complete' || raw === 'done') return 'completed';
  if (raw === 'failed' || raw === 'failure' || raw === 'error') return 'failed';
  if (raw === 'rate_limited' || raw === 'rate-limited' || raw === 'ratelimited') {
    return 'rate_limited';
  }
  return null;
}

function checkpointTerminalStatusOf(
  payload: Record<string, unknown>,
): StreamViewCheckpointTerminalStatus | null {
  const keys = ['status', 'state', 'outcome', 'phase', 'failure', 'code'] as const;
  for (const key of keys) {
    const found = checkpointTerminalStatusValue(payload[key]);
    if (found !== null) return found;
  }
  const nested = checkpointPlainObject(payload.outcome);
  if (nested !== null) {
    for (const key of keys) {
      const found = checkpointTerminalStatusValue(nested[key]);
      if (found !== null) return found;
    }
  }
  return null;
}

export function foldStreamViewCheckpointRecord(
  acc: StreamViewCheckpointAccumulator,
  record: StreamRecord,
): void {
  acc.foldedThroughSeq = record.globalSeq;
  acc.recordCount += 1;
  acc.lastRunEpoch = record.runEpoch;
  acc.lastRecordAt = record.at;
  acc.kindCounts[record.kind] = (acc.kindCounts[record.kind] ?? 0) + 1;

  const payload = checkpointPlainObject(record.payload);
  if (payload === null) return;

  if (record.kind === 'tool') {
    const callId = checkpointFirstString(payload, [
      'callId',
      'call_id',
      'toolCallId',
      'tool_call_id',
      'id',
    ]);
    if (callId !== null) {
      if (checkpointToolIsEnded(payload)) {
        acc.openToolCalls.delete(callId);
      } else {
        const name = checkpointToolNameOf(payload);
        const existing = acc.openToolCalls.get(callId);
        if (existing !== undefined) {
          if (existing.name === null && name !== null) {
            acc.openToolCalls.set(callId, { ...existing, name });
          }
        } else {
          if (acc.openToolCalls.size >= MAX_CHECKPOINT_OPEN_TOOLS) {
            const oldestKey = acc.openToolCalls.keys().next().value;
            if (oldestKey !== undefined) acc.openToolCalls.delete(oldestKey);
          }
          acc.openToolCalls.set(callId, {
            callId,
            name,
            startedSeq: record.globalSeq,
            startedAt: record.at,
          });
        }
      }
    }
    return;
  }

  if (record.kind === 'usage') {
    let usageObj: Record<string, unknown> | null = null;
    for (const key of ['usage', 'tokenUsage', 'token_usage', 'modelUsage', 'model_usage']) {
      usageObj = checkpointPlainObject(payload[key]);
      if (usageObj !== null) break;
    }
    const contextObj =
      checkpointPlainObject(usageObj?.context) ??
      checkpointPlainObject(payload.context) ??
      checkpointPlainObject(payload.contextUsage) ??
      checkpointPlainObject(payload.context_usage);
    const ctxTokens =
      contextObj !== null
        ? checkpointFirstNonNegInt(contextObj, [
            'tokens',
            'used',
            'contextTokens',
            'context_tokens',
          ])
        : ((usageObj === null
            ? null
            : checkpointFirstNonNegInt(usageObj, ['used', 'contextTokens', 'context_tokens'])) ??
          checkpointFirstNonNegInt(payload, ['used', 'contextTokens', 'context_tokens']));
    if (ctxTokens !== null) {
      acc.usage.contextTokens = Math.min(
        Number.MAX_SAFE_INTEGER,
        Math.max(acc.usage.contextTokens ?? 0, ctxTokens),
      );
    }
    const ctxWindow =
      contextObj !== null
        ? checkpointFirstNonNegInt(contextObj, ['contextWindow', 'context_window', 'size'])
        : ((usageObj === null
            ? null
            : checkpointFirstNonNegInt(usageObj, ['contextWindow', 'context_window', 'size'])) ??
          checkpointFirstNonNegInt(payload, ['contextWindow', 'context_window', 'size']));
    if (ctxWindow !== null) {
      acc.usage.contextWindow = Math.min(
        Number.MAX_SAFE_INTEGER,
        Math.max(acc.usage.contextWindow ?? 0, ctxWindow),
      );
    }
    const model =
      (usageObj === null ? null : checkpointFirstString(usageObj, ['model'])) ??
      checkpointFirstString(payload, ['model', 'modelId', 'model_id']);
    checkpointRecordModel(acc, model);

    const cumulativeTokensObj = checkpointPlainObject(usageObj?.tokens);
    if (cumulativeTokensObj !== null) {
      const total = checkpointTokenCountsOf(cumulativeTokensObj);
      if (total !== null) {
        const runtimeSessionId =
          typeof payload.runtimeSessionId === 'string' ? payload.runtimeSessionId : '';
        const agentPath = Array.isArray(payload.agentPath) ? payload.agentPath.join('/') : '';
        const scopeKey = `${record.runEpoch}:${runtimeSessionId}:${agentPath}`;
        const prev = acc.cumulativeUsageScopes.get(scopeKey) ?? {
          input: 0,
          output: 0,
          cacheRead: 0,
          cacheWrite: 0,
        };
        acc.usage.input = checkpointAddSafeInt(
          acc.usage.input,
          total.input >= prev.input ? total.input - prev.input : total.input,
        );
        acc.usage.output = checkpointAddSafeInt(
          acc.usage.output,
          total.output >= prev.output ? total.output - prev.output : total.output,
        );
        acc.usage.cacheRead = checkpointAddSafeInt(
          acc.usage.cacheRead,
          total.cacheRead >= prev.cacheRead ? total.cacheRead - prev.cacheRead : total.cacheRead,
        );
        acc.usage.cacheWrite = checkpointAddSafeInt(
          acc.usage.cacheWrite,
          total.cacheWrite >= prev.cacheWrite
            ? total.cacheWrite - prev.cacheWrite
            : total.cacheWrite,
        );
        acc.cumulativeUsageScopes.set(scopeKey, total);
      }
    } else {
      const perCall = checkpointTokenCountsOf(usageObj ?? payload);
      if (perCall !== null) {
        acc.usage.input = checkpointAddSafeInt(acc.usage.input, perCall.input);
        acc.usage.output = checkpointAddSafeInt(acc.usage.output, perCall.output);
        acc.usage.cacheRead = checkpointAddSafeInt(acc.usage.cacheRead, perCall.cacheRead);
        acc.usage.cacheWrite = checkpointAddSafeInt(acc.usage.cacheWrite, perCall.cacheWrite);
      }
    }
    return;
  }

  if (record.kind === 'lifecycle') {
    if (payload.event === 'model') {
      checkpointRecordModel(acc, payload.model);
    }
    const state = checkpointFirstString(payload, [
      'state',
      'status',
      'lifecycle',
      'event',
      'to',
      'kind',
      'type',
    ]);
    if (state !== null) acc.lastLifecycleState = state;
  }

  if (record.kind === 'lifecycle' || record.kind === 'error') {
    const terminal = checkpointTerminalStatusOf(payload);
    if (terminal !== null) acc.lastTerminalStatus = terminal;
  }
}

export function snapshotStreamViewCheckpointState(
  acc: StreamViewCheckpointAccumulator,
  viewKind: StreamViewCheckpoint['viewKind'],
): StreamViewCheckpointState {
  return streamViewCheckpointStateSchema.parse({
    v: STREAM_VIEW_CHECKPOINT_STATE_VERSION,
    viewKind,
    foldedThroughSeq: acc.foldedThroughSeq,
    recordCount: acc.recordCount,
    lastRunEpoch: acc.lastRunEpoch,
    lastRecordAt: acc.lastRecordAt,
    kindCounts: { ...acc.kindCounts },
    usage: { ...acc.usage },
    models: [...acc.models],
    openToolCalls: [...acc.openToolCalls.values()].map((tool) => ({ ...tool })),
    lastLifecycleState: acc.lastLifecycleState,
    lastTerminalStatus: acc.lastTerminalStatus,
  });
}

export function materializeStreamViewCheckpointState(
  records: readonly StreamRecord[],
  viewKind: StreamViewCheckpoint['viewKind'],
): StreamViewCheckpointState | null {
  if (records.length === 0) return null;
  const acc = createStreamViewCheckpointAccumulator();
  for (const record of records) {
    foldStreamViewCheckpointRecord(acc, record);
  }
  return snapshotStreamViewCheckpointState(acc, viewKind);
}
