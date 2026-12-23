import { z } from 'zod';
import { machineCleanupGroupIdSchema } from '../records/machine-capabilities.js';
import { accountChangeRequestIdSchema } from './account-change-wire.js';

export const machineDiskCleanupRequestBodySchema = z.strictObject({
  groups: z.array(machineCleanupGroupIdSchema).min(1).max(8),
});
export type MachineDiskCleanupRequestBody = z.infer<typeof machineDiskCleanupRequestBodySchema>;

export const machineDiskCleanupResponseSchema = z.strictObject({
  freedMb: z.number().int().nonnegative().max(1_000_000_000),
});
export type MachineDiskCleanupResponse = z.infer<typeof machineDiskCleanupResponseSchema>;

export const machineDiskCleanupEventSchema = z.object({
  type: z.literal('machine.disk.cleanup'),
  requestId: accountChangeRequestIdSchema,
  groups: z.array(machineCleanupGroupIdSchema).min(1).max(8),
});
export type MachineDiskCleanupEvent = z.infer<typeof machineDiskCleanupEventSchema>;

export const machineDiskCleanupResultSchema = z.discriminatedUnion('status', [
  z.strictObject({
    status: z.literal('cleaned'),
    freedMb: z.number().int().nonnegative().max(1_000_000_000),
  }),
  z.strictObject({
    status: z.literal('failed'),
    error: z.string().max(500),
  }),
]);
export type MachineDiskCleanupResult = z.infer<typeof machineDiskCleanupResultSchema>;

export const machineDiskCleanupReplySchema = z.strictObject({
  connectionId: z.string().min(1).max(64),
  result: machineDiskCleanupResultSchema,
});
export type MachineDiskCleanupReply = z.infer<typeof machineDiskCleanupReplySchema>;
