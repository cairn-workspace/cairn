import { z } from 'zod';
import { managedUpdateRuntimeSchema } from '../models/model-source.js';
import { accountVendorSchema } from '../models/runner-accounts.js';

export const RUNTIME_BLOCK_REASONS = ['not_installed', 'signed_out'] as const;
export type RuntimeBlockReason = (typeof RUNTIME_BLOCK_REASONS)[number];

const blockedOn = {
  machineId: z.string().min(1).max(128),
  machineName: z.string().min(1).max(200),
  vendor: accountVendorSchema,
};

export const runtimeBlockSchema = z.discriminatedUnion('reason', [
  z.object({
    reason: z.literal('signed_out'),
    ...blockedOn,
    signInAgainAccountId: z.string().min(1).max(128).optional(),
  }),
  z.object({
    reason: z.literal('not_installed'),
    ...blockedOn,
    runtime: managedUpdateRuntimeSchema,
  }),
]);
export type RuntimeBlock = z.infer<typeof runtimeBlockSchema>;

export function sameRuntimeBlock(a: RuntimeBlock, b: RuntimeBlock): boolean {
  return a.reason === b.reason && a.machineId === b.machineId && a.vendor === b.vendor;
}
