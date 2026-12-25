import { z } from 'zod';
import { modelRefSchema } from './model-source.js';
import { topModelSchema } from './top-models.js';

export const conversationModelBodySchema = z.object({
  model: topModelSchema.nullable(),
});
export type ConversationModelBody = z.infer<typeof conversationModelBodySchema>;

export const conversationModelOutSchema = z.object({
  provider: z.string(),
  modelId: z.string().nullable(),
  wholeProvider: z.boolean(),
  reason: z.enum(['quota', 'rate_limit', 'unavailable']),
  resumesAt: z.number().int().nullable(),
});
export type ConversationModelOut = z.infer<typeof conversationModelOutSchema>;

export const conversationModelAppliedSchema = z.enum(['now', 'next_turn']);
export type ConversationModelApplied = z.infer<typeof conversationModelAppliedSchema>;

export const conversationModelSchema = z.object({
  choice: topModelSchema.nullable(),
  next: modelRefSchema.nullable(),
  projectDefault: modelRefSchema.nullable(),
  fromNextTurn: z.boolean(),
  out: conversationModelOutSchema.nullable(),
  applied: conversationModelAppliedSchema.optional(),
});
export type ConversationModel = z.infer<typeof conversationModelSchema>;
