import { z } from 'zod';
import { providerFailureSchema } from '../records/provider.js';
import { accountVendorSchema } from '../records/runner-accounts.js';
import { accountChangeRequestIdSchema } from './account-change-wire.js';

export const MODEL_CHECK_MIN_RUNNER_PROTOCOL = 9;

export const machineModelCheckEventSchema = z.object({
  type: z.literal('machine.model.check'),
  requestId: accountChangeRequestIdSchema,
  vendor: accountVendorSchema,
  model: z.string().min(1).max(256),
  accountId: z.string().min(1).max(64).optional(),
});

export const machineModelCheckResultSchema = z.discriminatedUnion('status', [
  z.strictObject({ status: z.literal('ok'), latencyMs: z.number().int().nonnegative() }),
  z.strictObject({
    status: z.literal('failed'),
    failure: providerFailureSchema,
    detail: z.string().max(500),
    latencyMs: z.number().int().nonnegative().nullable(),
  }),
]);
export type MachineModelCheckResult = z.infer<typeof machineModelCheckResultSchema>;

export const machineModelCheckReplySchema = z.strictObject({
  connectionId: z.string().min(1).max(64),
  result: machineModelCheckResultSchema,
});
export type MachineModelCheckReply = z.infer<typeof machineModelCheckReplySchema>;
