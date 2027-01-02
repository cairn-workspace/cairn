import { z } from 'zod';
import { UI_SHARED } from '../i18n/ui/shared.js';
import { agentRecordSchema } from '../models/agent.js';
import { conversationModelSchema } from '../models/conversation-model.js';
import { contextCacheSchema, tokenUsageSchema } from '../models/token-usage.js';
import { ATTACHMENT_TOKEN_LINE, renderAttachmentTokensToLabels } from './attachment-token.js';
import { epochMs, messageArrivalSchema, nonBlankText, phaseSchema, recordId } from './common.js';
import { stepQueueBlockedSchema } from './machine-capabilities.js';
import { replyQuoteText } from './reply-quote.js';
import { runtimeBlockSchema } from './runtime-block.js';

export const chiefIdFormat = (userId: string, teamId: string) => `chief-${userId}-${teamId}`;

export const CHIEF_THREAD_ID_PREFIX = 'chief-';

export function isChiefConversationId(id: string): boolean {
  return id.startsWith(CHIEF_THREAD_ID_PREFIX);
}

export const CHIEF_DIGEST_THREAD_ID_PREFIX = `${CHIEF_THREAD_ID_PREFIX}digest-`;

export function isChiefDigestThreadId(id: string): boolean {
  return id.startsWith(CHIEF_DIGEST_THREAD_ID_PREFIX);
}

export function chiefDigestThreadId(chiefId: string): string {
  return `${CHIEF_DIGEST_THREAD_ID_PREFIX}${chiefId}`;
}

export const CHIEF_MEMORY_THREAD_ID_PREFIX = `${CHIEF_THREAD_ID_PREFIX}memory-`;

export function isChiefMemoryThreadId(id: string): boolean {
  return id.startsWith(CHIEF_MEMORY_THREAD_ID_PREFIX);
}

export function chiefMemoryThreadId(chiefId: string): string {
  return `${CHIEF_MEMORY_THREAD_ID_PREFIX}${chiefId}`;
}

export const CHIEF_BACKGROUND_THREAD_ID_PREFIX = `${CHIEF_THREAD_ID_PREFIX}background-`;

export function isChiefBackgroundThreadId(id: string): boolean {
  return id.startsWith(CHIEF_BACKGROUND_THREAD_ID_PREFIX);
}

export function chiefBackgroundThreadId(chiefId: string, scope: string): string {
  return `${CHIEF_BACKGROUND_THREAD_ID_PREFIX}${chiefId}-${scope}`;
}

export const CHIEF_AUTOMATION_THREAD_ID_PREFIX = `${CHIEF_BACKGROUND_THREAD_ID_PREFIX}automation-`;

export function isChiefAutomationThreadId(id: string): boolean {
  return id.startsWith(CHIEF_AUTOMATION_THREAD_ID_PREFIX);
}

export function chiefAutomationThreadId(scheduleId: string): string {
  return `${CHIEF_AUTOMATION_THREAD_ID_PREFIX}${scheduleId}`;
}

export function scheduleIdFromAutomationThreadId(id: string): string | null {
  return isChiefAutomationThreadId(id) ? id.slice(CHIEF_AUTOMATION_THREAD_ID_PREFIX.length) : null;
}

export function isChiefSideThreadId(id: string): boolean {
  return (
    isChiefDigestThreadId(id) ||
    isChiefMemoryThreadId(id) ||
    isChiefBackgroundThreadId(id) ||
    isChiefAutomationThreadId(id)
  );
}

export function newChiefThreadId(uuidv7: string): string {
  return `${CHIEF_THREAD_ID_PREFIX}${uuidv7}`;
}

export const chiefRecordSchema = z.object({
  id: z.string(),
  userId: recordId,
  teamId: recordId,
  agent: z.object({ agentId: recordId }).nullable(),
  lastTurnAt: epochMs.nullable(),
  createdAt: epochMs,
  tz: z.string().nullable().optional(),
});
export type ChiefRecord = z.infer<typeof chiefRecordSchema>;

