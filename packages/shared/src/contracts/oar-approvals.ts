import { z } from 'zod';

export const oarApprovalActionInputSchema = z
  .object({
    command: z.string().optional(),
    path: z.string().optional(),
  })
  .passthrough();
export type OarApprovalActionInput = z.infer<typeof oarApprovalActionInputSchema>;

export const oarApprovalActionSchema = z.object({
  title: z.string(),
  kind: z.string(),
  toolCallId: z.string().optional(),
  toolName: z.string().optional(),
  input: oarApprovalActionInputSchema.optional(),
});
export type OarApprovalAction = z.infer<typeof oarApprovalActionSchema>;

export const oarApprovalOptionSchema = z.object({
  optionId: z.string().min(1),
  label: z.string().min(1),
  kind: z.string().min(1),
});
export type OarApprovalOption = z.infer<typeof oarApprovalOptionSchema>;

export const oarApprovalPayloadSchema = z
  .object({
    requestId: z.string().min(1),
    action: oarApprovalActionSchema,
    options: z.array(oarApprovalOptionSchema).min(1),
  })
  .passthrough();
export type OarApprovalPayload = z.infer<typeof oarApprovalPayloadSchema>;

export const oarApprovalSettledPayloadSchema = z.object({
  stage: z.literal('answered'),
  requestId: z.string().min(1),
  answerLabel: z.string().min(1),
});
export type OarApprovalSettledPayload = z.infer<typeof oarApprovalSettledPayloadSchema>;

export const oarApprovalDecisionSchema = z.discriminatedUnion('kind', [
  z.object({ kind: z.literal('option'), optionId: z.string().min(1) }),
  z.object({ kind: z.literal('allow_once') }),
  z.object({ kind: z.literal('reject'), reason: z.string().optional() }),
  z.object({ kind: z.literal('cancel') }),
]);
export type OarApprovalDecision = z.infer<typeof oarApprovalDecisionSchema>;

export const oarApprovalAnswerResponseSchema = z.object({
  ok: z.literal(true),
  requestId: z.string().min(1),
  answerLabel: z.string().min(1),
});
export type OarApprovalAnswerResponse = z.infer<typeof oarApprovalAnswerResponseSchema>;
