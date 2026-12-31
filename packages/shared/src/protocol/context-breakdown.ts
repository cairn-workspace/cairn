import { z } from 'zod';

export const contextCategoryKindSchema = z.enum([
  'used',
  'deferred',
  'reserved',
  'free',
  'unknown',
]);
export type ContextCategoryKind = z.infer<typeof contextCategoryKindSchema>;

export const contextUsageSummarySchema = z.object({
  tokens: z.number().finite().nonnegative(),
  contextWindow: z.number().finite().nonnegative(),
  compactAt: z.number().finite().nonnegative().nullable().optional(),
});
export type ContextUsageSummary = z.infer<typeof contextUsageSummarySchema>;

export const contextBreakdownItemSchema = z.object({
  name: z.string().min(1).max(500),
  tokens: z.number().finite().nonnegative(),
  tag: z.string().min(1).max(120).optional(),
  preview: z.string().max(2000).optional(),
});
export type ContextBreakdownItem = z.infer<typeof contextBreakdownItemSchema>;

export const contextBreakdownCategorySchema = z.object({
  key: z.string().min(1).max(120),
  name: z.string().min(1).max(200),
  tokens: z.number().finite().nonnegative(),
  kind: contextCategoryKindSchema,
  items: z.array(contextBreakdownItemSchema).optional(),
});
export type ContextBreakdownCategory = z.infer<typeof contextBreakdownCategorySchema>;

export const contextTurnInjectionPartSchema = z.object({
  kind: z.string().min(1).max(80),
  label: z.string().min(1).max(120),
  tokens: z.number().finite().nonnegative(),
  chars: z.number().int().nonnegative(),
  preview: z.string().max(2000),
});
export type ContextTurnInjectionPart = z.infer<typeof contextTurnInjectionPartSchema>;

export const contextTurnInjectionSchema = z.object({
  turnIndex: z.number().int().positive(),
  turnId: z.string().min(1).max(200).optional(),
  at: z.number().finite().nonnegative(),
  trigger: z.string().min(1).max(80),
  totalTokens: z.number().finite().nonnegative(),
  injectedTokens: z.number().finite().nonnegative(),
  userTokens: z.number().finite().nonnegative(),
  parts: z.array(contextTurnInjectionPartSchema),
});
export type ContextTurnInjection = z.infer<typeof contextTurnInjectionSchema>;

export const contextBreakdownResponseSchema = z.object({
  source: z.enum(['runtime', 'estimated']),
  runtime: z.string().min(1).max(80).nullable().optional(),
  model: z.string().min(1).max(200).nullable().optional(),
  tokens: z.number().finite().nonnegative(),
  contextWindow: z.number().finite().nonnegative(),
  compactAt: z.number().finite().nonnegative().nullable().optional(),
  deltaTokens: z.number().finite().nonnegative().nullable().optional(),
  categories: z.array(contextBreakdownCategorySchema),
  sessionInjections: z.array(contextBreakdownItemSchema),
  turnInjections: z.array(contextTurnInjectionSchema),
});
export type ContextBreakdownResponse = z.infer<typeof contextBreakdownResponseSchema>;
