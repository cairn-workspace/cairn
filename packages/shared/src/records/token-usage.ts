import { z } from 'zod';
import { recordId } from './common.js';

export const tokenUsageSchema = z.object({
  buildId: recordId,
  model: z.string(),
  input: z.number().int(),
  output: z.number().int(),
  cacheRead: z.number().int(),
  cacheWrite: z.number().int(),
  costInput: z.number().nullable(),
  costOutput: z.number().nullable(),
  costCacheRead: z.number().nullable(),
  costCacheWrite: z.number().nullable(),
  costTotal: z.number().nullable(),
});
export type TokenUsage = z.infer<typeof tokenUsageSchema>;

export const contextCacheSchema = z.object({
  read: z.number().int().nonnegative(),
  write: z.number().int().nonnegative(),
  input: z.number().int().nonnegative(),
});
export type ContextCache = z.infer<typeof contextCacheSchema>;

export const messageTokenUsageSchema = z.object({
  input: z.number().int().nonnegative(),
  output: z.number().int().nonnegative(),
  cacheRead: z.number().int().nonnegative(),
  cacheWrite: z.number().int().nonnegative(),
  total: z.number().int().nonnegative(),
});
export type MessageTokenUsage = z.infer<typeof messageTokenUsageSchema>;
