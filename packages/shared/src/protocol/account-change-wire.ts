import { z } from 'zod';

export const ACCOUNT_CHANGE_REPLY_MIN_RUNNER_PROTOCOL = 8;

export const accountChangeRequestIdSchema = z.string().regex(/^[A-Za-z0-9_-]{16,64}$/);

export const RUNNER_ACCOUNT_CHANGE_REFUSALS = ['still-signed-in', 'not-applied'] as const;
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

export const ACCOUNT_CHANGE_ERRORS = {
  runnerOutdated: 'account-change-runner-outdated',
  unconfirmed: 'account-change-unconfirmed',
  stillSignedIn: 'account-change-still-signed-in',
  notApplied: 'account-change-not-applied',
} as const;
