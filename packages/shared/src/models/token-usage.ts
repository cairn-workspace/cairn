import { z } from 'zod';
import { recordId } from '../protocol/common.js';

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

export interface TokenUsageCounts {
  input: number;
  output: number;
  cacheRead: number;
  cacheWrite: number;
}

function firstNonNegSafeInt(
  object: Record<string, unknown>,
  keys: readonly string[],
): number | null {
  for (const key of keys) {
    const value = object[key];
    if (typeof value === 'number' && Number.isFinite(value) && value >= 0) {
      return Math.min(Number.MAX_SAFE_INTEGER, Math.trunc(value));
    }
  }
  return null;
}

export function extractTokenUsageCounts(
  object: Record<string, unknown>,
  readNumber: (
    source: Record<string, unknown>,
    keys: readonly string[],
  ) => number | null = firstNonNegSafeInt,
): TokenUsageCounts | null {
  const input = readNumber(object, [
    'input',
    'inputTokens',
    'input_tokens',
    'promptTokens',
    'prompt_tokens',
  ]);
  const output = readNumber(object, [
    'output',
    'outputTokens',
    'output_tokens',
    'completionTokens',
    'completion_tokens',
  ]);
  const cacheRead = readNumber(object, [
    'cacheRead',
    'cache_read',
    'cacheReadTokens',
    'cache_read_input_tokens',
  ]);
  const cacheWrite = readNumber(object, [
    'cacheWrite',
    'cache_write',
    'cacheWriteTokens',
    'cache_write_input_tokens',
  ]);
  if (input === null && output === null && cacheRead === null && cacheWrite === null) return null;
  return {
    input: input ?? 0,
    output: output ?? 0,
    cacheRead: cacheRead ?? 0,
    cacheWrite: cacheWrite ?? 0,
  };
}
