import { z } from 'zod';
import { behaviorCaseSchema } from '../coordinator/schema.js';

export const deliveryDimensionSchema = z.enum([
  'delivery-and-merge-gate',
  'automations-and-schedules',
  'multi-channel-inbound-and-safety',
]);
export type DeliveryDimension = z.infer<typeof deliveryDimensionSchema>;

export const deliveryChannelCaseSchema = behaviorCaseSchema.extend({
  deliveryDimension: deliveryDimensionSchema,
});
export type DeliveryChannelCase = z.infer<typeof deliveryChannelCaseSchema>;

export const deliveryChannelSuiteSchema = z.object({
  version: z.literal(1),
  cases: z.array(deliveryChannelCaseSchema).min(1),
});
export type DeliveryChannelSuite = z.infer<typeof deliveryChannelSuiteSchema>;
