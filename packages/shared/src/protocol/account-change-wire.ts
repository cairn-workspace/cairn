import { z } from 'zod';
import { accountVendorSchema } from '../records/machine-capabilities.js';

export const ACCOUNT_CHANGE_REPLY_MIN_RUNNER_PROTOCOL = 8;

export const accountChangeRequestIdSchema = z.string().regex(/^[A-Za-z0-9_-]{16,64}$/);

export const RUNNER_ACCOUNT_CHANGE_REFUSALS = [
  'still-signed-in',
  'not-applied',
  'no-reset',
  'consent-required',
  'quota-rate-limited',
  'quota-timeout',
  'quota-probe-failed',
] as const;
export type RunnerAccountChangeRefusal = (typeof RUNNER_ACCOUNT_CHANGE_REFUSALS)[number];

export const runnerAccountChangeResultSchema = z.discriminatedUnion('status', [
  z.strictObject({ status: z.literal('done') }),
  z.strictObject({
    status: z.literal('refused'),
    refusal: z.enum(RUNNER_ACCOUNT_CHANGE_REFUSALS),
    detail: z.string().max(500),
  }),
]);
export type RunnerAccountChangeResult = z.infer<typeof runnerAccountChangeResultSchema>;

export const machineAccountChangeReplySchema = z.strictObject({
  connectionId: z.string().min(1).max(64),
  result: runnerAccountChangeResultSchema,
});
export type MachineAccountChangeReply = z.infer<typeof machineAccountChangeReplySchema>;

export const machineAccountLimitResetRequestSchema = z.object({
  idempotencyKey: z.string().trim().min(1).max(128),
  resetId: z.string().trim().min(1).max(128).optional(),
});
export type MachineAccountLimitResetRequest = z.infer<typeof machineAccountLimitResetRequestSchema>;

export const ACCOUNT_CHANGE_ERRORS = {
  runnerOutdated: 'account-change-runner-outdated',
  unconfirmed: 'account-change-unconfirmed',
  stillSignedIn: 'account-change-still-signed-in',
  notApplied: 'account-change-not-applied',
  noReset: 'account-limit-reset-unavailable',
  consentRequired: 'account-limit-reset-consent-required',
  quotaRateLimited: 'account-quota-rate-limited',
  quotaTimeout: 'account-quota-timeout',
  quotaProbeFailed: 'account-quota-probe-failed',
} as const;

export const machineAccountChangeStreamEventSchemas = [
  z.object({
    type: z.literal('machine.account.order'),
    vendor: accountVendorSchema,
    accountIds: z.array(z.string().min(1).max(64)).max(32),
    requestId: accountChangeRequestIdSchema.optional(),
  }),
  z.object({
    type: z.literal('machine.account.delete'),
    vendor: accountVendorSchema,
    accountId: z.string().min(1).max(64),
    everywhere: z.literal(true).optional(),
    requestId: accountChangeRequestIdSchema.optional(),
  }),
  z.object({
    type: z.literal('machine.account.redeem_limit_reset'),
    vendor: accountVendorSchema,
    accountId: z.string().min(1).max(64),
    idempotencyKey: z.string().min(1).max(128),
    resetId: z.string().min(1).max(128).optional(),
    requestId: accountChangeRequestIdSchema.optional(),
  }),
  z.object({
    type: z.literal('machine.account.refresh_quota'),
    vendor: accountVendorSchema,
    accountId: z.string().min(1).max(64),
    requestId: accountChangeRequestIdSchema.optional(),
  }),
] as const;
