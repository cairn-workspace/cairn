import { randomUUID } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import {
  accountVendorOfHarnessRuntime,
  askUserQuestionSchema,
  conversationModelBodySchema,
  type MachineOarWorkerControlAction,
  type MachineOarWorkerControlResultBody,
  machineOarHelperAdmitRequestSchema,
  machineOarHelperAdmitResponseSchema,
  machineOarHelperReopenRequestSchema,
  machineOarHelperReopenResponseSchema,
  machineOarHelperReportRequestSchema,
  machineOarHelperReportResponseSchema,
  machineOarHelperWaitSlotRequestSchema,
  machineOarHelperWaitSlotResponseSchema,
  machineOarSessionStatusBodySchema,
  machineOarWorkerControlEventSchema,
  machineOarWorkerControlResultBodySchema,
  machineOarWorkerCredentialRequestSchema,
  machineOarWorkerCredentialResponseSchema,
  nonBlankText,
  OAR_WORKER_ASK_PARKED_REASON,
  oarHandoffTargetsResponseSchema,
  oarQuestionParkMsForRuntime,
  oarSessionAccountSwitchRequestSchema,
  oarSessionAccountSwitchResponseSchema,
  oarSessionEventsQuerySchema,
  oarSessionListQuerySchema,
  oarSessionListResponseSchema,
  oarWorkerDispatchRequestSchema,
  oarWorkerInputRequestSchema,
  quotaGroupOfModel,
  recordId,
  redactSecrets,
  type StreamRecord,
  type StreamServerEvent,
  type StreamViewCheckpoint,
  sleep,
  streamAppendRequestSchema,
  streamCreateSessionRequestSchema,
  streamCreateSessionResponseSchema,
  streamReadQuerySchema,
  streamServerEventSchema,
  streamWriteCheckpointRequestSchema,
  streamWriteCheckpointResponseSchema,
} from '@cairn/shared';
import { and, desc, eq, isNull, or } from 'drizzle-orm';
import { type Context, Hono } from 'hono';
import { z } from 'zod';
import type { AppContext } from '../context.js';
import { attachment, chiefThread, machine, project, session, todo } from '../db/schema.js';
import { HttpError, notFound, parseWith } from '../lib/errors.js';
import { nowMs } from '../lib/ids.js';
import { openSseStream } from '../lib/sse-headers.js';
import { emitOarWorkerSessionSpans } from '../runtime-otel.js';
import { proposalCardId } from '../services/actions/action-proposals.js';
import { attachOarWorkerFile } from '../services/conversations/agent-attachments.js';
import { normalizeAttachmentIdRef } from '../services/conversations/attachment-authorization.js';
import {
  setWorkerSessionModel,
  workerSessionModel,
} from '../services/conversations/conversation-model.js';
import {
  chiefQuestionWakeups,
  hasPendingParkedOarQuestion,
  parkPendingOarQuestionsForSession,
  publishQuestion,
  readQuestion,
  writeQuestion,
} from '../services/coordinator/coordinator-question-store.js';
import {
  connectorToolDescriptorsForTeam,
  executeConnectorToolCall,
} from '../services/integrations/connector-broker.js';
import {
  connectorSlugs,
  mcpConnectorDepsOf,
  stdioMcpServerSpecs,
} from '../services/integrations/mcp-servers.js';
import { openGrantedSecretValue, recordSecretAudit } from '../services/integrations/secrets.js';
import { recordSkillUses, runReflexionCycle } from '../services/integrations/skill-lifecycle.js';
import {
  listSkillFiles,
  readSkillFile,
  resolveLocalSkill,
} from '../services/integrations/skills.js';
import { switchOarSessionAccount } from '../services/machines/machine-accounts.js';
import { publishLinkedTodo } from '../services/machines/runner-offline.js';
import {
  admitOrQueueHelper,
  cascadeStopHelpersForParent,
  notifyHelperSlotChange,
  promoteNextQueuedHelper,
  recordHelperReport,
  reopenHelperSessionForTurn,
  resolveMaxRunningHelpers,
  waitForHelperSlotChange,
} from '../services/oar/hierarchical-workers.js';
import {
  closeOarWorkerCardsForSession,
  forwardOarApproval,
  forwardOarQuestion,
  isCoordinatorWatchedWorker,
  OAR_LIFECYCLE_OUTCOMES,
  type OarLifecycleOutcome,
  oarLifecycleTargetOf,
  oarQuestionAnswerText,
  resolveOarTargetThread,
  routeOarLifecycleOutcome,
} from '../services/oar/oar-control-plane-hooks.js';
import { resolveOarSessionGitCredential } from '../services/oar/oar-git-credential.js';
import { buildPiAgentCredential } from '../services/oar/oar-pi-agent-dir.js';
import {
  handoffOarSession,
  type OarHandoffRequest,
  oarHandoffRequestSchema,
  oarHandoffTargets,
} from '../services/oar/oar-session-handoff.js';
import { compactWorkerStreamRecords } from '../services/oar/oar-stream-compact.js';
import {
  admitOarSessionWrite,
  type OarStreamStore,
  StreamSequenceConflictError,
  StreamSequenceGapError,
} from '../services/oar/oar-stream-store.js';
import {
  allowedPiProviderIds,
  cancelPendingOarSessionFollowups,
  clearPendingOarWorkerInput,
  confirmPendingOarWorkerInput,
  dispatchOarWorker,
  disposeWarmWorkersWithoutRunner,
  drainOarSessionFollowups,
  grantWorkerAttachments,
  hasPendingQuestionFollowup,
  isDeterministicDispatchError,
  markOarFollowupDeliveredFromRecord,
  markOarFollowupInputRejected,
  markOarFollowupsDeliveredForEpoch,
  noteOarFollowupUserEchoFromRecord,
  providerIdOfModel,
  recordDeterministicDispatchFailure,
  relayOarWorkerInput,
  reopenTodoForFollowup,
  resolveWorkerRoute,
  resumeRelayedFollowupsOnTerminalStatus,
} from '../services/oar/oar-worker-dispatch.js';
import {
  oarHandoffDepsOf,
  oarStreamStoreOf,
  oarWorkerDispatchOf,
} from '../services/oar/oar-worker-dispatch-context.js';
import {
  parkOarWorkerTodoForQuestion,
  reconcileOpeningWorkerSessions,
  settleOarWorkerTodoStopped,
  surfaceWorkerSessionAttachments,
  syncOarWorkerTodoStatus,
  todoPhaseForWorkerSessionStatus,
  wakeThreadOf,
  workerTurnNeedsOwner,
} from '../services/oar/oar-worker-todo-sync.js';
import { testWaitingTasksOfProject } from '../services/projects/main-catch-up.js';
import { assertProjectWritable } from '../services/projects/project-writable.js';
import {
  holdAccountUntilQuotaReset,
  noteConfirmedQuotaLimitOnAppend,
  settleAutomaticAccountSwitchOnTurnEnd,
  suspendAccountOnProviderVerdict,
  withOarSessionAccount,
} from '../services/providers/automatic-account-switch.js';
import type { ProviderFailureEvidence } from '../services/providers/provider-state-machine.js';
import {
  applyOarQuotaWait,
  isQuotaOrRateLimitError,
  quotaResetsAtOf,
} from '../services/providers/quota-wait.js';
import { workPolicyFor } from '../services/providers/routing-rules.js';
import { settleAutomationRun } from '../services/schedules/automation-pipeline.js';
import {
  recordScheduledSessionFailure,
  settleScheduledSessionCompletion,
} from '../services/schedules/schedules.js';
import { createSerialConnection, SSE_MAX_PENDING_WRITES } from '../services/system/events.js';
import { isEndedOarSessionStatus, sendOarWorkerControl } from '../services/tasks/queued-send.js';
import {
  advanceMergeQueueOfSession,
  endMergeOfStoppedSession,
  settleOarSessionShipIfPending,
  startOarSessionShip,
} from '../services/tasks/task-ship.js';
import { getTodo, oarFailureReasonOf, readOarStreamTail } from '../services/tasks/todo-read.js';
import { jsonBody, svcOf } from './helpers.js';

export { oarStreamStoreOf, oarWorkerDispatchOf };

export function oarWorkerTodoSyncDepsOf(ctx: AppContext) {
  return {
    db: ctx.db,
    hub: ctx.hub,
    user: ctx.user,
    machineHub: ctx.machineHub,
    ...(ctx.convHub !== undefined ? { convHub: ctx.convHub } : {}),
    store: oarStreamStoreOf(ctx),
    homeDir: ctx.homeDir,
    dataDir: ctx.dataDir,
    attachmentsDir: ctx.attachmentsDir,
    dispatchDeps: oarWorkerDispatchOf(ctx),
  };
}

function payloadText(value: unknown): string {
  if (typeof value === 'string') return value;
  if (Array.isArray(value)) return value.map(payloadText).join('');
  if (value !== null && typeof value === 'object') {
    const record = value as Record<string, unknown>;
    for (const key of ['text', 'content', 'message']) {
      const text = payloadText(record[key]);
      if (text !== '') return text;
    }
  }
  return '';
}

function latestAssistantStreamText(store: OarStreamStore, sessionId: string): string {
  for (const record of [...store.readAll(sessionId)].reverse()) {
    if (record.kind !== 'assistant') continue;
    const text = payloadText(record.payload).trim();
    if (text !== '') return text;
  }
  return '';
}

const oarHostToolSessionBindingShape = {
  sessionId: z.string().min(1).max(256),
  runEpoch: z.number().int().positive(),
};

const oarHostToolSecretBodySchema = z.object({
  ...oarHostToolSessionBindingShape,
  requestId: z.string().min(1).max(256),
  name: z.string().min(1).max(200),
});

const oarSessionModelBodySchema = z.object({
  model: nonBlankText.optional(),
  effort: nonBlankText.optional(),
});

const oarSideQuestionBodySchema = z.object({
  question: nonBlankText,
  model: nonBlankText.optional(),
});

const oarWorkerDispatchBodySchema = oarWorkerDispatchRequestSchema.extend({
  projectId: recordId.optional(),
});

const oarHostToolQuestionBodySchema = z.object({
  ...oarHostToolSessionBindingShape,
  requestId: z.string().min(1).max(256),
  questions: z.array(askUserQuestionSchema).min(1).max(4),
  provenance: z.string().max(200).optional(),
  askedFor: z.array(z.string().max(256)).max(20).optional(),
});
const oarHostToolApprovalBodySchema = z.object({
  ...oarHostToolSessionBindingShape,
  requestId: z.string().min(1).max(256),
  text: z.string().max(2000).optional(),
  type: z.string().max(200).optional(),
});

const oarHostToolAttachmentBodySchema = z.object({
  ...oarHostToolSessionBindingShape,
  requestId: z.string().min(1).max(256),
  fileName: z.string().min(1).max(512),
  caption: z.string().max(2000).optional(),
  contentBase64: z.string().min(1),
  threadId: recordId.optional(),
});

const oarHostToolConnectorListBodySchema = z.object({
  ...oarHostToolSessionBindingShape,
});

const oarHostToolConnectorCallBodySchema = z.object({
  ...oarHostToolSessionBindingShape,
  requestId: z.string().min(1).max(256),
  toolName: z.string().min(1).max(256),
  arguments: z.record(z.string(), z.unknown()).default({}),
});

interface PendingWorkerControl {
  resolve: (body: MachineOarWorkerControlResultBody) => void;
  reject: (err: Error) => void;
  timer: ReturnType<typeof setTimeout>;
}

const pendingWorkerControls: Record<string, PendingWorkerControl> = {};

async function dispatchOarWorkerControlWithResult(
  ctx: AppContext,
  sessionId: string,
  payload: MachineOarWorkerControlAction,
  timeoutMs = 20_000,
): Promise<MachineOarWorkerControlResultBody> {
  const row = sessionRow(ctx, sessionId);
  if (!row || row.teamId !== ctx.team.id) throw notFound(`OAR session ${sessionId}`);
  const machineId = row.machineId;
  if (!machineId || !ctx.machineHub.isConnected(machineId)) {
    throw new HttpError(409, 'OAR runner is offline');
  }
  const requestId = `ctrl-${randomUUID()}`;
  const event = machineOarWorkerControlEventSchema.parse({
    type: 'oar.worker.control',
    requestId,
    sessionId,
    runEpoch: row.runEpoch,
    ...(row.runtime ? { runtime: row.runtime } : {}),
    ...(row.runtimeSessionId ? { runtimeSessionId: row.runtimeSessionId } : {}),
    payload,
  });
  return new Promise<MachineOarWorkerControlResultBody>((resolve, reject) => {
    const timer = setTimeout(() => {
      delete pendingWorkerControls[requestId];
      reject(new HttpError(504, `OAR worker control ${payload.action} timed out`));
    }, timeoutMs);
    pendingWorkerControls[requestId] = { resolve, reject, timer };
    if (!ctx.machineHub.sendToMachine(machineId, event)) {
      clearTimeout(timer);
      delete pendingWorkerControls[requestId];
      reject(new HttpError(409, 'OAR runner is offline'));
    }
  });
}