export const chiefWatchSchema = z.object({
  todoId: recordId,
  projectId: recordId.nullable(),
  seqNum: z.number().int(),
  title: z.string(),
  projectName: z.string(),
  phase: phaseSchema,
  reason: z.string(),
  createdAt: epochMs,
  threadId: recordId,
  threadTitle: z.string(),
});
export type ChiefWatch = z.infer<typeof chiefWatchSchema>;

export const CHIEF_WATCH_REASON_DISPATCH =
  'Dispatched by the Coordinator: report back when it parks at a gate or settles.';

export const activeRunSchema = z
  .object({
    phase: z.string(),
    tool: z.object({ toolName: z.string() }).optional(),
  })
  .loose()
  .nullable();
export type ActiveRun = z.infer<typeof activeRunSchema>;

export const holdingUpdatesReasonSchema = z.enum(['active_chat', 'concurrent_workers', 'away']);
export type HoldingUpdatesReason = z.infer<typeof holdingUpdatesReasonSchema>;

export const heldWakeEventSchema = z.object({
  todoId: recordId,
  title: z.string(),
  status: z.enum(['completed', 'failed', 'stopped']),
  detail: z.string().optional(),
  receivedAt: epochMs,
});
export type HeldWakeEvent = z.infer<typeof heldWakeEventSchema>;

export const holdingUpdatesStateSchema = z.object({
  heldCount: z.number().int().min(1),
  todoIds: z.array(recordId),
  doneCount: z.number().int().min(0),
  failedCount: z.number().int().min(0),
  stillWorkingCount: z.number().int().min(0),
  needsYouCount: z.number().int().min(0),
  reason: holdingUpdatesReasonSchema,
  heldSince: epochMs,
  flushAt: epochMs.nullable(),
  presence: z.enum(['active', 'away']),
  presenceRule: z.string().optional(),
  events: z.array(heldWakeEventSchema).optional(),
});
export type HoldingUpdatesState = z.infer<typeof holdingUpdatesStateSchema>;

export const chiefOrchestrationActivitySchema = z.object({
  machineId: recordId,
  running: z.number().int(),
  waiting: z.number().int(),
});
export type ChiefOrchestrationActivity = z.infer<typeof chiefOrchestrationActivitySchema>;

const outageFacts = { model: z.string().nullable(), retryAt: epochMs.nullable() };
export const chiefOutageSchema = z.discriminatedUnion('reason', [
  z.object({
    reason: z.enum(['quota', 'paused', 'capacity', 'subscription', 'runner-offline']),
    ...outageFacts,
  }),
  z.object({ reason: z.literal('runtime-block'), ...outageFacts, block: runtimeBlockSchema }),
]);
export type ChiefOutage = z.infer<typeof chiefOutageSchema>;
export type ServiceOutage = Exclude<ChiefOutage, { reason: 'runtime-block' }>;

export const chiefPendingMessageSchema = z.object({
  messageId: z.string(),
  state: z.enum(['steering', 'queued', 'held']),
});
export type ChiefPendingMessage = z.infer<typeof chiefPendingMessageSchema>;

export const chiefMessageDeliverySchema = z.enum(['steer', 'interrupt', 'queue', 'steer_missed']);
export type ChiefMessageDelivery = z.infer<typeof chiefMessageDeliverySchema>;

export const chiefUsageModelEntrySchema = z.object({
  raw: z.string(),
  provider: z.string().nullable(),
  providerLabel: z.string().nullable(),
  modelId: z.string(),
  modelName: z.string(),
  runtime: z.string().nullable().optional(),
});
export type ChiefUsageModelEntry = z.infer<typeof chiefUsageModelEntrySchema>;

export const chiefUsageMachineEntrySchema = z.object({
  id: recordId.nullable(),
  name: z.string(),
  osPlatform: z.string().nullable().optional(),
  osDistribution: z.string().nullable().optional(),
});
export type ChiefUsageMachineEntry = z.infer<typeof chiefUsageMachineEntrySchema>;

