import { z } from 'zod';
import { accountVendorOfHarnessRuntime, parseAcpWireModel } from '../contracts/oar-harnesses.js';
import { type AccountVendor, accountVendorSchema, isAccountVendor } from './runner-accounts.js';

const subscriptionModelIdSchema = z.string().min(1).max(256);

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
