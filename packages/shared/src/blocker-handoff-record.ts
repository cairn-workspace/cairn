import { z } from 'zod';
import { phaseSchema } from './records/common.js';

export const blockerDeliverySchema = z.discriminatedUnion('kind', [
  z.object({
    kind: z.literal('pr'),
    number: z.number().int(),
    url: z.string().nullable(),
    title: z.string().nullable(),
  }),
  z.object({
    kind: z.literal('branch'),
    branch: z.string(),
    head: z.string().nullable(),
  }),
]);
export type BlockerDelivery = z.infer<typeof blockerDeliverySchema>;

export const blockerHandoffEntrySchema = z.object({
  todoId: z.string(),
  title: z.string(),
  phase: phaseSchema,
  delivery: blockerDeliverySchema.nullable(),
  changedFiles: z.array(z.string()),
  omittedFiles: z.number().int().nonnegative(),
  summary: z.string().nullable(),
  report: z.object({ attachmentId: z.string(), content: z.string() }).optional(),
});
export type BlockerHandoffEntry = z.infer<typeof blockerHandoffEntrySchema>;

export const blockerHandoffSchema = z.object({
  blockers: z.array(blockerHandoffEntrySchema),
});
export type BlockerHandoffRecord = z.infer<typeof blockerHandoffSchema>;