export const chiefUsageLatestSchema = z.object({
  engine: z.string().nullable(),
  engineRuntime: z.string().nullable().optional(),
  model: chiefUsageModelEntrySchema.nullable(),
  machine: chiefUsageMachineEntrySchema.nullable(),
});
export type ChiefUsageLatest = z.infer<typeof chiefUsageLatestSchema>;

export const chiefChannelUsageSchema = z.object({
  rows: z.array(tokenUsageSchema),
  durationSeconds: z.number().nonnegative().nullable(),
  engines: z.array(z.string()),
  machines: z.array(z.string()),
  turns: z.number().int().nonnegative(),
  latest: chiefUsageLatestSchema.optional(),
  models: z.array(chiefUsageModelEntrySchema).optional(),
  machineDetails: z.array(chiefUsageMachineEntrySchema).optional(),
});
export type ChiefChannelUsage = z.infer<typeof chiefChannelUsageSchema>;

export const chiefGetResponseSchema = z.object({
  chief: chiefRecordSchema,
  agentActor: agentRecordSchema.nullable(),
  context: z
    .object({
      tokens: z.number().int(),
      contextWindow: z.number().int(),
      compactAt: z.number().int().positive().optional(),
      resume: z.enum(['warm', 'cold', 'compacted', 'idle']).optional(),
      resumeExpiresAt: epochMs.optional(),
      resumeExpiresInMs: z.number().int().nonnegative().optional(),
      cache: contextCacheSchema.optional(),
    })
    .nullable(),
  usage: chiefChannelUsageSchema.nullable().optional(),
  conversationModel: conversationModelSchema.nullable().optional(),
  watches: z.array(chiefWatchSchema),
  wakes: z.array(z.record(z.string(), z.unknown())),
  orchestration: z
    .object({
      homeMachineId: recordId.nullable(),
      activity: z.array(chiefOrchestrationActivitySchema),
    })
    .optional(),
  outage: chiefOutageSchema.nullable().optional(),
});
export type ChiefGetResponse = z.infer<typeof chiefGetResponseSchema>;

export const COORDINATOR_NOT_READY = 'coordinator-not-ready';

export const CHIEF_ORCHESTRATION_STATES = ['queued', 'running', 'failed'] as const;

export const chiefOrchestrationSchema = z.object({
  todoId: recordId,
  state: z.enum(CHIEF_ORCHESTRATION_STATES),
  error: z.string().nullable(),
});
export type ChiefOrchestration = z.infer<typeof chiefOrchestrationSchema>;

export const chiefWaitingRerunSchema = z.enum(['ready', 'held']);
export type ChiefWaitingRerun = z.infer<typeof chiefWaitingRerunSchema>;

export const chiefThreadSchema = z.object({
  id: z.string(),
  chiefId: recordId,
  userId: recordId,
  teamId: recordId,
  projectId: recordId.nullable().optional(),
  title: z.string(),
  createdAt: epochMs,
  updatedAt: epochMs,
  lastTurnAt: epochMs.nullable(),
  session: z.object({
    runtime: z.literal('pi'),
    id: z.string(),
    openedAt: epochMs,
  }),
  pendingSessionResumeAt: epochMs.nullable(),
  toolDefHashes: z.record(z.string(), z.string()),
  toolResultHashes: z.record(z.string(), z.string()),
  activeRun: activeRunSchema,
  holdingUpdates: holdingUpdatesStateSchema.nullable().optional(),
  archived: z.boolean().optional(),
  lastTurnError: z.string().nullable().optional(),
  pending: z.array(chiefPendingMessageSchema).optional(),
  turnRunning: z.boolean().optional(),
  conversationModel: conversationModelSchema.optional(),
  waitingRerun: chiefWaitingRerunSchema.nullable().optional(),
  orchestration: chiefOrchestrationSchema.nullable().optional(),
  turnQueue: z
    .object({
      stepId: recordId.optional(),
      position: z.number().int().min(1),
      waitingFor: z
        .object({
          machineId: recordId,
          name: z.string(),
        })
        .nullable(),
      blocked: stepQueueBlockedSchema.optional(),
      lockReason: z
        .enum(['active-session', 'local-project', 'explicit-pin', 'host-subscription'])
        .optional(),
    })
    .nullable()
    .optional(),
});
export type ChiefThread = z.infer<typeof chiefThreadSchema>;

