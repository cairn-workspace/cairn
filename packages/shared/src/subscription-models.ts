import { z } from 'zod';
import { accountVendorOfHarnessRuntime, parseAcpWireModel } from './oar-harnesses.js';
import {
  type AccountVendor,
  accountVendorSchema,
  isAccountVendor,
} from './records/runner-accounts.js';

const subscriptionModelIdSchema = z.string().min(1).max(256);

export const subscriptionModelsRecordSchema = z.strictObject({
  vendor: accountVendorSchema,
  models: z.array(z.strictObject({ id: z.string(), name: z.string() })),
  chosen: z.boolean(),
  missing: z.array(z.string()),
  hosts: z.array(z.string()),
  testable: z.boolean(),
  updatedAt: z.number().int().nonnegative(),
});
export type SubscriptionModelsRecord = z.infer<typeof subscriptionModelsRecordSchema>;

export const putSubscriptionModelsBodySchema = z.strictObject({
  models: z
    .array(subscriptionModelIdSchema)
    .max(500)
    .refine((ids) => new Set(ids).size === ids.length, 'duplicate model id'),
});

export const testSubscriptionModelBodySchema = z.strictObject({ model: subscriptionModelIdSchema });

export const storedSubscriptionModelsSchema = z.partialRecord(
  accountVendorSchema,
  z.strictObject({
    models: z.array(subscriptionModelIdSchema),
    updatedAt: z.number().int().nonnegative(),
  }),
);
export type StoredSubscriptionModels = z.infer<typeof storedSubscriptionModelsSchema>;

export function modelSourceVendor(source: {
  readonly runtime: string;
  readonly provider?: string | undefined;
}): AccountVendor | null {
  if (source.runtime === 'pi') return null;
  if (source.runtime === 'acp') {
    const agentId = parseAcpWireModel(source.provider)?.agentId;
    return isAccountVendor(agentId) ? agentId : null;
  }
  return accountVendorOfHarnessRuntime(source.runtime);
}
