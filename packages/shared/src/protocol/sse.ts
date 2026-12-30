import { z } from 'zod';
import {
  accountLoginQrSchema,
  accountSwitchReasonSchema,
  accountSwitchStateSchema,
} from '../models/runner-accounts.js';
import {
  topModelsOrganizeStatusSchema,
  topModelsOrganizeTriggerSchema,
  topModelsSchema,
} from '../models/top-models.js';
import { addVendorLoginUrlIssue } from '../tools/external-url.js';
import { buildRecordSchema } from './build.js';
import { recordId } from './common.js';
import { machineOfflineReasonSchema } from './machine.js';
import { MACHINE_API_ROUTES } from './machine-api.js';
import { accountVendorSchema } from './machine-capabilities.js';
import { transcriptRowSchema } from './message.js';
import { notificationRecordSchema } from './notification.js';
import { stepActivitySchema, stepJournalRowSchema } from './step.js';
import { streamRecordSchema } from './stream.js';
import { todoRecordSchema } from './todo.js';

export const SSE_EVENT_TYPES = {
  machinePresence: 'machine_presence',
  sessionUpdated: 'session.updated',
  projectUpdated: 'project.updated',
  todoDeleted: 'todo.deleted',
  topModelsOrganize: 'top_models.organize',
} as const;

export const SSE_CHANNELS = [
  {
    id: 'team',
    endpoint: '/api/teams/{id}/stream',
    audience: 'browser',
    note: '团队流（每个标签页唯一的浏览器流）：hello/ping/machine_presence/todo/build/project.updated/chief.updated/notification，以及承载已订阅会话事件的 conversation 信封；会话订阅由 PUT /api/streams/{connectionId}/conversations 设定',
  },
  {
    id: 'conversation',
    endpoint: '/api/conversations/{id}/stream',
    audience: 'ios',
    note: '会话流（仅供 iOS 客户端；浏览器改走团队流内的 conversation 信封）：transcript 实时流（r3 §3.5 抓包）；逐事件载荷未枚举，承载 pi 流词表 [推断]（protocol/executor.ts）',
  },
  {
    id: 'machine',
    endpoint: MACHINE_API_ROUTES.stream,
    audience: 'daemon',
    note: '机器 wake：低延迟派发唤醒 + sync 命令（M7 #319；r3 §1.5）',
  },
] as const;

export const TEAM_STREAM_PING_INTERVAL_MS = 10_000;

export const STREAM_RESTART_CLOSE_CODE = 1012;

export const pingEventSchema = z.object({
  type: z.literal('ping'),
  seq: z.number().int(),
});

export const machinePresenceEventSchema = z.object({
  type: z.literal(SSE_EVENT_TYPES.machinePresence),
  machineId: recordId,
  online: z.boolean(),
  offlineReason: machineOfflineReasonSchema.nullable().optional(),
});

export const machineEnrollmentsEventSchema = z.object({
  type: z.literal('machine_enrollments'),
});

export const todoDocEventSchema = z.object({
  type: z.literal('todo'),
  v: z.number().int(),
  doc: todoRecordSchema,
});

export const buildDocEventSchema = z.object({
  type: z.literal('build'),
  v: z.number().int(),
  projectId: recordId.optional(),
  doc: buildRecordSchema,
});

export const notificationDeliverySchema = z.object({
  id: z.string(),
  targetClientId: z.string().nullable(),
});
export type NotificationDelivery = z.infer<typeof notificationDeliverySchema>;

export const notificationEventSchema = z.object({
  type: z.literal('notification'),
  notification: notificationRecordSchema,
  delivery: notificationDeliverySchema.optional(),
});

export const computerStateEventSchema = z.object({
  type: z.literal('computer.state'),
});
export type ComputerStateEvent = z.infer<typeof computerStateEventSchema>;

export const chiefUpdatedEventSchema = z.object({
  type: z.literal('chief.updated'),
});
export type ChiefUpdatedEvent = z.infer<typeof chiefUpdatedEventSchema>;

export const projectUpdatedEventSchema = z.object({
  type: z.literal(SSE_EVENT_TYPES.projectUpdated),
  projectId: recordId,
});
export type ProjectUpdatedEvent = z.infer<typeof projectUpdatedEventSchema>;

export const todoDeletedEventSchema = z.object({
  type: z.literal(SSE_EVENT_TYPES.todoDeleted),
  todoId: recordId,
});
export type TodoDeletedEvent = z.infer<typeof todoDeletedEventSchema>;

export const conversationMessageEventSchema = z.object({
  type: z.literal('message'),
  conversationId: recordId.optional(),
  message: transcriptRowSchema,
  deliveredQueue: z.object({ conversationId: recordId, messageId: recordId }).optional(),
  clientMessageId: z.string().min(1).max(200).optional(),
  runSettled: z.boolean().optional(),
});
export type ConversationMessageEvent = z.infer<typeof conversationMessageEventSchema>;

export const conversationTextDeltaEventSchema = z.object({
  type: z.literal('text_delta'),
  text: z.string(),
});

export const conversationThinkingDeltaEventSchema = z.object({
  type: z.literal('thinking_delta'),
  text: z.string(),
});

export const conversationStepEventSchema = z.object({
  type: z.literal('step'),
  step: stepJournalRowSchema,
});
export type ConversationStepEvent = z.infer<typeof conversationStepEventSchema>;

export const conversationActivityEventSchema = z.object({
  type: z.literal('activity'),
  activity: stepActivitySchema,
});
export type ConversationActivityEvent = z.infer<typeof conversationActivityEventSchema>;