export const chiefSendMessageBodySchema = z.object({
  threadId: z.string().nullable(),
  content: nonBlankText,
  projectId: nonBlankText.nullish(),
  clientMessageId: nonBlankText.max(200),
  tz: nonBlankText.max(64).optional(),
  arrival: messageArrivalSchema.optional(),
  replyUiContext: nonBlankText.max(600).optional(),
  deferQuestions: z.boolean().optional(),
});
export type ChiefSendMessageBody = z.infer<typeof chiefSendMessageBodySchema>;

export const chiefChannelOpenBodySchema = z.object({
  tz: z.string().min(1).max(64).optional(),
});
export type ChiefChannelOpenBody = z.infer<typeof chiefChannelOpenBodySchema>;

export const chiefMemoryTraceSchema = z.object({
  teamMemoryIds: z.array(z.string()).default([]),
  teamMemoriesOmitted: z.number().int().nonnegative().default(0),
  projectMemoryIds: z.array(z.string()).default([]),
  projectMemoriesOmitted: z.number().int().nonnegative().default(0),
  recalledMemoryIds: z.array(z.string()).default([]),
});
export type ChiefMemoryTrace = z.infer<typeof chiefMemoryTraceSchema>;

export const chiefMemoryUsageResponseSchema = z.object({
  usage: chiefMemoryTraceSchema
    .extend({
      stepId: z.string(),
      threadId: z.string(),
      createdAt: epochMs,
    })
    .nullable(),
});
export type ChiefMemoryUsageResponse = z.infer<typeof chiefMemoryUsageResponseSchema>;

export const chiefStopBodySchema = z.object({
  messageId: z.string().min(1).optional(),
});
export type ChiefStopBody = z.infer<typeof chiefStopBodySchema>;

export const CHIEF_WAKE_KINDS = ['settle', 'failed'] as const;
export type ChiefWakeKind = (typeof CHIEF_WAKE_KINDS)[number];

export function chiefThreadTitle(firstMessage: string): string {
  let fallback = '';
  for (const raw of replyQuoteText(firstMessage).split('\n')) {
    const line = raw.trim();
    if (line === '') continue;
    const token = ATTACHMENT_TOKEN_LINE.exec(line);
    if (token !== null) {
      if (fallback === '') fallback = token[1] ?? '';
      continue;
    }
    const rendered = renderAttachmentTokensToLabels(line);
    if (rendered === '') continue;
    return rendered.length > 12 ? `${rendered.slice(0, 12)}…` : rendered;
  }
  return fallback.length > 12 ? `${fallback.slice(0, 12)}…` : fallback;
}

export const CHIEF_REBIND_CONFIRM_COPY = UI_SHARED['chief.rebind_confirm'].zh;

export const CHIEF_INPUT_PLACEHOLDER = UI_SHARED['chief.input_placeholder'].zh;
export const CHIEF_INPUT_PLACEHOLDER_STEERING = UI_SHARED['chief.input_placeholder_steering'].zh;
export const CHIEF_INPUT_PLACEHOLDER_QUEUED = UI_SHARED['chief.input_placeholder_queued'].zh;

export const COORDINATOR_SUMMARY_TRANSCRIPT_MAX_CHARS = 40_000;

export const COORDINATOR_MEMORY_FLUSH_TRANSCRIPT_MAX_CHARS = 40_000;
