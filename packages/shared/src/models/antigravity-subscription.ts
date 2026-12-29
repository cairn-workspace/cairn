import { z } from 'zod';
import { subscriptionCheckSchema } from './subscription-check.js';

export const ANTIGRAVITY_TOKEN_REGEX = /^[A-Za-z0-9._~$+/=-]{16,4096}$/;

export const ANTIGRAVITY_MODEL_NAME_MAX_LENGTH = 256;

const INTERNAL_ANTIGRAVITY_MODEL_ID_PATTERNS = [
  /^chat_\d+$/i,
  /^tab_/i,
  /-image$/i,
  /-tiered$/i,
  /^models\//i,
] as const;

export function isInternalAntigravityModelId(id: string): boolean {
  const trimmed = id.trim();
  if (trimmed === '') return true;
  return INTERNAL_ANTIGRAVITY_MODEL_ID_PATTERNS.some((pattern) => pattern.test(trimmed));
}

export const antigravitySubscriptionModelSchema = z.strictObject({
  id: z.string().min(1).max(256),
  name: z.string().min(1).max(ANTIGRAVITY_MODEL_NAME_MAX_LENGTH),
});

export type AntigravitySubscriptionModel = z.infer<typeof antigravitySubscriptionModelSchema>;

export const antigravitySubscriptionSchema = z.object({
  id: z.string(),
  kind: z.literal('antigravity-subscription'),
  label: z.string(),
  accountName: z.string().nullable().optional(),
  hasToken: z.boolean(),
  runnerId: z.string().nullable().optional(),
  expiresAt: z.number().int().nullable(),
  enabled: z.boolean().optional(),
  enabledAt: z.number().int().nullable().optional(),
  models: z.array(antigravitySubscriptionModelSchema).optional(),
  createdAt: z.number().int(),
});

export type AntigravitySubscription = z.infer<typeof antigravitySubscriptionSchema>;

export const createAntigravitySubscriptionSchema = z.object({
  label: z.string().trim().min(1).max(100),
  token: z
    .string()
    .trim()
    .regex(ANTIGRAVITY_TOKEN_REGEX, 'Invalid credential format')
    .nullable()
    .optional(),
  expiresAt: z.number().int().positive().nullable().optional(),
  runnerId: z.string().min(1).max(256).optional(),
});

export type CreateAntigravitySubscription = z.infer<typeof createAntigravitySubscriptionSchema>;

export const renameAntigravitySubscriptionSchema = z
  .object({
    label: z.string().trim().min(1).max(100).optional(),
    models: z.array(antigravitySubscriptionModelSchema).max(2000).optional(),
    runnerId: z.string().min(1).max(256).optional(),
    token: z.string().trim().regex(ANTIGRAVITY_TOKEN_REGEX, 'Invalid credential format').optional(),
    expiresAt: z.number().int().positive().nullable().optional(),
  })
  .refine(
    (body) =>
      body.label !== undefined ||
      body.models !== undefined ||
      body.runnerId !== undefined ||
      body.token !== undefined ||
      body.expiresAt !== undefined,
    { message: 'Nothing to update' },
  );

export type PatchAntigravitySubscription = z.infer<typeof renameAntigravitySubscriptionSchema>;

export const antigravitySubscriptionVerifyResultSchema = z.object({
  ok: z.boolean(),
  reason: z.enum(['auth', 'timeout', 'unavailable', 'failed', 'missing_local_login']).optional(),
  runnerName: z.string().nullable().optional(),
  check: subscriptionCheckSchema.optional(),
});

export type AntigravitySubscriptionVerifyResult = z.infer<
  typeof antigravitySubscriptionVerifyResultSchema
>;