export const conversationStreamEventSchema = z.discriminatedUnion('type', [
  pingEventSchema,
  conversationMessageEventSchema,
  conversationTextDeltaEventSchema,
  conversationThinkingDeltaEventSchema,
  conversationStepEventSchema,
  conversationActivityEventSchema,
]);
export type ConversationStreamEvent = z.infer<typeof conversationStreamEventSchema>;

export const streamHelloEventSchema = z.object({
  type: z.literal('hello'),
  connectionId: z.string().min(1),
  followRevision: z.literal(true).optional(),
});
export type StreamHelloEvent = z.infer<typeof streamHelloEventSchema>;

export const conversationEnvelopeEventSchema = z.object({
  type: z.literal('conversation'),
  conversationId: recordId,
  event: conversationStreamEventSchema.or(z.object({ type: z.literal('preview_reset') })),
});
export type ConversationEnvelopeEvent = z.infer<typeof conversationEnvelopeEventSchema>;

export const MAX_STREAM_CONVERSATIONS = 16;

const followRevisionSchema = z.number().int().nonnegative();

export const streamConversationsBodySchema = z.object({
  conversationIds: z.array(recordId).max(MAX_STREAM_CONVERSATIONS),
  revision: followRevisionSchema.optional(),
});

export const streamFollowAckSchema = z.object({ revision: followRevisionSchema });

export const accountLoginStateSchema = z.enum([
  'starting',
  'open-url',
  'enter-code',
  'scan',
  'completed',
  'failed',
  'cancelled',
]);
export type AccountLoginState = z.infer<typeof accountLoginStateSchema>;

const accountLoginPayloadShape = z.object({
  machineId: recordId,
  vendor: accountVendorSchema,
  loginId: z.string().min(1).max(64),
  state: accountLoginStateSchema,
  url: z.string().min(1).max(4096).optional(),
  userCode: z.string().min(1).max(256).optional(),
  qr: accountLoginQrSchema.optional(),
  accountId: z.string().min(1).max(64).optional(),
  identity: z.string().min(1).max(200).optional(),
  error: z.string().max(1000).optional(),
});
export const accountLoginPayloadSchema =
  accountLoginPayloadShape.superRefine(addVendorLoginUrlIssue);
export type AccountLoginPayload = z.infer<typeof accountLoginPayloadSchema>;

export const accountLoginEventSchema = accountLoginPayloadShape
  .extend({ type: z.literal('account_login') })
  .superRefine(addVendorLoginUrlIssue);
export type AccountLoginEvent = z.infer<typeof accountLoginEventSchema>;

export const accountSwitchEventSchema = z.object({
  type: z.literal('account_switch'),
  machineId: z.string().min(1).max(128),
  vendor: accountVendorSchema,
  fromAccountId: z.string().min(1).max(64),
  toAccountId: z.string().min(1).max(64).optional(),
  state: accountSwitchStateSchema,
  automatic: z.boolean(),
  sessionIds: z.array(z.string().min(1).max(128)).max(500).optional(),
  reason: accountSwitchReasonSchema.optional(),
});
export type AccountSwitchEvent = z.infer<typeof accountSwitchEventSchema>;

export const accountSyncEventSchema = z.object({ type: z.literal('account_sync') });

export const topModelsOrganizeEventSchema = z.object({
  type: z.literal(SSE_EVENT_TYPES.topModelsOrganize),
  jobId: z.string().min(1).max(128),
  status: topModelsOrganizeStatusSchema,
  trigger: topModelsOrganizeTriggerSchema,
  startedAt: z.number().int().nonnegative(),
  finishedAt: z.number().int().nonnegative().optional(),
  count: z.number().int().nonnegative().optional(),
  models: topModelsSchema.optional(),
  updatedAt: z.number().nullable().optional(),
  previousModels: topModelsSchema.optional(),
  unverifiedCount: z.number().int().nonnegative().optional(),
  cacheHits: z.number().int().nonnegative().optional(),
  webLookups: z.number().int().nonnegative().optional(),
  skippedUnchanged: z.boolean().optional(),
  error: z.string().max(1000).optional(),
  code: z.string().max(128).optional(),
});
export type TopModelsOrganizeEvent = z.infer<typeof topModelsOrganizeEventSchema>;

const oarSubscribeControlFrameSchema = z.object({
  type: z.literal('oar.subscribe'),
  sessionId: recordId,
  afterSeq: z.number().int().min(0).optional(),
  viewKind: z.enum(['coordinator', 'worker']).optional(),
});

const oarUnsubscribeControlFrameSchema = z.object({
  type: z.literal('oar.unsubscribe'),
  sessionId: recordId,
});

export const teamStreamClientFrameSchema = z.discriminatedUnion('type', [
  oarSubscribeControlFrameSchema,
  oarUnsubscribeControlFrameSchema,
]);

const oarRecordsEventSchema = z.object({
  type: z.literal('oar.records'),
  sessionId: recordId,
  records: z.array(streamRecordSchema).min(1),
});

const oarExpiredEventSchema = z.object({
  type: z.literal('oar.expired'),
  sessionId: recordId,
  afterSeq: z.number().int().min(0).optional(),
  latestGlobalSeq: z.number().int().min(0).optional(),
});

export const teamStreamEventSchema = z.discriminatedUnion('type', [
  z.object({ type: z.literal('ping') }),
  machinePresenceEventSchema,
  machineEnrollmentsEventSchema,
  todoDocEventSchema,
  buildDocEventSchema,
  notificationEventSchema,
  computerStateEventSchema,
  chiefUpdatedEventSchema,
  accountLoginEventSchema,
  accountSwitchEventSchema,
  accountSyncEventSchema,
  topModelsOrganizeEventSchema,
  streamHelloEventSchema,
  conversationEnvelopeEventSchema,
  oarRecordsEventSchema,
  oarExpiredEventSchema,
]);
export type TeamStreamEvent = z.infer<typeof teamStreamEventSchema>;
