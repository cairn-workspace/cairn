import { z } from 'zod';
import { askUserQuestionSchema } from './message.js';

export const LOCAL_API_DIR_NAME = 'local-api';
export const LOCAL_API_URL_FILE = 'url';
export const LOCAL_API_TOKEN_FILE = 'token';
export const LOCAL_API_HEADERS_FILE = 'headers';
export const LOCAL_API_SETTINGS_FILE = 'local-api.json';
export const LOCAL_API_BODY_LIMIT_BYTES = 32 * 1024;

export const localApiStatusSchema = z.object({
  enabled: z.boolean(),
  running: z.boolean(),
  url: z.string().nullable(),
  envControlled: z.boolean(),
  stateDir: z.string(),
});
export type LocalApiStatus = z.infer<typeof localApiStatusSchema>;

export const putLocalApiBodySchema = z
  .object({
    enabled: z.boolean(),
  })
  .strict();
export type PutLocalApiBody = z.infer<typeof putLocalApiBodySchema>;

export const localApiMessageBodySchema = z
  .object({
    text: z.string().trim().min(1).max(16_000),
    threadId: z.string().min(1).optional(),
    projectId: z.string().min(1).nullish(),
    clientMessageId: z.string().min(1).max(200).optional(),
    tz: z.string().min(1).max(64).optional(),
  })
  .strict();
export type LocalApiMessageBody = z.infer<typeof localApiMessageBodySchema>;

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
