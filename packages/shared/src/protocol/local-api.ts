import { z } from 'zod';
import { askUserQuestionSchema } from './message.js';

export const LOCAL_API_DIR_NAME = 'local-api';
export const LOCAL_API_URL_FILE = 'url';
export const LOCAL_API_TOKEN_FILE = 'token';
export const LOCAL_API_HEADERS_FILE = 'headers';
export const LOCAL_API_BODY_LIMIT_BYTES = 32 * 1024;
export const LOCAL_API_UPLOAD_BODY_LIMIT_BYTES = 10 * 1024 * 1024;

export const localApiTurnOriginSchema = z.enum(['typed', 'woken']);
export type LocalApiTurnOrigin = z.infer<typeof localApiTurnOriginSchema>;

export const localApiStatusSchema = z.object({
  enabled: z.boolean(),
  running: z.boolean(),
  url: z.string().nullable(),
  envControlled: z.boolean(),
  stateDir: z.string(),
});
export type LocalApiStatus = z.infer<typeof localApiStatusSchema>;

export const localApiMessageBodySchema = z
  .object({
    text: z.string().trim().min(1).max(16_000),
    threadId: z.string().min(1).optional(),
    projectId: z.string().min(1).nullish(),
    clientMessageId: z.string().min(1).max(200).optional(),
    tz: z.string().min(1).max(64).optional(),
    origin: localApiTurnOriginSchema.optional(),
  })
  .strict();
export type LocalApiMessageBody = z.infer<typeof localApiMessageBodySchema>;

export const localApiUploadBodySchema = z
  .object({
    fileName: z.string().trim().min(1).max(255),
    mimeType: z.string().trim().min(1).max(128).optional(),
    contentBase64: z.string().min(1),
    scope: z.enum(['spec', 'message']).optional(),
  })
  .strict();
export type LocalApiUploadBody = z.infer<typeof localApiUploadBodySchema>;

export const localApiUploadResponseSchema = z.object({
  ok: z.literal(true),
  id: z.string(),
  key: z.string(),
  fileName: z.string(),
  mimeType: z.string(),
  sizeBytes: z.number().int().nonnegative(),
  token: z.string(),
});
export type LocalApiUploadResponse = z.infer<typeof localApiUploadResponseSchema>;

export const localApiPresenceStateSchema = z.enum(['online', 'away']);
export type LocalApiPresenceState = z.infer<typeof localApiPresenceStateSchema>;

export const localApiPresenceBodySchema = z
  .object({
    state: localApiPresenceStateSchema,
    threadId: z.string().min(1).nullish(),
    idleSec: z
      .number()
      .int()
      .min(0)
      .max(86_400 * 30)
      .optional(),
    screenLocked: z.boolean().optional(),
    clientId: z.string().trim().min(1).max(128).optional(),
  })
  .strict();
export type LocalApiPresenceBody = z.infer<typeof localApiPresenceBodySchema>;

export const localApiMessageItemSchema = z.object({
  id: z.string(),
  role: z.enum(['system', 'user', 'assistant']),
  content: z.unknown(),
  projectId: z.string().nullable(),
  origin: z.string().nullable(),
  createdAt: z.number(),
});
export type LocalApiMessageItem = z.infer<typeof localApiMessageItemSchema>;

export const localApiMessagesResponseSchema = z.object({
  threadId: z.string(),
  running: z.boolean(),
  lastTurnError: z.string().nullable(),
  messages: z.array(localApiMessageItemSchema),
});
export type LocalApiMessagesResponse = z.infer<typeof localApiMessagesResponseSchema>;

export const localApiApprovalDecisionSchema = z.enum(['accept', 'decline', 'allow-once', 'refuse']);
export type LocalApiApprovalDecision = z.infer<typeof localApiApprovalDecisionSchema>;

export const localApiApprovalRespondBodySchema = z
  .object({
    decision: localApiApprovalDecisionSchema,
  })
  .strict();
export type LocalApiApprovalRespondBody = z.infer<typeof localApiApprovalRespondBodySchema>;

export const localApiPendingQuestionSchema = z.object({
  requestId: z.string(),
  threadId: z.string(),
  projectId: z.string().nullable(),
  parked: z.boolean(),
  questions: z.array(askUserQuestionSchema),
  createdAt: z.number(),
});
export type LocalApiPendingQuestion = z.infer<typeof localApiPendingQuestionSchema>;

export const localApiPendingApprovalSchema = z.object({
  requestId: z.string(),
  actionId: z.string(),
  targetId: z.string(),
  threadId: z.string().nullable(),
  requiresPersonInApp: z.boolean(),
  questions: z.array(askUserQuestionSchema),
  expiresAt: z.number(),
  createdAt: z.number(),
});
export type LocalApiPendingApproval = z.infer<typeof localApiPendingApprovalSchema>;

export const localApiPendingResponseSchema = z.object({
  questions: z.array(localApiPendingQuestionSchema),
  approvals: z.array(localApiPendingApprovalSchema),
});
export type LocalApiPendingResponse = z.infer<typeof localApiPendingResponseSchema>;