function oarControlPlaneDepsOf(ctx: AppContext) {
  return {
    db: ctx.db,
    hub: ctx.hub,
    store: oarStreamStoreOf(ctx),
    ...(ctx.convHub !== undefined ? { convHub: ctx.convHub } : {}),
    user: ctx.user,
    ...(ctx.vapidKeys !== undefined ? { vapidKeys: ctx.vapidKeys } : {}),
  };
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

const TEARDOWN_ERROR_EVENTS = new Set(['exited', 'cleanup']);

/**
 * The one place quota and rate-limit evidence is recognised. A 429 or quota wording on any
 * non-auth failure is `quota`; an auth failure keeps its own verdict.
 */
function providerFailureEvidenceOf(
  payload: Record<string, unknown>,
  now: number = nowMs(),
): Omit<ProviderFailureEvidence, 'provider' | 'credentialFingerprint'> {
  const credential = payload.credential;
  const status = typeof payload.status === 'number' ? payload.status : null;
  const reason =
    typeof payload.reason === 'string'
      ? payload.reason
      : typeof payload.message === 'string'
        ? payload.message
        : typeof payload.error === 'string'
          ? payload.error
          : null;
  const rawFailure =
    typeof payload.failure === 'string'
      ? payload.failure
      : typeof payload.code === 'string'
        ? payload.code
        : 'provider';
  const failure =
    rawFailure !== 'auth' &&
    rawFailure !== 'quota' &&
    rawFailure !== 'rate_limited' &&
    isQuotaOrRateLimitError(payload)
      ? 'quota'
      : rawFailure;
  const explicitResetsAt =
    typeof payload.resetsAt === 'string' || typeof payload.resetsAt === 'number'
      ? payload.resetsAt
      : null;
  const parsedResetsAt =
    explicitResetsAt ??
    quotaResetsAtOf(payload, now) ??
    (typeof payload.retryAfterMs === 'number' &&
    Number.isFinite(payload.retryAfterMs) &&
    payload.retryAfterMs > 0
      ? now + Math.trunc(payload.retryAfterMs)
      : null);
  return {
    failure,
    credential: credential === 'missing' || credential === 'rejected' ? credential : null,
    status,
    reason,
    resetsAt: parsedResetsAt,
    rateLimitType: typeof payload.rateLimitType === 'string' ? payload.rateLimitType : null,
    appealUrl: typeof payload.appealUrl === 'string' ? payload.appealUrl : null,
    verificationUrl: typeof payload.verificationUrl === 'string' ? payload.verificationUrl : null,
  };
}

/**
 * A turn boundary, a rejected control, or an explicit failure carries the provider's own
 * verdict. Teardown records (`exited`, `cleanup`) are collateral: they describe how the
 * subprocess ended, not why the turn failed.
 */
function isStructuredProviderRecord(record: StreamRecord): boolean {
  if (!isPlainObject(record.payload) || isSubagentRecord(record.payload)) return false;
  const payload = record.payload;
  const event = typeof payload.event === 'string' ? payload.event : undefined;
  if (event !== undefined && TEARDOWN_ERROR_EVENTS.has(event)) return false;
  if (record.kind === 'lifecycle') return event === 'turn_ended';
  if (record.kind !== 'error') return false;
  if (event === 'turn_ended' || event === 'control_rejected') return true;
  return typeof payload.failure === 'string' || typeof payload.code === 'string';
}

function isSubagentRecord(payload: Record<string, unknown>): boolean {
  return Array.isArray(payload.agentPath) && payload.agentPath.length > 0;
}

function isFallbackErrorRecord(record: StreamRecord): boolean {
  if (record.kind !== 'error' || !isPlainObject(record.payload)) return false;
  if (isSubagentRecord(record.payload)) return false;
  const event = record.payload.event;
  if (event === 'runner_refused') return false;
  return typeof event !== 'string' || !TEARDOWN_ERROR_EVENTS.has(event);
}

/**
 * Read the provider failure a worker already wrote to its stream. Terminal `/status`
 * transitions carry no failure fields, so the stream is the only source of truth. Stream
 * order (array position) decides the winner, never wall-clock `at`. The newest structured
 * record wins; a later successful turn clears an earlier failure even within one millisecond.
 * Teardown errors are skipped so a quota/auth verdict is not overwritten by the exit code.
 */
function workerProviderFailureOf(
  records: readonly StreamRecord[],
): Omit<ProviderFailureEvidence, 'provider' | 'credentialFingerprint'> | null {
  let fallback: StreamRecord | undefined;
  for (let index = records.length - 1; index >= 0; index -= 1) {
    const record = records[index];
    if (record === undefined) continue;
    if (!isStructuredProviderRecord(record)) {
      if (fallback === undefined && isFallbackErrorRecord(record)) fallback = record;
      continue;
    }
    const payload = record.payload as Record<string, unknown>;
    const outcome = typeof payload.outcome === 'string' ? payload.outcome : payload.state;
    if (record.kind === 'lifecycle' && outcome !== 'failed') {
      // A successful turn clears earlier failures, but an error written after it belongs to a
      // later turn that has not reached a boundary yet.
      return fallback !== undefined && isPlainObject(fallback.payload)
        ? providerFailureEvidenceOf(fallback.payload)
        : null;
    }
    return providerFailureEvidenceOf(payload);
  }
  return fallback !== undefined && isPlainObject(fallback.payload)
    ? providerFailureEvidenceOf(fallback.payload)
    : null;
}

function workerProviderKey(ctx: AppContext, row: typeof session.$inferSelect): string {
  const model = oarStreamStoreOf(ctx).readSessionMetadata(row.id)?.model;
  // Only pi writes `${provider}/${modelId}`; other runtimes store a bare model id that may
  // itself contain a slash.
  return row.runtime === 'pi' && typeof model === 'string' && model.indexOf('/') > 0
    ? model.slice(0, model.indexOf('/'))
    : row.runtime;
}

function recordWorkerFailure(
  ctx: AppContext,
  row: typeof session.$inferSelect,
  evidence: Omit<ProviderFailureEvidence, 'provider' | 'credentialFingerprint'>,
): void {
  try {
    const meta = oarStreamStoreOf(ctx).readSessionMetadata(row.id);
    const provider = workerProviderKey(ctx, row);
    const vendor = accountVendorOfHarnessRuntime(row.runtime);
    const quotaGroup = vendor !== null ? quotaGroupOfModel(vendor, meta?.model) : null;
    const accountId = meta?.accountId?.trim() || undefined;
    const enriched = {
      ...evidence,
      ...(row.machineId !== null ? { machineId: row.machineId } : {}),
      ...(accountId !== undefined ? { accountId } : {}),
      ...(quotaGroup !== null ? { quotaGroup } : {}),
    };
    ctx.providerCredentialStateMachine.recordFailure({
      provider,
      credentialFingerprint: `${row.teamId}:${provider}`,
      ...enriched,
    });
    if (row.machineId !== null) {
      ctx.providerCredentialStateMachine.recordFailure({
        provider,
        credentialFingerprint: `${row.teamId}:${provider}:${row.machineId}`,
        ...enriched,
      });
    }
  } catch (error) {
    ctx.logger?.warn(
      {
        component: 'oar-credential',
        event: 'worker_provider_state_failed',
        err: error,
        sessionId: row.id,
      },
      'OAR worker provider state update failed',
    );
  }
}

function latestErrorPayloadOf(records: readonly StreamRecord[]): Record<string, unknown> {
  for (let index = records.length - 1; index >= 0; index -= 1) {
    const record = records[index];
    if (record?.kind === 'error' && isPlainObject(record.payload)) {
      return record.payload;
    }
  }
  return {};
}

function recordWorkerProviderFailure(ctx: AppContext, row: typeof session.$inferSelect): void {
  let evidence: ReturnType<typeof workerProviderFailureOf>;
  try {
    evidence = workerProviderFailureOf(oarStreamStoreOf(ctx).readAll(row.id));
  } catch (error) {
    ctx.logger?.warn(
      {
        component: 'oar-credential',
        event: 'worker_provider_state_failed',
        err: error,
        sessionId: row.id,
      },
      'OAR worker provider state update failed',
    );
    return;
  }
  if (row.status === 'rate_limited') {
    // The session itself says rate limited, whatever the stream wording was; only an auth
    // verdict outranks it.
    const base = evidence ?? providerFailureEvidenceOf({});
    recordWorkerFailure(ctx, row, base.failure === 'auth' ? base : { ...base, failure: 'quota' });
    return;
  }
  if (evidence !== null) recordWorkerFailure(ctx, row, evidence);
}

function isOarLifecycleOutcome(status: string): status is OarLifecycleOutcome {
  return (OAR_LIFECYCLE_OUTCOMES as readonly string[]).includes(status);
}

type OarQuestionResolution =
  | {
      kind: 'answered';
      content: {
        questions: readonly { header: string; question: string }[];
        answers:
          | readonly {
              text?: string | undefined;
              choices?: readonly string[] | undefined;
              attachments?: readonly string[] | undefined;
            }[]
          | null;
      };
    }
  | { kind: 'cancelled' }
  | { kind: 'parked' }
  | { kind: 'closed' };

async function waitForOarQuestionResolution(
  ctx: AppContext,
  input: {
    sessionId: string;
    threadId: string;
    requestId: string;
    parkMs: number;
    signal?: AbortSignal;
  },
): Promise<OarQuestionResolution> {
  const deadline = Date.now() + Math.max(0, input.parkMs);
  for (;;) {
    const content = readQuestion(ctx.db, input.threadId, input.requestId);
    if (content?.status === 'answered' && content.answers !== null) {
      return { kind: 'answered', content };
    }
    if (content?.status === 'cancelled') return { kind: 'cancelled' };
    if (content !== null && content.status === 'pending' && content.parkedAt !== undefined) {
      return { kind: 'parked' };
    }
    const row = ctx.db
      .select({ status: session.status })
      .from(session)
      .where(eq(session.id, input.sessionId))
      .get();
    if (
      row === undefined ||
      isEndedOarSessionStatus(row.status) ||
      row.status === 'stopping' ||
      row.status === 'disposed'
    ) {
      return { kind: 'closed' };
    }
    const now = Date.now();
    if (
      content !== null &&
      content.status === 'pending' &&
      (content.parkedAt !== undefined || input.signal?.aborted === true || now >= deadline)
    ) {
      if (content.parkedAt === undefined) {
        writeQuestion(
          ctx.db,
          input.threadId,
          input.requestId,
          { ...content, parkedAt: nowMs() },
          nowMs(),
        );
        publishQuestion(oarControlPlaneDepsOf(ctx), input.threadId, input.requestId);
      }
      return { kind: 'parked' };
    }
    const waitMs = Math.min(400, Math.max(1, deadline - now));
    await chiefQuestionWakeups.wait(input.requestId, waitMs, input.signal);
  }
}

export interface CoordinatorStreamRecordsOptions {
  sessionId: string;
  runEpoch?: number;
  firstOarSeq?: number;
  firstGlobalSeq?: number;
}

/**
 * Bounded read window for Coordinator thread records. `viewKind` is fixed by the route,
 * so the shared `streamReadQuerySchema` is not reusable; the bounds otherwise match it.
 */
const coordinatorRecordsQuerySchema = z
  .object({
    afterSeq: z.coerce.number().int().min(0).optional(),
    beforeSeq: z.coerce.number().int().positive().optional(),
    limit: z.coerce.number().int().positive().max(1000).default(200),
  })
  .refine((query) => query.afterSeq === undefined || query.beforeSeq === undefined, {
    message: 'afterSeq and beforeSeq are exclusive windows',
    path: ['beforeSeq'],
  });

export function projectCoordinatorEntriesToStreamRecords(
  entries: readonly StreamRecord[],
  options: CoordinatorStreamRecordsOptions,
): StreamRecord[] {
  const runEpoch = options.runEpoch ?? 1;
  const firstGlobalSeq = options.firstGlobalSeq ?? 1;
  return entries.map((record, index) => ({
    ...record,
    sessionId: options.sessionId,
    runEpoch,
    globalSeq: firstGlobalSeq + index,
  }));
}

function sessionRow(ctx: AppContext, sessionId: string) {
  return ctx.db.select().from(session).where(eq(session.id, sessionId)).get();
}

function machineRow(ctx: AppContext, machineId: string) {
  const row = ctx.db.select().from(machine).where(eq(machine.id, machineId)).all()[0];
  if (!row) throw new HttpError(401, 'unauthorized');
  return row;
}

function machineSession(ctx: AppContext, c: Context, sessionId: string) {
  const machineId = c.get('authenticatedMachineId');
  const row = sessionRow(ctx, sessionId);
  const runner = machineRow(ctx, machineId);
  if (!row || row.teamId !== runner.teamId || row.machineId !== runner.id) {
    throw new HttpError(404, `OAR session ${sessionId} not found`, undefined, {
      code: 'session_not_found',
    });
  }
  return { row, runner };
}

function assertThreadInTeam(ctx: AppContext, teamId: string, threadId: string): void {
  if (
    ctx.db
      .select({ id: chiefThread.id })
      .from(chiefThread)
      .where(and(eq(chiefThread.id, threadId), eq(chiefThread.teamId, teamId)))
      .get() === undefined
  ) {
    throw new HttpError(404, 'thread not found');
  }
}

function hostToolWorkerSession(
  ctx: AppContext,
  runner: { id: string; teamId: string },
  body: { sessionId: string; runEpoch: number },
) {
  const row = sessionRow(ctx, body.sessionId);
  if (row?.kind !== 'worker' || row.teamId !== runner.teamId || row.machineId !== runner.id) {
    throw new HttpError(404, `OAR session ${body.sessionId} not found`, undefined, {
      code: 'session_not_found',
    });
  }
  admitOarSessionWrite(row, body.runEpoch);
  return row;
}

function appendError(error: unknown): never {
  if (error instanceof StreamSequenceConflictError) {
    throw new HttpError(409, error.message, 'stream_sequence_conflict');
  }
  if (error instanceof StreamSequenceGapError) {
    throw new HttpError(409, error.message, 'stream_sequence_gap', {
      expectedSeq: error.expectedSeq,
      actualSeq: error.actualSeq,
    });
  }
  throw error;
}

export function registerMachineOarStreamRoutes(app: Hono, ctx: AppContext): void {
  app.post('/api/machine/oar/sessions', async (c) => {
    const runner = machineRow(ctx, c.get('authenticatedMachineId'));
    const body = parseWith(streamCreateSessionRequestSchema, await jsonBody(c), 'body');
    if (body.teamId !== runner.teamId)
      throw new HttpError(403, 'machine cannot create a session for another team');
    const created = await oarStreamStoreOf(ctx).createSession({
      teamId: runner.teamId,
      kind: body.kind,
      runtime: body.runtime,
      ...(body.runtimeSessionId !== undefined ? { runtimeSessionId: body.runtimeSessionId } : {}),
      ...(body.checkpointEveryRecords !== undefined
        ? { checkpointEveryRecords: body.checkpointEveryRecords }
        : {}),
      machineId: runner.id,
    });
    return c.json(streamCreateSessionResponseSchema.parse({ session: created }));
  });

  app.post('/api/machine/oar/helpers/admit', async (c) => {
    const runner = machineRow(ctx, c.get('authenticatedMachineId'));
    const body = parseWith(machineOarHelperAdmitRequestSchema, await jsonBody(c), 'body');
    const parentRow = sessionRow(ctx, body.parentSessionId);
    if (!parentRow || parentRow.teamId !== runner.teamId || parentRow.machineId !== runner.id) {
      return c.json(
        machineOarHelperAdmitResponseSchema.parse({
          outcome: 'rejected',
          code: 'parent_not_found',
          reason: `parent session ${body.parentSessionId} was not found`,
        }),
      );
    }
    if (parentRow.kind !== 'helper') {
      admitOarSessionWrite(parentRow, body.parentRunEpoch);
    }
    const result = admitOrQueueHelper(ctx.db, {
      teamId: runner.teamId,
      parentSessionId: body.parentSessionId,
      machineId: runner.id,
      runtime: body.runtime,
      workspaceMode: body.workspaceMode,
      maxRunningHelpers: resolveMaxRunningHelpers(ctx.maxRunningHelpers),
      isMeteredApiKey: body.isMeteredApiKey === true,
      meteredApproved: body.meteredApproved === true,
      ...(body.model !== undefined ? { model: body.model } : {}),
    });
    if (result.outcome === 'rejected') {
      return c.json(machineOarHelperAdmitResponseSchema.parse(result));
    }
    const createdRow = sessionRow(ctx, result.helperSessionId);
    if (!createdRow) throw new HttpError(500, 'helper session row missing after admission');
    const store = oarStreamStoreOf(ctx);
    store.writeSessionMetadata(createdRow.id, {
      ...(body.task !== undefined ? { prompt: body.task } : {}),
      ...(body.model !== undefined ? { model: body.model } : {}),
      projectId: parentRow.projectId ?? null,
    });
    ctx.hub.publish(runner.teamId, () => ({ type: 'session.updated' }));
    if (result.outcome === 'admitted') {
      return c.json(
        machineOarHelperAdmitResponseSchema.parse({
          outcome: 'admitted',
          helperSessionId: result.helperSessionId,
          state: 'active',
          runEpoch: createdRow.runEpoch,
          session: withOarSessionAccount(store, createdRow),
        }),
      );
    }
    return c.json(
      machineOarHelperAdmitResponseSchema.parse({
        outcome: 'queued',
        helperSessionId: result.helperSessionId,
        state: 'queued',
        position: result.position,
        runEpoch: createdRow.runEpoch,
        session: withOarSessionAccount(store, createdRow),
      }),
    );
  });

  app.post('/api/machine/oar/helpers/:id/wait-slot', async (c) => {
    const sessionId = c.req.param('id');
    const body = parseWith(
      machineOarHelperWaitSlotRequestSchema,
      (await jsonBody(c)) ?? {},
      'body',
    );
    const { row, runner } = machineSession(ctx, c, sessionId);
    if (row.kind !== 'helper') throw new HttpError(400, 'session is not a helper');
    const timeoutMs = body.timeoutMs ?? 20_000;
    const deadline = Date.now() + timeoutMs;
    const inspect = (current: typeof row) => {
      if (current.status === 'active' && current.queuedAt === null) {
        return machineOarHelperWaitSlotResponseSchema.parse({
          status: 'admitted',
          sessionStatus: current.status,
        });
      }
      if (
        current.status === 'stopping' ||
        isEndedOarSessionStatus(current.status) ||
        current.status === 'interrupted' ||
        current.status === 'disposed'
      ) {
        return machineOarHelperWaitSlotResponseSchema.parse({
          status: 'cancelled',
          sessionStatus: current.status,
        });
      }
      return null;
    };
    const immediate = inspect(row);
    if (immediate !== null) return c.json(immediate);
    while (!c.req.raw.signal.aborted) {
      const promoted = promoteNextQueuedHelper(ctx.db, {
        teamId: runner.teamId,
        machineId: runner.id,
        ...(ctx.maxRunningHelpers !== undefined
          ? { maxRunningHelpers: ctx.maxRunningHelpers }
          : {}),
      });
      if (promoted.promotedHelperIds.length > 0 || promoted.cancelledHelperIds.length > 0) {
        notifyHelperSlotChange(runner.id);
        ctx.hub.publish(runner.teamId, () => ({ type: 'session.updated' }));
      }
      const fresh = sessionRow(ctx, sessionId);
      if (!fresh) {
        return c.json(machineOarHelperWaitSlotResponseSchema.parse({ status: 'cancelled' }));
      }
      const ready = inspect(fresh);
      if (ready !== null) return c.json(ready);
      const remaining = deadline - Date.now();
      if (remaining <= 0) {
        return c.json(
          machineOarHelperWaitSlotResponseSchema.parse({
            status: 'queued',
            sessionStatus: fresh.status,
          }),
        );
      }
      await waitForHelperSlotChange(runner.id, remaining, c.req.raw.signal);
    }
    const last = sessionRow(ctx, sessionId);
    return c.json(
      machineOarHelperWaitSlotResponseSchema.parse({
        status: last ? 'queued' : 'cancelled',
        ...(last ? { sessionStatus: last.status } : {}),
      }),
    );
  });

  app.post('/api/machine/oar/helpers/:id/reopen', async (c) => {
    const sessionId = c.req.param('id');
    const body = parseWith(machineOarHelperReopenRequestSchema, await jsonBody(c), 'body');
    const { row, runner } = machineSession(ctx, c, sessionId);
    if (row.kind !== 'helper') throw new HttpError(400, 'session is not a helper');
    const parentRow = sessionRow(ctx, body.parentSessionId);
    if (!parentRow || parentRow.teamId !== runner.teamId || parentRow.machineId !== runner.id) {
      throw new HttpError(404, `parent session ${body.parentSessionId} not found`, undefined, {
        code: 'session_not_found',
      });
    }
    admitOarSessionWrite(parentRow, body.parentRunEpoch);
    const reopened = reopenHelperSessionForTurn(ctx.db, {
      teamId: runner.teamId,
      machineId: runner.id,
      helperSessionId: sessionId,
      parentSessionId: body.parentSessionId,
    });
    if (!reopened) {
      throw new HttpError(409, 'helper session cannot be reopened', undefined, {
        code: 'session_closed',
      });
    }
    ctx.hub.publish(runner.teamId, () => ({ type: 'session.updated' }));
    return c.json(
      machineOarHelperReopenResponseSchema.parse({
        ok: true,
        runEpoch: reopened.runEpoch,
        session: withOarSessionAccount(oarStreamStoreOf(ctx), reopened),
      }),
    );
  });

  app.post('/api/machine/oar/helpers/:id/report', async (c) => {
    const sessionId = c.req.param('id');
    const body = parseWith(machineOarHelperReportRequestSchema, await jsonBody(c), 'body');
    const { row, runner } = machineSession(ctx, c, sessionId);
    if (row.kind !== 'helper') throw new HttpError(400, 'session is not a helper');
    if (row.parentSessionId !== body.parentSessionId) {
      throw new HttpError(409, 'helper parentSessionId mismatch');
    }
    const recorded = recordHelperReport(ctx.db, {
      teamId: runner.teamId,
      helperSessionId: sessionId,
      parentSessionId: body.parentSessionId,
      turn: body.turn,
      outcome: body.outcome,
      summary: body.summary,
      ...(body.branch !== undefined ? { branch: body.branch } : {}),
      ...(body.headSha !== undefined ? { headSha: body.headSha } : {}),
      ...(body.diffstat !== undefined ? { diffstat: body.diffstat } : {}),
      ...(body.sharedWrite !== undefined ? { sharedWrite: body.sharedWrite } : {}),
    });
    const terminalStatus =
      body.outcome === 'completed'
        ? 'completed'
        : body.outcome === 'aborted'
          ? 'interrupted'
          : body.outcome === 'rate_limited'
            ? 'rate_limited'
            : 'failed';
    const store = oarStreamStoreOf(ctx);
    const alreadySettled =
      row.status === 'interrupted' ||
      row.status === 'disposed' ||
      row.status === 'completed' ||
      row.status === 'failed';
    const updated =
      alreadySettled && row.runEpoch === body.runEpoch
        ? row
        : row.runEpoch === body.runEpoch
          ? await store.updateSessionStatus({
              sessionId,
              status: terminalStatus,
              ...(body.runtimeSessionId !== undefined
                ? { runtimeSessionId: body.runtimeSessionId }
                : {}),
            })
          : row;
    promoteNextQueuedHelper(ctx.db, {
      teamId: runner.teamId,
      machineId: runner.id,
      ...(ctx.maxRunningHelpers !== undefined ? { maxRunningHelpers: ctx.maxRunningHelpers } : {}),
    });
    notifyHelperSlotChange(runner.id);
    ctx.hub.publish(runner.teamId, () => ({ type: 'session.updated' }));
    return c.json(
      machineOarHelperReportResponseSchema.parse({
        reportId: recorded.reportId,
        duplicate: recorded.duplicate,
        deliveryState: recorded.deliveryState,
        shouldDeliverToParent: recorded.shouldDeliverToParent,
        session: withOarSessionAccount(store, updated),
      }),
    );
  });

  app.post('/api/machine/oar/sessions/:id/append', async (c) => {
    const sessionId = c.req.param('id');
    const body = parseWith(streamAppendRequestSchema, await jsonBody(c), 'body');
    if (body.sessionId !== sessionId) throw new HttpError(400, 'path and body sessionId differ');
    const { row } = machineSession(ctx, c, sessionId);
    try {
      const { acceptedRecords, ...response } = await oarStreamStoreOf(ctx).append(body);
      const current = acceptedRecords.length > 0 ? sessionRow(ctx, sessionId) : undefined;
      if (
        (row.kind === 'worker' || row.kind === 'helper') &&
        row.status === 'parked_offline' &&
        current?.status === 'active'
      ) {
        if (row.kind === 'worker') {
          publishLinkedTodo(ctx, sessionId);
        }
        ctx.hub.publish(row.teamId, () => ({ type: 'session.updated' }));
        if (row.kind === 'worker') {
          try {
            await drainOarSessionFollowups(oarWorkerDispatchOf(ctx), sessionId);
          } catch (error) {
            ctx.logger?.warn(
              { err: error, sessionId },
              'OAR follow-up drain after unpark append failed',
            );
          }
        }
      }
      const recordsToProcess =
        current !== undefined &&
        current.status !== 'stopping' &&
        !isEndedOarSessionStatus(current.status)
          ? acceptedRecords
          : [];
      for (const record of recordsToProcess) {
        // Durable follow-up ledger: user echoes only dedupe the owner bubble;
        // landed|queued delivery is the delivery proof.
        try {
          noteOarFollowupUserEchoFromRecord(ctx.db, record);
          markOarFollowupDeliveredFromRecord(ctx.db, record);
        } catch (error) {
          ctx.logger?.warn({ err: error, sessionId }, 'OAR follow-up delivery mark failed');
        }
        if (record.kind === 'lifecycle' && isPlainObject(record.payload)) {
          const p = record.payload as Record<string, unknown>;
          if (
            p.event === 'input_delivery' &&
            typeof p.clientMessageId === 'string' &&
            (p.outcome === 'landed' || p.outcome === 'queued' || p.outcome === 'rejected')
          ) {
            confirmPendingOarWorkerInput({
              sessionId,
              runEpoch: record.runEpoch,
              clientMessageId: p.clientMessageId,
              outcome: p.outcome,
            });
            if (p.outcome === 'rejected') {
              clearPendingOarWorkerInput(sessionId, record.runEpoch, p.clientMessageId);
              try {
                markOarFollowupInputRejected(oarWorkerDispatchOf(ctx).db, {
                  sessionId,
                  runEpoch: record.runEpoch,
                  clientMessageId: p.clientMessageId,
                });
              } catch (error) {
                ctx.logger?.warn(
                  { err: error, sessionId, clientMessageId: p.clientMessageId },
                  'OAR rejected input ledger update failed',
                );
              }
            }
          }
        }
        if (record.kind === 'error' && isPlainObject(record.payload)) {
          const payload = redactSecrets(record.payload).value as Record<string, unknown>;
          suspendAccountOnProviderVerdict(ctx, { row, store: oarStreamStoreOf(ctx), payload });
          if (isQuotaOrRateLimitError(payload)) {
            const autoQueued = noteConfirmedQuotaLimitOnAppend(ctx, {
              row,
              runEpoch: record.runEpoch,
              store: oarStreamStoreOf(ctx),
              payload,
            });
            if (!autoQueued.handledByAutomaticSwitch) {
              holdAccountUntilQuotaReset(ctx, {
                row,
                store: oarStreamStoreOf(ctx),
                payload,
              });
              const resetsAt = quotaResetsAtOf(payload);
              try {
                const applied = applyOarQuotaWait(oarControlPlaneDepsOf(ctx), {
                  sessionId,
                  teamId: row.teamId,
                  ...(resetsAt !== null ? { resetsAt } : {}),
                  block: {
                    kind: 'quota',
                    providerId:
                      typeof payload.providerId === 'string' ? payload.providerId : row.runtime,
                    ...(typeof payload.label === 'string' ? { label: payload.label } : {}),
                    reason: String(payload.reason ?? payload.failure ?? 'rate limited').slice(
                      0,
                      500,
                    ),
                    ...(typeof payload.retryAfterMs === 'number'
                      ? { retryAfterMs: payload.retryAfterMs }
                      : {}),
                  },
                });
                // Park on quota immediately. A parked worker may be handed off, stopped, or
                // resumed without ever reporting a terminal `/status` failed, so recording here
                // is the only point that reliably latches usage_limit. recordFailure is idempotent.
                if (applied !== null) {
                  const evidence = providerFailureEvidenceOf(payload);
                  recordWorkerFailure(
                    ctx,
                    row,
                    evidence.failure === 'auth' ? evidence : { ...evidence, failure: 'quota' },
                  );
                }
              } catch (error) {
                ctx.logger?.warn(
                  {
                    component: 'oar-control-plane',
                    event: 'quota_wait_failed',
                    err: error,
                    sessionId,
                  },
                  'OAR quota wait failed after append committed',
                );
              }
            }
          }
        }
      }
      return c.json(response);
    } catch (error) {
      appendError(error);
    }
  });

  // Worker `ask_user` / `request_approval` host tools. The Runner holds the question/approval
  // locally while the owner answers through the same Needs You card the stream relay uses.
  app.post('/api/machine/oar/questions', async (c) => {
    const runner = machineRow(ctx, c.get('authenticatedMachineId'));
    const body = parseWith(oarHostToolQuestionBodySchema, await jsonBody(c), 'body');
    const bound = hostToolWorkerSession(ctx, runner, body);
    const controlDeps = oarControlPlaneDepsOf(ctx);
    const targetThread = resolveOarTargetThread(controlDeps, {
      teamId: runner.teamId,
      sessionId: bound.id,
      parentChiefThreadId: bound.parentChiefThreadId,
    });
    const { store } = controlDeps;
    const surfaced = surfaceWorkerSessionAttachments(controlDeps, {
      sessionIds: [bound.id],
      teamId: runner.teamId,
      projectId: targetThread.projectId ?? null,
      threadId: targetThread.id,
    });
    const cardCreatedAt =
      surfaced.latestCreatedAt === null ? nowMs() : Math.max(nowMs(), surfaced.latestCreatedAt + 1);
    const forwarded = forwardOarQuestion(controlDeps, {
      teamId: runner.teamId,
      sessionId: bound.id,
      parentChiefThreadId: bound.parentChiefThreadId,
      createdAt: cardCreatedAt,
      record: {
        kind: 'ask_user',
        requestId: body.requestId,
        questions: redactSecrets(body.questions).value as typeof body.questions,
        ...(body.provenance !== undefined ? { provenance: body.provenance } : {}),
        ...(body.askedFor !== undefined ? { askedFor: body.askedFor } : {}),
      },
    });
    await store.updateSessionStatus({
      sessionId: bound.id,
      status: 'waiting_question',
    });
    parkOarWorkerTodoForQuestion(
      {
        db: ctx.db,
        hub: ctx.hub,
        user: ctx.user,
        machineHub: ctx.machineHub,
        store,
        ...(ctx.convHub !== undefined ? { convHub: ctx.convHub } : {}),
      },
      bound,
    );
    const resolved = await waitForOarQuestionResolution(ctx, {
      sessionId: bound.id,
      threadId: forwarded.threadId,
      requestId: forwarded.requestId,
      parkMs: ctx.oarQuestionParkMs ?? oarQuestionParkMsForRuntime(bound.runtime),
      signal: c.req.raw.signal,
    });
    if (resolved.kind === 'answered') {
      const text = oarQuestionAnswerText(resolved.content);
      // The runner is still holding the tool call; resume active so the session is runnable.
      const resumed = ctx.db
        .update(session)
        .set({ status: 'active', updatedAt: Date.now() })
        .where(and(eq(session.id, bound.id), eq(session.status, 'waiting_question')))
        .run();
      if (resumed.changes > 0) {
        reopenTodoForFollowup(oarWorkerDispatchOf(ctx), bound.id);
      }
      return c.json({ requestId: forwarded.requestId, answer: text });
    }
    if (resolved.kind === 'cancelled') {
      return c.json({ requestId: forwarded.requestId, cancelled: true });
    }
    if (resolved.kind === 'parked') {
      return c.json({
        requestId: forwarded.requestId,
        parked: true,
        reason: OAR_WORKER_ASK_PARKED_REASON,
      });
    }
    throw new HttpError(409, 'session closed', undefined, { code: 'session_closed' });
  });

  app.post('/api/machine/oar/approvals', async (c) => {
    const runner = machineRow(ctx, c.get('authenticatedMachineId'));
    const body = parseWith(oarHostToolApprovalBodySchema, await jsonBody(c), 'body');
    const bound = hostToolWorkerSession(ctx, runner, body);
    const forwarded = forwardOarApproval(oarControlPlaneDepsOf(ctx), {
      teamId: runner.teamId,
      sessionId: bound.id,
      parentChiefThreadId: bound.parentChiefThreadId,
      record: {
        ...body,
        ...(body.text !== undefined ? { text: String(redactSecrets(body.text).value) } : {}),
      },
    });
    await oarStreamStoreOf(ctx).updateSessionStatus({
      sessionId: bound.id,
      status: 'waiting_approval',
    });
    parkOarWorkerTodoForQuestion(
      {
        db: ctx.db,
        hub: ctx.hub,
        user: ctx.user,
        machineHub: ctx.machineHub,
        ...(ctx.convHub !== undefined ? { convHub: ctx.convHub } : {}),
      },
      bound,
    );
    if (forwarded.created) {
      try {
        routeOarLifecycleOutcome(
          oarControlPlaneDepsOf(ctx),
          oarLifecycleTargetOf(ctx.db, { sessionId: bound.id, teamId: runner.teamId }),
          'waiting_approval',
        );
      } catch (error) {
        ctx.logger?.warn(
          { err: error, sessionId: bound.id, requestId: body.requestId },
          'OAR approval presence notification failed',
        );
      }
    }
    for (;;) {
      const content = readQuestion(ctx.db, forwarded.threadId, forwarded.cardId);
      if (content?.status === 'answered' && content.answers !== null) {
        const choice = content.answers[0]?.choices?.[0] ?? content.answers[0]?.text ?? 'Decline';
        const option = content.questions[0]?.options.find(
          (candidate) => candidate.label === choice,
        );
        const approved = option?.decision === 'allow-once' || choice === 'Approve';
        const resumed = ctx.db
          .update(session)
          .set({ status: 'active', updatedAt: Date.now() })
          .where(and(eq(session.id, bound.id), eq(session.status, 'waiting_approval')))
          .run();
        if (resumed.changes > 0) {
          reopenTodoForFollowup(oarWorkerDispatchOf(ctx), bound.id);
        }
        return c.json({ requestId: body.requestId, approved });
      }
      if (content?.status === 'cancelled') {
        const resumed = ctx.db
          .update(session)
          .set({ status: 'active', updatedAt: Date.now() })
          .where(and(eq(session.id, bound.id), eq(session.status, 'waiting_approval')))
          .run();
        if (resumed.changes > 0) {
          reopenTodoForFollowup(oarWorkerDispatchOf(ctx), bound.id);
        }
        return c.json({ requestId: body.requestId, approved: false, cancelled: true });
      }
      const row = ctx.db
        .select({ status: session.status })
        .from(session)
        .where(eq(session.id, bound.id))
        .get();
      if (
        row === undefined ||
        isEndedOarSessionStatus(row.status) ||
        row.status === 'stopping' ||
        row.status === 'disposed'
      ) {
        throw new HttpError(409, 'session closed', undefined, { code: 'session_closed' });
      }
      await sleep(400);
    }
  });

  app.post('/api/machine/oar/secrets', async (c) => {
    const runner = machineRow(ctx, c.get('authenticatedMachineId'));
    const body = parseWith(oarHostToolSecretBodySchema, await jsonBody(c), 'body');
    const bound = hostToolWorkerSession(ctx, runner, body);
    const metadata = oarStreamStoreOf(ctx).readSessionMetadata(bound.id);
    const linkedTodo =
      metadata?.projectId !== undefined
        ? undefined
        : ctx.db
            .select({ projectId: todo.projectId })
            .from(todo)
            .where(and(eq(todo.latestBuildId, bound.id), eq(todo.teamId, runner.teamId)))
            .get();
    const projectId = metadata?.projectId ?? linkedTodo?.projectId ?? null;
    const grantedIds = workPolicyFor(ctx.db, runner.teamId, 'session').secrets;
    const value = openGrantedSecretValue(
      { db: ctx.db, box: ctx.secretBox },
      runner.teamId,
      grantedIds,
      projectId,
      body.name,
    );
    const granted = value !== null;
    recordSecretAudit(ctx.db, {
      teamId: runner.teamId,
      name: body.name,
      sessionId: bound.id,
      projectId,
      machineId: runner.id,
      outcome: granted ? 'granted' : 'denied',
    });
    ctx.logger?.info(
      {
        component: 'oar-host-tools',
        event: 'get_secret',
        teamId: runner.teamId,
        machineId: runner.id,
        sessionId: bound.id,
        secretName: body.name,
        granted,
      },
      granted ? 'OAR worker read granted secret' : 'OAR worker denied secret read',
    );
    if (!granted) {
      throw new HttpError(403, `secret ${body.name} is not granted to this worker`);
    }
    return c.json({ name: body.name, value });
  });

  app.post('/api/machine/oar/connectors', async (c) => {
    const runner = machineRow(ctx, c.get('authenticatedMachineId'));
    const body = parseWith(oarHostToolConnectorListBodySchema, await jsonBody(c), 'body');
    hostToolWorkerSession(ctx, runner, body);
    const tools = connectorToolDescriptorsForTeam(ctx.db, runner.teamId);
    return c.json({ tools });
  });

  app.post('/api/machine/oar/connectors/call', async (c) => {
    const runner = machineRow(ctx, c.get('authenticatedMachineId'));
    const body = parseWith(oarHostToolConnectorCallBodySchema, await jsonBody(c), 'body');
    const bound = hostToolWorkerSession(ctx, runner, body);
    const metadata = oarStreamStoreOf(ctx).readSessionMetadata(bound.id);
    const linkedTodo = ctx.db
      .select({ projectId: todo.projectId })
      .from(todo)
      .where(and(eq(todo.latestBuildId, bound.id), eq(todo.teamId, runner.teamId)))
      .get();
    const scopeProjectId = metadata?.projectId ?? linkedTodo?.projectId ?? null;
    const threadId = bound.parentChiefThreadId ?? bound.id;
    const brokerDeps = {
      db: ctx.db,
      mcp: mcpConnectorDepsOf({
        db: ctx.db,
        box: ctx.secretBox,
        ...(ctx.mcpFetch !== undefined ? { mcpFetch: ctx.mcpFetch } : {}),
        mcpOAuthState: ctx.mcpOAuthState,
        ...(ctx.mcpDnsLookupFn !== undefined ? { dnsLookupFn: ctx.mcpDnsLookupFn } : {}),
      }),
      reposDir: ctx.reposDir,
      hub: ctx.hub,
      ...(ctx.convHub !== undefined ? { convHub: ctx.convHub } : {}),
      user: ctx.user,
      ...(ctx.vapidKeys !== undefined ? { vapidKeys: ctx.vapidKeys } : {}),
    };
    const callCtx = {
      teamId: runner.teamId,
      threadId,
      scopeProjectId,
      untrustedTurn: true,
      mcpGrant: connectorSlugs(ctx.db, runner.teamId),
      assertTurnClaim: () => {
        const fresh = sessionRow(ctx, bound.id);
        if (
          fresh?.kind !== 'worker' ||
          fresh.teamId !== runner.teamId ||
          fresh.machineId !== runner.id
        ) {
          throw new HttpError(404, `OAR session ${bound.id} not found`, undefined, {
            code: 'session_not_found',
          });
        }
        admitOarSessionWrite(fresh, body.runEpoch);
      },
    };
    const args = (body as { arguments?: Record<string, unknown> }).arguments ?? {};
    const output = await executeConnectorToolCall(brokerDeps, callCtx, body.toolName, args);
    let pending: { status?: string; proposalId?: string } | null = null;
    try {
      pending = JSON.parse(output) as { status?: string; proposalId?: string };
    } catch {
      pending = null;
    }
    if (pending?.status === 'pending' && typeof pending.proposalId === 'string') {
      const cardId = proposalCardId(pending.proposalId);
      for (;;) {
        const content = readQuestion(ctx.db, threadId, cardId);
        if (content?.status === 'answered' && content.answers !== null) {
          const choice = content.answers[0]?.choices?.[0] ?? content.answers[0]?.text ?? 'Decline';
          const option = content.questions[0]?.options.find(
            (candidate) => candidate.label === choice,
          );
          const approved = option?.decision === 'allow-once' || choice === 'Approve';
          if (!approved) {
            return c.json({
              output: JSON.stringify({ status: 'declined', proposalId: pending.proposalId }),
            });
          }
          const retried = await executeConnectorToolCall(brokerDeps, callCtx, body.toolName, args);
          return c.json({ output: retried });
        }
        if (content?.status === 'cancelled') {
          return c.json({
            output: JSON.stringify({ status: 'cancelled', proposalId: pending.proposalId }),
          });
        }
        const row = sessionRow(ctx, bound.id);
        if (
          !row ||
          isEndedOarSessionStatus(row.status) ||
          row.status === 'stopping' ||
          row.status === 'disposed'
        ) {
          throw new HttpError(409, 'session closed', undefined, { code: 'session_closed' });
        }
        await sleep(400);
      }
    }
    return c.json({ output });
  });

  app.post('/api/machine/oar/credential', async (c) => {
    const runner = machineRow(ctx, c.get('authenticatedMachineId'));
    const body = parseWith(machineOarWorkerCredentialRequestSchema, await jsonBody(c), 'body');
    const bound = hostToolWorkerSession(ctx, runner, body);
    const metadata = oarStreamStoreOf(ctx).readSessionMetadata(bound.id);
    ctx.logger?.info(
      {
        component: 'oar-credential',
        sessionId: bound.id,
        machineId: runner.id,
        runtime: bound.runtime,
      },
      'OAR worker credential requested',
    );
    const stdioMcpServers = stdioMcpServerSpecs(
      { db: ctx.db, box: ctx.secretBox },
      runner.teamId,
      runner.id,
    );
    const git = await resolveOarSessionGitCredential(ctx, {
      teamId: runner.teamId,
      sessionId: bound.id,
      runEpoch: bound.runEpoch,
      sessionProjectId: bound.projectId,
      metadataProjectId: metadata?.projectId,
      metadataWorkspace: metadata?.workspace,
      origin: new URL(c.req.url).origin,
      forceGitRefresh: body.forceGitRefresh,
    });
    if (bound.runtime === 'pi') {
      const linkedTodo =
        metadata?.projectId !== undefined && metadata?.model !== undefined
          ? undefined
          : ctx.db
              .select({ routeOverride: todo.routeOverride })
              .from(todo)
              .where(and(eq(todo.latestBuildId, bound.id), eq(todo.teamId, runner.teamId)))
              .get();
      const overrideModel = linkedTodo?.routeOverride?.model ?? null;
      const routedModel =
        metadata?.model ??
        resolveWorkerRoute(ctx.db, runner.teamId, { explicitRuntime: 'pi', overrideModel }).model;
      const allowed = allowedPiProviderIds(ctx.db, runner.teamId, providerIdOfModel(routedModel));
      const piAgent = buildPiAgentCredential({
        db: ctx.db,
        box: ctx.secretBox,
        teamId: runner.teamId,
        allowedProviderIds: allowed,
      });
      return c.json(
        machineOarWorkerCredentialResponseSchema.parse({
          env: {},
          piAgent: {
            allowedProviderIds: piAgent.allowedProviderIds,
            providers: piAgent.providers,
            auth: piAgent.auth,
          },
          ...(stdioMcpServers.length > 0 ? { stdioMcpServers } : {}),
          ...(git !== undefined ? { git } : {}),
        }),
      );
    }
    return c.json(
      machineOarWorkerCredentialResponseSchema.parse({
        env: {},
        ...(stdioMcpServers.length > 0 ? { stdioMcpServers } : {}),
        ...(git !== undefined ? { git } : {}),
      }),
    );
  });

  app.post('/api/machine/oar/attachments/read', async (c) => {
    const runner = machineRow(ctx, c.get('authenticatedMachineId'));
    const body = parseWith(
      z.object({
        sessionId: recordId,
        runEpoch: z.number().int().positive(),
        attachmentId: z.string().min(1).max(500),
      }),
      await jsonBody(c),
      'body',
    );
    const bound = hostToolWorkerSession(ctx, runner, body);
    const cleanId = normalizeAttachmentIdRef(body.attachmentId);
    const meta = oarStreamStoreOf(ctx).readSessionMetadata(bound.id);
    const granted = meta?.grantedAttachmentIds ?? [];
    if (!granted.includes(cleanId)) {
      throw new HttpError(403, 'Attachment is not granted to this worker session');
    }
    const row = ctx.db
      .select()
      .from(attachment)
      .where(and(eq(attachment.id, cleanId), eq(attachment.teamId, runner.teamId)))
      .get();
    if (!row) throw new HttpError(404, `attachment ${cleanId} not found`);
    if (row.status !== 'ready') {
      throw new HttpError(409, `attachment ${cleanId} is not ready`);
    }
    const path = join(ctx.attachmentsDir, row.storageKey);
    let buf: Buffer;
    try {
      buf = readFileSync(path);
    } catch {
      throw new HttpError(404, `attachment ${cleanId} file not found`);
    }
    const mimeType = row.mimeType;
    const isText =
      mimeType.startsWith('text/') ||
      mimeType === 'application/json' ||
      mimeType === 'application/xml' ||
      mimeType.endsWith('+json') ||
      mimeType.endsWith('+xml');
    if (isText) {
      return c.json({
        id: row.id,
        filename: row.fileName,
        mimeType,
        sizeBytes: row.sizeBytes,
        encoding: 'utf8',
        content: buf.toString('utf8'),
      });
    }
    return c.json({
      id: row.id,
      filename: row.fileName,
      mimeType,
      sizeBytes: row.sizeBytes,
      encoding: 'base64',
      content: buf.toString('base64'),
    });
  });

  app.post('/api/machine/oar/mentions/read', async (c) => {
    const runner = machineRow(ctx, c.get('authenticatedMachineId'));
    const body = parseWith(
      z.object({
        sessionId: recordId,
        runEpoch: z.number().int().positive(),
        kind: z.enum(['skill', 'project', 'machine']).optional(),
        id: z.string().min(1).max(200).optional(),
        ref: z.string().min(1).max(300).optional(),
      }),
      await jsonBody(c),
      'body',
    );
    hostToolWorkerSession(ctx, runner, body);
    const rawRef = body.ref?.trim() ?? '';
    const sep = rawRef.indexOf(':');
    const kind = body.kind ?? (sep > 0 ? rawRef.slice(0, sep) : undefined);
    const id = (body.id ?? (sep > 0 ? rawRef.slice(sep + 1) : rawRef)).trim();
    if (
      kind === undefined ||
      id === '' ||
      (kind !== 'skill' && kind !== 'project' && kind !== 'machine')
    ) {
      throw new HttpError(
        400,
        "mention ref must be 'skill:<id>', 'project:<id>' or 'machine:<id>'",
      );
    }
    if (kind === 'skill') {
      const found = resolveLocalSkill(ctx.skillsDir, id);
      if (found === null) throw new HttpError(404, `skill ${id} not found`);
      recordSkillUses(ctx.db, [found.skill.id], Date.now());
      return c.json({
        kind: 'skill' as const,
        id: found.skill.id,
        name: found.skill.name,
        description: found.skill.description,
        content: readSkillFile(found.dir, 'SKILL.md') ?? '',
        files: listSkillFiles(found.dir),
      });
    }
    if (kind === 'project') {
      const row = ctx.db
        .select()
        .from(project)
        .where(and(eq(project.id, id), eq(project.teamId, runner.teamId)))
        .get();
      if (row === undefined) throw new HttpError(404, `project ${id} not found`);
      return c.json({
        kind: 'project' as const,
        id: row.id,
        name: row.name,
        description: row.description,
        repoUrl: row.githubRepo,
        localPath: row.localPath,
      });
    }
    const row = ctx.db
      .select()
      .from(machine)
      .where(
        and(
          eq(machine.teamId, runner.teamId),
          isNull(machine.retiredAt),
          or(eq(machine.id, id), eq(machine.name, id)),
        ),
      )
      .get();
    if (row === undefined) throw new HttpError(404, `machine ${id} not found`);
    return c.json({
      kind: 'machine' as const,
      id: row.id,
      name: row.name,
      online: ctx.machineHub?.isConnected(row.id) ?? false,
      capabilities: row.capabilities,
    });
  });

  app.post('/api/machine/oar/attachments', async (c) => {
    const runner = machineRow(ctx, c.get('authenticatedMachineId'));
    const body = parseWith(oarHostToolAttachmentBodySchema, await jsonBody(c), 'body');
    const bound = hostToolWorkerSession(ctx, runner, body);
    if (body.threadId !== undefined) assertThreadInTeam(ctx, runner.teamId, body.threadId);
    const linkedTodo = ctx.db
      .select({ id: todo.id })
      .from(todo)
      .where(and(eq(todo.latestBuildId, bound.id), eq(todo.teamId, runner.teamId)))
      .get();
    const attached = attachOarWorkerFile(
      { db: ctx.db, attachmentsDir: ctx.attachmentsDir, convHub: ctx.convHub },
      {
        sessionId: bound.id,
        requestId: body.requestId,
        todoId: linkedTodo?.id ?? null,
        threadId: body.threadId ?? null,
        fileName: body.fileName,
        ...(body.caption !== undefined ? { caption: body.caption } : {}),
        contentBase64: body.contentBase64,
      },
    );
    const controlDeps = oarControlPlaneDepsOf(ctx);
    grantWorkerAttachments(
      { db: ctx.db, store: controlDeps.store, teamId: runner.teamId },
      bound.id,
      { attachmentIds: [attached.id] },
    );
    const todoRecord = linkedTodo ? getTodo({ db: ctx.db, user: ctx.user }, linkedTodo.id) : null;
    const target =
      todoRecord !== null
        ? {
            id: wakeThreadOf(controlDeps, todoRecord, bound.parentChiefThreadId),
            projectId: todoRecord.projectId,
          }
        : body.threadId !== undefined
          ? {
              id: body.threadId,
              projectId:
                ctx.db
                  .select({ projectId: chiefThread.projectId })
                  .from(chiefThread)
                  .where(eq(chiefThread.id, body.threadId))
                  .get()?.projectId ?? null,
            }
          : resolveOarTargetThread(controlDeps, {
              teamId: runner.teamId,
              sessionId: bound.id,
              parentChiefThreadId: bound.parentChiefThreadId,
            });
    surfaceWorkerSessionAttachments(controlDeps, {
      sessionIds: [bound.id],
      teamId: runner.teamId,
      projectId: target.projectId ?? null,
      threadId: target.id,
    });
    return c.json(attached);
  });

  app.post('/api/machine/oar/sessions/:id/control-result', async (c) => {
    const sessionId = c.req.param('id');
    const body = parseWith(machineOarWorkerControlResultBodySchema, await jsonBody(c), 'body');
    machineSession(ctx, c, sessionId);
    const pending = pendingWorkerControls[body.requestId];
    if (pending) {
      clearTimeout(pending.timer);
      delete pendingWorkerControls[body.requestId];
      pending.resolve(body);
    }
    return c.json({ ok: true });
  });

  app.post('/api/machine/oar/sessions/:id/checkpoint', async (c) => {
    const sessionId = c.req.param('id');
    const body = parseWith(streamWriteCheckpointRequestSchema, await jsonBody(c), 'body');
    if (body.sessionId !== sessionId) throw new HttpError(400, 'path and body sessionId differ');
    machineSession(ctx, c, sessionId);
    const checkpoint = await oarStreamStoreOf(ctx).writeCheckpoint(body);
    return c.json(streamWriteCheckpointResponseSchema.parse({ checkpoint }));
  });

  app.post('/api/machine/oar/sessions/:id/status', async (c) => {
    const sessionId = c.req.param('id');
    const body = parseWith(machineOarSessionStatusBodySchema, await jsonBody(c), 'body');
    if (body.sessionId !== sessionId) throw new HttpError(400, 'path and body sessionId differ');
    const { row } = machineSession(ctx, c, sessionId);
    admitOarSessionWrite(row, body.runEpoch, {
      allowStopping: true,
      reportedStatus: body.status,
    });
    if (body.workspace !== undefined) {
      const existingMeta = oarStreamStoreOf(ctx).readSessionMetadata(sessionId);
      oarStreamStoreOf(ctx).writeSessionMetadata(sessionId, {
        ...(existingMeta ?? {}),
        workspaceFileInstance: body.workspace,
      });
    }
    if (row.kind === 'worker' && row.status === 'stopping') {
      if (!['disposed', 'failed', 'completed'].includes(body.status)) {
        return c.json(streamCreateSessionResponseSchema.parse({ session: row }));
      }
      const stopped = await oarStreamStoreOf(ctx).updateSessionStatus({
        sessionId,
        status: 'disposed',
        ...(body.runtimeSessionId !== undefined ? { runtimeSessionId: body.runtimeSessionId } : {}),
      });
      const cascade = cascadeStopHelpersForParent(ctx.db, stopped.id);
      if (cascade.stoppedHelperIds.length > 0 && stopped.machineId !== null) {
        promoteNextQueuedHelper(ctx.db, {
          teamId: stopped.teamId,
          machineId: stopped.machineId,
          ...(ctx.maxRunningHelpers !== undefined
            ? { maxRunningHelpers: ctx.maxRunningHelpers }
            : {}),
        });
        notifyHelperSlotChange(stopped.machineId);
        ctx.hub.publish(stopped.teamId, () => ({ type: 'session.updated' }));
      }
      closeOarWorkerCardsForSession(oarControlPlaneDepsOf(ctx), stopped.id);
      if (stopped.kind === 'worker') {
        settleOarWorkerTodoStopped(
          {
            db: ctx.db,
            hub: ctx.hub,
            user: ctx.user,
            machineHub: ctx.machineHub,
            store: oarStreamStoreOf(ctx),
            ...(ctx.convHub !== undefined ? { convHub: ctx.convHub } : {}),
          },
          { ...stopped, kind: stopped.kind },
        );
      }
      try {
        await resumeRelayedFollowupsOnTerminalStatus(oarWorkerDispatchOf(ctx), {
          sessionId: stopped.id,
          runEpoch: body.runEpoch,
          status: stopped.status,
        });
        await drainOarSessionFollowups(oarWorkerDispatchOf(ctx), stopped.id);
      } catch (error) {
        ctx.logger?.warn(
          { err: error, sessionId, status: stopped.status },
          'OAR follow-up drain after stop failed',
        );
      }
      return c.json(
        streamCreateSessionResponseSchema.parse({
          session: withOarSessionAccount(oarStreamStoreOf(ctx), stopped),
        }),
      );
    }
    const autoSwitched = await settleAutomaticAccountSwitchOnTurnEnd(ctx, {
      row,
      runEpoch: body.runEpoch,
      reportedStatus: body.status,
      ...(body.runtimeSessionId !== undefined ? { runtimeSessionId: body.runtimeSessionId } : {}),
      store: oarStreamStoreOf(ctx),
      dispatchDeps: oarWorkerDispatchOf(ctx),
      quotaDeps: oarControlPlaneDepsOf(ctx),
      recordFailure: (targetRow, payload) => {
        const evidence = providerFailureEvidenceOf(payload);
        recordWorkerFailure(
          ctx,
          targetRow,
          evidence.failure === 'auth' ? evidence : { ...evidence, failure: 'quota' },
        );
      },
    });
    if (autoSwitched !== null) {
      if (autoSwitched.kind === 'parked_rate_limited' && autoSwitched.session.kind === 'worker') {
        closeOarWorkerCardsForSession(oarControlPlaneDepsOf(ctx), autoSwitched.session.id);
        try {
          await syncOarWorkerTodoStatus(
            {
              db: ctx.db,
              hub: ctx.hub,
              user: ctx.user,
              machineHub: ctx.machineHub,
              ...(ctx.convHub !== undefined ? { convHub: ctx.convHub } : {}),
              store: oarStreamStoreOf(ctx),
              homeDir: ctx.homeDir,
              dataDir: ctx.dataDir,
              attachmentsDir: ctx.attachmentsDir,
            },
            { ...autoSwitched.session, kind: 'worker' },
            'rate_limited',
            { fromStatus: row.status },
          );
        } catch (error) {
          ctx.logger?.warn(
            {
              component: 'oar-control-plane',
              event: 'worker_todo_sync_failed',
              err: error,
              sessionId,
            },
            'OAR worker todo sync failed after parked_rate_limited',
          );
        }
      }
      return c.json(
        streamCreateSessionResponseSchema.parse({
          session: withOarSessionAccount(oarStreamStoreOf(ctx), autoSwitched.session),
        }),
      );
    }
    const updated = await oarStreamStoreOf(ctx).updateSessionStatus({
      sessionId,
      status: body.status,
      ...(body.runtimeSessionId !== undefined ? { runtimeSessionId: body.runtimeSessionId } : {}),
    });
    if (updated.kind === 'helper' && row.status !== updated.status) {
      if (
        updated.status === 'completed' ||
        updated.status === 'failed' ||
        updated.status === 'disposed' ||
        updated.status === 'interrupted'
      ) {
        if (updated.machineId !== null) {
          promoteNextQueuedHelper(ctx.db, {
            teamId: updated.teamId,
            machineId: updated.machineId,
            ...(ctx.maxRunningHelpers !== undefined
              ? { maxRunningHelpers: ctx.maxRunningHelpers }
              : {}),
          });
          notifyHelperSlotChange(updated.machineId);
        }
      }
      ctx.hub.publish(updated.teamId, () => ({ type: 'session.updated' }));
    }
    if (
      updated.kind === 'worker' &&
      row.status !== updated.status &&
      (updated.status === 'completed' ||
        updated.status === 'failed' ||
        updated.status === 'disposed' ||
        updated.status === 'interrupted')
    ) {
      const cascade = cascadeStopHelpersForParent(ctx.db, updated.id);
      if (cascade.stoppedHelperIds.length > 0 && updated.machineId !== null) {
        promoteNextQueuedHelper(ctx.db, {
          teamId: updated.teamId,
          machineId: updated.machineId,
          ...(ctx.maxRunningHelpers !== undefined
            ? { maxRunningHelpers: ctx.maxRunningHelpers }
            : {}),
        });
        notifyHelperSlotChange(updated.machineId);
        ctx.hub.publish(updated.teamId, () => ({ type: 'session.updated' }));
      }
    }
    if (
      updated.kind === 'worker' &&
      row.status !== updated.status &&
      (updated.status === 'failed' || updated.status === 'rate_limited')
    ) {
      recordWorkerProviderFailure(ctx, updated);
      if (updated.status === 'rate_limited') {
        const streamStore = oarStreamStoreOf(ctx);
        holdAccountUntilQuotaReset(ctx, {
          row: updated,
          store: streamStore,
          payload: latestErrorPayloadOf(streamStore.readAll(updated.id)),
        });
      }
    }
    if (
      updated.kind === 'worker' &&
      row.status !== updated.status &&
      (updated.status === 'completed' ||
        updated.status === 'failed' ||
        updated.status === 'disposed' ||
        updated.status === 'rate_limited' ||
        updated.status === 'interrupted')
    ) {
      if (row.status === 'waiting_question' && updated.status === 'completed') {
        parkPendingOarQuestionsForSession(oarControlPlaneDepsOf(ctx), updated.id);
      }
      const warmIdleDisposed = row.status === 'warm_idle' && updated.status === 'disposed';
      closeOarWorkerCardsForSession(oarControlPlaneDepsOf(ctx), updated.id, {
        includeParked: updated.status !== 'completed' && !warmIdleDisposed,
      });
      const settledShip = settleOarSessionShipIfPending({
        db: ctx.db,
        store: oarStreamStoreOf(ctx),
        hub: ctx.hub,
        sessionId: updated.id,
        runEpoch: body.runEpoch,
        terminalStatus:
          updated.status === 'rate_limited'
            ? 'failed'
            : updated.status === 'interrupted'
              ? 'disposed'
              : updated.status,
      });
      if (settledShip !== null) advanceMergeQueueOfSession(oarWorkerDispatchOf(ctx), updated.id);
      if (settledShip?.state === 'shipped' && updated.projectId !== null) {
        testWaitingTasksOfProject(oarWorkerDispatchOf(ctx), updated.projectId);
      }
      try {
        const streamStore = oarStreamStoreOf(ctx);
        const meta = streamStore.readSessionMetadata(updated.id);
        const records = streamStore.readAll(updated.id);
        emitOarWorkerSessionSpans({
          sessionId: updated.id,
          teamId: updated.teamId,
          projectId: updated.projectId,
          parentChiefThreadId: updated.parentChiefThreadId,
          runtime: updated.runtime,
          status: updated.status,
          model: meta?.model ?? null,
          prompt: meta?.prompt ?? null,
          createdAt: updated.createdAt,
          endedAt: updated.updatedAt,
          records,
        });
      } catch {}
    }
    const parkedForQuestion =
      updated.kind === 'worker' &&
      updated.status === 'completed' &&
      (hasPendingParkedOarQuestion(ctx.db, updated.id) ||
        hasPendingQuestionFollowup(ctx.db, updated.id));
    let automationQuiet = false;
    let scheduledFailureRecorded = false;
    const watchedByCoordinator =
      updated.kind === 'worker' &&
      isCoordinatorWatchedWorker(ctx.db, {
        sessionId: updated.id,
        teamId: updated.teamId,
        parentChiefThreadId: updated.parentChiefThreadId,
      });
    if (
      !parkedForQuestion &&
      updated.kind === 'worker' &&
      row.status !== updated.status &&
      (updated.status === 'completed' || updated.status === 'failed')
    ) {
      const workerFailureText =
        updated.status === 'failed'
          ? (oarFailureReasonOf(readOarStreamTail({ homeDir: ctx.homeDir }, sessionId)) ??
            'OAR worker session failed')
          : null;
      const settlement = settleAutomationRun(ctx.db, {
        sessionId,
        text: latestAssistantStreamText(oarStreamStoreOf(ctx), sessionId),
        isDirectUserTurn: false,
        ...(workerFailureText !== null ? { error: workerFailureText } : {}),
      });
      automationQuiet = settlement.suppress;
      if (updated.status === 'failed') {
        if (workerFailureText !== null && isDeterministicDispatchError(workerFailureText)) {
          const meta = oarStreamStoreOf(ctx).readSessionMetadata(updated.id);
          if (meta?.prompt) {
            recordDeterministicDispatchFailure({
              db: ctx.db,
              teamId: updated.teamId,
              sessionId: updated.id,
              parentChiefThreadId: updated.parentChiefThreadId,
              projectId: updated.projectId,
              runtime: updated.runtime,
              ...(meta.model !== undefined ? { model: meta.model } : {}),
              prompt: meta.prompt,
              error: workerFailureText,
            });
          }
        }
        scheduledFailureRecorded = recordScheduledSessionFailure(
          {
            db: ctx.db,
            hub: ctx.hub,
            user: ctx.user,
            ...(ctx.vapidKeys !== undefined ? { vapidKeys: ctx.vapidKeys } : {}),
          },
          sessionId,
          workerFailureText ?? 'OAR worker session failed',
        );
        if (workerFailureText !== null && workerFailureText.trim() !== '') {
          void runReflexionCycle({
            db: ctx.db,
            skillsDir: ctx.skillsDir,
            taskId: updated.id,
            failureTrace: workerFailureText,
          }).catch((error: unknown) => {
            ctx.logger?.warn({ err: error, sessionId }, 'reflexion distillation on failure failed');
          });
        }
      } else if (settlement.run === null) {
        settleScheduledSessionCompletion(ctx.db, sessionId);
      }
    }
    const suppressWatchedTerminalNotification =
      updated.kind === 'worker' &&
      watchedByCoordinator &&
      (updated.status === 'completed' || updated.status === 'failed');
    if (
      !parkedForQuestion &&
      !automationQuiet &&
      !scheduledFailureRecorded &&
      !suppressWatchedTerminalNotification &&
      row.status !== updated.status &&
      isOarLifecycleOutcome(updated.status)
    ) {
      const lifecycleOutcome: OarLifecycleOutcome =
        updated.kind === 'worker' &&
        updated.status === 'completed' &&
        workerTurnNeedsOwner(oarStreamStoreOf(ctx).readAll(updated.id), body.runEpoch)
          ? 'waiting_question'
          : updated.status;
      try {
        routeOarLifecycleOutcome(
          oarControlPlaneDepsOf(ctx),
          oarLifecycleTargetOf(ctx.db, {
            sessionId: updated.id,
            teamId: updated.teamId,
            kind: updated.kind,
          }),
          lifecycleOutcome,
        );
      } catch (error) {
        ctx.logger?.warn(
          {
            component: 'oar-control-plane',
            event: 'lifecycle_route_failed',
            err: error,
            sessionId,
            status: updated.status,
          },
          'OAR lifecycle route failed after status committed',
        );
      }
    }
    if (parkedForQuestion) {
      try {
        parkOarWorkerTodoForQuestion(
          {
            db: ctx.db,
            hub: ctx.hub,
            user: ctx.user,
            machineHub: ctx.machineHub,
            store: oarStreamStoreOf(ctx),
            ...(ctx.convHub !== undefined ? { convHub: ctx.convHub } : {}),
          },
          updated,
        );
      } catch (error) {
        ctx.logger?.warn(
          {
            component: 'oar-control-plane',
            event: 'worker_todo_park_failed',
            err: error,
            sessionId,
          },
          'OAR worker todo park for question failed after status committed',
        );
      }
    } else if (
      updated.kind === 'worker' &&
      (row.status !== updated.status || updated.status === 'active') &&
      todoPhaseForWorkerSessionStatus(updated.status) !== null
    ) {
      try {
        await syncOarWorkerTodoStatus(
          oarWorkerTodoSyncDepsOf(ctx),
          { ...updated, kind: 'worker' },
          updated.status as Parameters<typeof syncOarWorkerTodoStatus>[2],
          { fromStatus: row.status },
        );
      } catch (error) {
        ctx.logger?.warn(
          {
            component: 'oar-control-plane',
            event: 'worker_todo_sync_failed',
            err: error,
            sessionId,
            status: updated.status,
          },
          'OAR worker todo sync failed after status committed',
        );
      }
    }
    // Follow-up lifecycle runs AFTER syncOarWorkerTodoStatus so a terminal turn settles and
    // wakes the Coordinator first, and any queued/boundary-raced follow-up then reopens the
    // task at runEpoch + 1 without being overwritten back to done/failed.
    if (updated.kind === 'worker') {
      if (
        ['active', 'warm_idle', 'waiting_approval', 'waiting_question', 'needs_attention'].includes(
          updated.status,
        )
      ) {
        try {
          markOarFollowupsDeliveredForEpoch(ctx.db, updated.id, body.runEpoch);
        } catch (error) {
          ctx.logger?.warn(
            { err: error, sessionId, status: updated.status },
            'OAR follow-up delivery mark failed',
          );
        }
      }
      if (
        [
          'completed',
          'failed',
          'disposed',
          'aborted',
          'rate_limited',
          'parked_offline',
          'interrupted',
        ].includes(updated.status)
      ) {
        try {
          await resumeRelayedFollowupsOnTerminalStatus(oarWorkerDispatchOf(ctx), {
            sessionId: updated.id,
            runEpoch: body.runEpoch,
            status: updated.status,
          });
        } catch (error) {
          ctx.logger?.warn(
            { err: error, sessionId, status: updated.status },
            'OAR follow-up terminal recovery failed',
          );
        }
      }
      try {
        await drainOarSessionFollowups(oarWorkerDispatchOf(ctx), updated.id);
      } catch (error) {
        ctx.logger?.warn(
          { err: error, sessionId, status: updated.status },
          'OAR follow-up drain failed',
        );
      }
    }
    const finalSession = sessionRow(ctx, sessionId) ?? updated;
    return c.json(
      streamCreateSessionResponseSchema.parse({
        session: withOarSessionAccount(oarStreamStoreOf(ctx), finalSession),
      }),
    );
  });
}

export function createOarStreamRoutes(ctx: AppContext) {
  // A warm_idle worker lives in its runner's memory. A server (re)start has no runner stream yet,
  // so a runner reconnecting never fires onDisconnect for the warm sessions it held before.
  disposeWarmWorkersWithoutRunner({ db: ctx.db, machineHub: ctx.machineHub });
  ctx.machineHub.onDisconnect((machineId) => {
    reconcileOpeningWorkerSessions(oarWorkerDispatchOf(ctx), { machineId });
  });

  const sub1 = new Hono()
    .get('/api/oar/coordinator/threads/:threadId/records', async (c) => {
      const threadId = c.req.param('threadId');
      const thread = ctx.db.select().from(chiefThread).where(eq(chiefThread.id, threadId)).get();
      if (thread === undefined || thread.teamId !== ctx.team.id) {
        throw notFound(`Coordinator thread ${threadId}`);
      }
      const query = parseWith(coordinatorRecordsQuerySchema, c.req.query(), 'query');
      const hasExplicitLimit = c.req.query('limit') !== undefined;
      const coordSession = ctx.db
        .select()
        .from(session)
        .where(
          and(
            or(
              eq(session.parentChiefThreadId, threadId),
              eq(session.dispatchClientMessageId, threadId),
            ),
            eq(session.kind, 'coordinator'),
            eq(session.teamId, ctx.team.id),
          ),
        )
        .orderBy(desc(session.updatedAt))
        .get();
      if (coordSession === undefined) {
        return c.json({ threadId, records: [], hasMore: false, latestGlobalSeq: 0 });
      }
      const stream = await oarStreamStoreOf(ctx).read({
        sessionId: coordSession.id,
        viewKind: 'coordinator',
        ...(hasExplicitLimit || query.afterSeq !== undefined ? { limit: query.limit } : {}),
        ...(query.afterSeq !== undefined ? { afterSeq: query.afterSeq } : {}),
        ...(query.beforeSeq !== undefined ? { beforeSeq: query.beforeSeq } : {}),
      });
      return c.json({
        threadId,
        records: stream.records,
        hasMore:
          query.afterSeq !== undefined
            ? stream.records.length >= query.limit
            : stream.nextBeforeSeq !== null,
        latestGlobalSeq: stream.latestGlobalSeq,
      });
    })

    .get('/api/oar/sessions', async (c) => {
      reconcileOpeningWorkerSessions(oarWorkerDispatchOf(ctx), { teamId: ctx.team.id });
      const query = parseWith(oarSessionListQuerySchema, c.req.query(), 'query');
      const store = oarStreamStoreOf(ctx);
      const sessions = (
        await store.listSessions({
          teamId: ctx.team.id,
          ...(query.kind !== undefined ? { kind: query.kind } : {}),
          ...(query.status !== undefined ? { status: query.status } : {}),
          ...(query.parentSessionId !== undefined
            ? { parentSessionId: query.parentSessionId }
            : {}),
          limit: query.limit,
        })
      ).map((s) => withOarSessionAccount(store, s));
      return c.json(oarSessionListResponseSchema.parse({ sessions }));
    })

    .post('/api/oar/worker-sessions', async (c) => {
      const body = parseWith(oarWorkerDispatchBodySchema, await jsonBody(c), 'body');
      const deps = oarWorkerDispatchOf(ctx);
      reconcileOpeningWorkerSessions(deps, { teamId: ctx.team.id });
      return c.json(await dispatchOarWorker(deps, body));
    })

    .post('/api/oar/sessions/:id/input', async (c) => {
      const sessionId = c.req.param('id');
      const body = parseWith(oarWorkerInputRequestSchema, await jsonBody(c), 'body');
      return c.json(await relayOarWorkerInput(oarWorkerDispatchOf(ctx), sessionId, body));
    })

    .post('/api/oar/sessions/:id/ship', async (c) => {
      const sessionId = c.req.param('id');
      const result = await startOarSessionShip(oarWorkerDispatchOf(ctx), sessionId);
      return c.json(result, 202);
    })

    .post('/api/oar/sessions/:id/stop', async (c) => {
      const sessionId = c.req.param('id');
      return c.json(await stopOarSessionByOwner(ctx, sessionId, { allowHelper: true }));
    })

    .post('/api/oar/sessions/:id/handoff', async (c) => {
      const sessionId = c.req.param('id');
      const body: OarHandoffRequest = parseWith(
        oarHandoffRequestSchema,
        (await jsonBody(c)) ?? {},
        'body',
      );
      return c.json(await handoffOarSession(oarHandoffDepsOf(ctx), { sessionId, ...body }));
    })

    .get('/api/oar/sessions/:id/handoff-targets', async (c) => {
      const targets = await oarHandoffTargets(oarHandoffDepsOf(ctx), c.req.param('id'));
      return c.json(oarHandoffTargetsResponseSchema.parse({ targets }));
    })

    .get('/api/oar/sessions/:id/context-breakdown', async (c) => {
      const sessionId = c.req.param('id');
      const res = await dispatchOarWorkerControlWithResult(ctx, sessionId, {
        action: 'contextBreakdown',
      });
      return c.json({ breakdown: res.ok ? (res.result ?? null) : null, error: res.error });
    })

    .get('/api/oar/sessions/:id/model', (c) => {
      const sessionId = c.req.param('id');
      return c.json(workerSessionModel(ctx.db, ctx.team.id, sessionId, oarStreamStoreOf(ctx)));
    })

    .put('/api/oar/sessions/:id/model', async (c) => {
      const sessionId = c.req.param('id');
      const body = parseWith(conversationModelBodySchema, await jsonBody(c), 'body');
      const linked = ctx.db
        .select({ teamId: todo.teamId, projectId: todo.projectId })
        .from(todo)
        .where(and(eq(todo.latestBuildId, sessionId), eq(todo.teamId, ctx.team.id)))
        .get();
      if (linked !== undefined) {
        assertProjectWritable(ctx.db, linked.teamId, linked.projectId);
      }
      const switched = setWorkerSessionModel(
        { ...svcOf(ctx), store: oarStreamStoreOf(ctx), machineHub: ctx.machineHub },
        ctx.team.id,
        sessionId,
        body.model,
      );
      if (switched.handOff) {
        await handoffOarSession(oarHandoffDepsOf(ctx), {
          sessionId,
          model: body.model,
        }).catch(() => undefined);
        return c.json(workerSessionModel(ctx.db, ctx.team.id, sessionId, oarStreamStoreOf(ctx)));
      }
      return c.json(switched.model);
    })

    .post('/api/oar/sessions/:id/model', async (c) => {
      const sessionId = c.req.param('id');
      const body = parseWith(oarSessionModelBodySchema, await jsonBody(c), 'body');
      if (body.model === undefined && body.effort === undefined) {
        throw new HttpError(400, 'model or effort is required');
      }
      const results: Record<string, unknown> = {};
      if (body.model !== undefined) {
        results.model = await dispatchOarWorkerControlWithResult(ctx, sessionId, {
          action: 'setModel',
          model: body.model,
        });
      }
      if (body.effort !== undefined) {
        results.effort = await dispatchOarWorkerControlWithResult(ctx, sessionId, {
          action: 'setEffort',
          effort: body.effort,
        });
      }
      return c.json({ ok: true, results });
    })

    .post('/api/oar/sessions/:id/side-question', async (c) => {
      const sessionId = c.req.param('id');
      const body = parseWith(oarSideQuestionBodySchema, await jsonBody(c), 'body');
      const res = await dispatchOarWorkerControlWithResult(
        ctx,
        sessionId,
        {
          action: 'sideQuestion',
          question: body.question,
          ...(body.model !== undefined ? { model: body.model } : {}),
        },
        45_000,
      );
      return c.json(res);
    })

    .get('/api/oar/sessions/:id', async (c) => {
      const sessionId = c.req.param('id');
      reconcileOpeningWorkerSessions(oarWorkerDispatchOf(ctx), { teamId: ctx.team.id });
      const row = sessionRow(ctx, sessionId);
      if (!row || row.teamId !== ctx.team.id) throw notFound(`OAR session ${sessionId}`);
      return c.json(
        streamCreateSessionResponseSchema.parse({
          session: withOarSessionAccount(oarStreamStoreOf(ctx), row),
        }),
      );
    })

    .put('/api/oar/sessions/:id/account', async (c) => {
      const sessionId = c.req.param('id');
      const body = parseWith(oarSessionAccountSwitchRequestSchema, await jsonBody(c), 'body');
      const result = await switchOarSessionAccount(ctx, {
        teamId: ctx.team.id,
        sessionId,
        accountId: body.accountId,
      });
      return c.json(oarSessionAccountSwitchResponseSchema.parse(result));
    })

    .get('/api/oar/sessions/:id/records', async (c) => {
      const sessionId = c.req.param('id');
      const row = sessionRow(ctx, sessionId);
      if (!row || row.teamId !== ctx.team.id) throw notFound(`OAR session ${sessionId}`);
      const hasExplicitLimit = c.req.query('limit') !== undefined;
      const { limit, ...restQuery } = parseWith(streamReadQuerySchema, c.req.query(), 'query');
      const store = oarStreamStoreOf(ctx);
      const response = await store.read({
        sessionId,
        ...restQuery,
        ...(hasExplicitLimit || restQuery.afterSeq !== undefined ? { limit } : {}),
      });
      const records =
        restQuery.viewKind === 'worker' && c.req.query('full') !== '1'
          ? compactWorkerStreamRecords(response.records)
          : response.records;
      return c.json({ ...response, records, summary: store.summarize(sessionId) });
    })

    .get('/api/oar/sessions/:id/records/:globalSeq', async (c) => {
      const sessionId = c.req.param('id');
      const rawSeq = c.req.param('globalSeq');
      if (!/^\d+$/.test(rawSeq)) {
        throw new HttpError(400, 'globalSeq must be a positive integer');
      }
      const globalSeq = Number.parseInt(rawSeq, 10);
      if (!Number.isSafeInteger(globalSeq) || globalSeq <= 0) {
        throw new HttpError(400, 'globalSeq must be a positive integer');
      }
      const row = sessionRow(ctx, sessionId);
      if (!row || row.teamId !== ctx.team.id) throw notFound(`OAR session ${sessionId}`);
      const record = oarStreamStoreOf(ctx).readRecord(sessionId, globalSeq);
      if (record === null) throw notFound(`OAR record ${sessionId}:${globalSeq}`);
      return c.json({ record });
    })

    .get('/api/oar/sessions/:id/events', async (c) => {
      const sessionId = c.req.param('id');
      const row = sessionRow(ctx, sessionId);
      if (!row || row.teamId !== ctx.team.id) throw notFound(`OAR session ${sessionId}`);
      const { afterSeq: queryAfterSeq, viewKind: requestedViewKind } = parseWith(
        oarSessionEventsQuerySchema,
        c.req.query(),
        'query',
      );
      const rawLastEventId =
        c.req.query('afterSeq') === undefined ? c.req.header('last-event-id') : undefined;
      const parsedLastEventId =
        rawLastEventId !== undefined && /^\d+$/.test(rawLastEventId.trim())
          ? Number.parseInt(rawLastEventId.trim(), 10)
          : undefined;
      const afterSeq = parsedLastEventId ?? queryAfterSeq;
      const viewKind = requestedViewKind ?? (row.kind === 'coordinator' ? 'coordinator' : 'worker');
      const store = oarStreamStoreOf(ctx);

      if (afterSeq > 0) {
        const head = await store.read({ sessionId, viewKind, limit: 1 });
        if (afterSeq > head.latestGlobalSeq) {
          return c.json(
            {
              error: 'cursor_expired',
              afterSeq,
              latestGlobalSeq: head.latestGlobalSeq,
            },
            410,
          );
        }
      }

      return openSseStream(c, async (stream) => {
        let lastGlobalSeq = afterSeq;
        let overflowed = false;
        const buffered: StreamServerEvent[] = [];
        let replaying = true;
        const conn = createSerialConnection<{ data: string; id?: string }>(
          (payload) => stream.writeSSE(payload),
          { onOverflow: () => stream.abort() },
        );

        const serializeCheckpointEvent = (checkpoint: StreamViewCheckpoint): string =>
          JSON.stringify(
            streamServerEventSchema.parse({
              type: 'checkpoint',
              sessionId,
              checkpoint,
            }),
          );

        const send = (event: StreamServerEvent): void => {
          if (event.type === 'records') {
            const fresh = event.records.filter((record) => record.globalSeq > lastGlobalSeq);
            if (fresh.length === 0) return;
            lastGlobalSeq = Math.max(...fresh.map((record) => record.globalSeq));
            const wireRecords = viewKind === 'worker' ? compactWorkerStreamRecords(fresh) : fresh;
            const wire: StreamServerEvent = {
              type: 'records',
              sessionId,
              records: wireRecords,
            };
            conn.send({ data: JSON.stringify(wire), id: String(lastGlobalSeq) });
            return;
          }
          if (event.type === 'checkpoint') {
            if (event.checkpoint.viewKind !== viewKind) return;
            conn.send({ data: serializeCheckpointEvent(event.checkpoint) });
            return;
          }
          const wire = streamServerEventSchema.parse({
            type: 'gap',
            sessionId,
            afterSeq: event.afterSeq,
            expectedSeq: event.expectedSeq,
          });
          conn.send({ data: JSON.stringify(wire) });
        };

        const unsubscribe = store.subscribe(sessionId, (event) => {
          if (!replaying) {
            send(event);
            return;
          }
          if (buffered.length >= SSE_MAX_PENDING_WRITES) {
            overflowed = true;
            stream.abort();
            return;
          }
          buffered.push(event);
        });
        let release = (): void => {};
        const held = new Promise<void>((resolve) => {
          release = resolve;
        });
        const timer = setInterval(() => {
          conn.send({ data: '' });
        }, 10_000);
        stream.onAbort(() => {
          clearInterval(timer);
          unsubscribe();
          release();
        });
        try {
          let cursor = afterSeq;
          let replayCheckpoint: StreamViewCheckpoint | null = null;
          for (;;) {
            const page = await store.read({
              sessionId,
              viewKind,
              afterSeq: cursor,
              limit: 1000,
            });
            if (page.checkpoint !== null) replayCheckpoint = page.checkpoint;
            if (overflowed || page.records.length === 0) break;
            send({ type: 'records', sessionId, records: page.records });
            const max = Math.max(...page.records.map((record) => record.globalSeq));
            if (max <= cursor) break;
            cursor = max;
            if (page.records.length < 1000) break;
          }
          if (!overflowed) {
            let sentReplayCheckpointSeq = 0;
            let sentReplayCheckpointCreatedAt = 0;
            let sentReplayCheckpointWire: string | null = null;
            if (
              replayCheckpoint !== null &&
              replayCheckpoint.viewKind === viewKind &&
              replayCheckpoint.globalSeq > afterSeq
            ) {
              sentReplayCheckpointSeq = replayCheckpoint.globalSeq;
              sentReplayCheckpointCreatedAt = replayCheckpoint.createdAt;
              sentReplayCheckpointWire = serializeCheckpointEvent(replayCheckpoint);
              conn.send({ data: sentReplayCheckpointWire });
            }
            let replayMatchIndex = -1;
            if (sentReplayCheckpointWire !== null) {
              for (let i = buffered.length - 1; i >= 0; i -= 1) {
                const candidate = buffered[i];
                if (
                  candidate?.type === 'checkpoint' &&
                  candidate.checkpoint.viewKind === viewKind &&
                  serializeCheckpointEvent(candidate.checkpoint) === sentReplayCheckpointWire
                ) {
                  replayMatchIndex = i;
                  break;
                }
              }
            }
            replaying = false;
            for (const [index, event] of buffered.entries()) {
              if (overflowed) break;
              if (
                event.type === 'checkpoint' &&
                event.checkpoint.viewKind === viewKind &&
                sentReplayCheckpointWire !== null
              ) {
                if (event.checkpoint.globalSeq < sentReplayCheckpointSeq) continue;
                if (event.checkpoint.globalSeq === sentReplayCheckpointSeq) {
                  const coveredByReplay =
                    replayMatchIndex >= 0
                      ? index <= replayMatchIndex
                      : event.checkpoint.createdAt < sentReplayCheckpointCreatedAt;
                  if (
                    coveredByReplay ||
                    serializeCheckpointEvent(event.checkpoint) === sentReplayCheckpointWire
                  ) {
                    continue;
                  }
                }
              }
              send(event);
            }
            await held;
          }
        } finally {
          clearInterval(timer);
          unsubscribe();
          release();
        }
      });
    });
  return sub1;
}

export async function stopOarSessionByOwner(
  ctx: AppContext,
  sessionId: string,
  options: { allowHelper?: boolean } = {},
): Promise<{ ok: true; aborted: boolean; status: string; sent?: boolean }> {
  const row = sessionRow(ctx, sessionId);
  if (!row || row.teamId !== ctx.team.id) throw notFound(`OAR session ${sessionId}`);
  const allowed =
    options.allowHelper === false
      ? row.kind === 'worker'
      : row.kind === 'worker' || row.kind === 'helper';
  if (!allowed) {
    throw new HttpError(409, 'Only worker or helper sessions can be stopped');
  }
  const settled = new Set([
    'completed',
    'failed',
    'disposed',
    'aborted',
    'interrupted',
    'warm_idle',
  ]);
  if (settled.has(row.status) || row.status === 'stopping') {
    if (row.status === 'completed' || row.status === 'warm_idle' || row.status === 'disposed') {
      closeOarWorkerCardsForSession(oarControlPlaneDepsOf(ctx), sessionId, {
        includeParked: true,
      });
    }
    return { ok: true, aborted: false, status: row.status };
  }
  cancelPendingOarSessionFollowups(ctx.db, sessionId);
  closeOarWorkerCardsForSession(oarControlPlaneDepsOf(ctx), sessionId);
  const controlDeps = { db: ctx.db, hub: ctx.hub, machineHub: ctx.machineHub };
  let sent = false;
  try {
    sent = sendOarWorkerControl(controlDeps as never, row as never, 'abort', {
      reason: 'owner_abort',
      offlineTolerant: true,
    });
  } catch {}
  const now = Date.now();
  try {
    const store = oarStreamStoreOf(ctx);
    const epochRecords = store
      .readAll(sessionId)
      .filter((record) => record.runEpoch === row.runEpoch);
    const last = epochRecords[epochRecords.length - 1];
    const oarSeq = (last?.oarSeq ?? -1) + 1;
    await store.append({
      sessionId,
      runEpoch: row.runEpoch,
      records: [
        {
          oarSeq,
          at: now,
          kind: 'lifecycle',
          payload: { event: 'turn_aborted', reason: 'owner_abort' },
        },
      ],
    });
  } catch {}
  if (row.kind === 'worker') {
    cascadeStopHelpersForParent(ctx.db, sessionId, now);
  }
  ctx.db
    .update(session)
    .set({
      status: row.kind === 'helper' ? 'interrupted' : 'failed',
      queuedAt: null,
      closedAt: now,
      updatedAt: now,
    })
    .where(and(eq(session.id, sessionId), eq(session.teamId, ctx.team.id)))
    .run();
  if (row.machineId !== null) {
    promoteNextQueuedHelper(ctx.db, {
      teamId: ctx.team.id,
      machineId: row.machineId,
      ...(ctx.maxRunningHelpers !== undefined ? { maxRunningHelpers: ctx.maxRunningHelpers } : {}),
    });
    notifyHelperSlotChange(row.machineId);
  }
  ctx.hub.publish(ctx.team.id, () => ({ type: 'session.updated' }));
  if (row.kind === 'helper' && row.parentSessionId !== null) {
    recordHelperReport(ctx.db, {
      teamId: ctx.team.id,
      helperSessionId: sessionId,
      parentSessionId: row.parentSessionId,
      turn: row.runEpoch,
      outcome: 'aborted',
      summary: 'Helper stopped by owner.',
      now,
    });
  }
  if (row.kind === 'worker') {
    try {
      settleOarWorkerTodoStopped(svcOf(ctx), {
        id: sessionId,
        teamId: ctx.team.id,
        kind: 'worker',
      });
    } catch {}
    endMergeOfStoppedSession(oarWorkerDispatchOf(ctx), sessionId);
  }
  const fresh = sessionRow(ctx, sessionId);
  return { ok: true, aborted: true, status: fresh?.status ?? 'failed', sent };
}
