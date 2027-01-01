import { z } from 'zod';

export const quotaGroupHoldSchema = z.object({
  limitedUntil: z.number().int().nonnegative().optional(),
  cooldownUntil: z.number().int().nonnegative().optional(),
  heldAt: z.number().int().nonnegative().optional(),
});
export type QuotaGroupHold = z.infer<typeof quotaGroupHoldSchema>;

export const quotaGroupHoldsSchema = z.object({
  gemini: quotaGroupHoldSchema.optional(),
  '3p': quotaGroupHoldSchema.optional(),
  free: quotaGroupHoldSchema.optional(),
});
export type QuotaGroupHolds = z.infer<typeof quotaGroupHoldsSchema>;

export const MAX_MODEL_HOLDS = 128;
export const modelHoldsSchema = z
  .record(z.string().min(1).max(128), quotaGroupHoldSchema)
  .refine((value) => Object.keys(value).length <= MAX_MODEL_HOLDS, {
    message: `modelHolds supports at most ${MAX_MODEL_HOLDS} entries`,
  });
export type ModelHolds = z.infer<typeof modelHoldsSchema>;

export const ACCOUNT_LIMIT_RESET_STATUSES = [
  'available',
  'redeeming',
  'redeemed',
  'unknown',
] as const;
export type AccountLimitResetStatus = (typeof ACCOUNT_LIMIT_RESET_STATUSES)[number];
export const accountLimitResetStatusSchema = z.enum(ACCOUNT_LIMIT_RESET_STATUSES);

export const machineAccountLimitResetEntrySchema = z.object({
  id: z.string().min(1).max(128),
  status: accountLimitResetStatusSchema,
  title: z.string().min(1).max(200).optional(),
  expiresAt: z.number().int().nonnegative().optional(),
});
export type MachineAccountLimitResetEntry = z.infer<typeof machineAccountLimitResetEntrySchema>;

export const machineAccountLimitResetsSchema = z.object({
  available: z.number().int().nonnegative(),
  resets: z.array(machineAccountLimitResetEntrySchema).max(32).optional(),
});
export type MachineAccountLimitResets = z.infer<typeof machineAccountLimitResetsSchema>;
