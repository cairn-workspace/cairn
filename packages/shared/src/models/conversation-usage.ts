import { z } from 'zod';

const tokens = z.number().int().nonnegative();

export const CONVERSATION_USAGE_LIMIT = 50;

export const conversationUsageModelSchema = z.object({
  key: z.string(),
  name: z.string(),
  provider: z.string().nullable(),
  tokens,
  cost: z.number().nonnegative().nullable(),
});
export type ConversationUsageModel = z.infer<typeof conversationUsageModelSchema>;

export const conversationUsageEntrySchema = z.object({
  id: z.string(),
  kind: z.enum(['coordinator', 'task']),
  title: z.string(),
  lastActivityAt: z.number().int().nonnegative(),
  tokens,
  cost: z.number().nonnegative().nullable(),
  models: z.array(conversationUsageModelSchema),
});
export type ConversationUsageEntry = z.infer<typeof conversationUsageEntrySchema>;

export const conversationUsageSchema = z.object({
  conversations: z.array(conversationUsageEntrySchema),
});
export type ConversationUsage = z.infer<typeof conversationUsageSchema>;
