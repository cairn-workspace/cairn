import { z } from 'zod';

export const DAILY_USAGE_MAX_DAYS = 371;

export function localDay(ms: number, tz: string): string {
  return new Intl.DateTimeFormat('en-CA', { timeZone: tz }).format(new Date(ms));
}

export const dailyUsageQuerySchema = z.object({
  days: z.coerce.number().int().min(1).max(DAILY_USAGE_MAX_DAYS).default(14),
  tz: z.string().min(1).default('UTC'),
});

const tokens = z.number().int().nonnegative();

const date = z.string().regex(/^\d{4}-\d{2}-\d{2}$/);

export const outsideUsageHourSchema = z.object({
  input: tokens,
  output: tokens,
  cacheRead: tokens,
  cacheWrite: tokens,
  costUsd: z.number().nonnegative().optional(),
  thinking: tokens.optional(),
  cacheWrite5m: tokens.optional(),
  cacheWrite1h: tokens.optional(),
});
export type OutsideUsageHour = z.infer<typeof outsideUsageHourSchema>;

export const outsideUsageRowSchema = z.object({
  tool: z.string().min(1).max(40),
  provider: z.string().min(1).max(60).optional(),
  date,
  model: z.string().min(1).max(200),
  project: z.string().max(200),
  input: tokens,
  output: tokens,
  cacheRead: tokens,
  cacheWrite: tokens,
  /** Exact reported cost (Claude cost-state); when absent the server estimates from catalog rates. */
  costUsd: z.number().nonnegative().optional(),
  /** Subset of output tokens spent on thinking (never added on top of output). */
  thinking: tokens.optional(),
  cacheWrite5m: tokens.optional(),
  cacheWrite1h: tokens.optional(),
  speed: z.string().max(40).optional(),
  serviceTier: z.string().max(40).optional(),
  /** Privacy-preserving session identity (sha256 of tool:sessionId); deduped across machines. */
  originKey: z.string().min(1).max(80).optional(),
  /** Epoch-ms hour-start buckets keyed by string; let the server fold hours into its own tz day. */
  hours: z.record(z.string(), outsideUsageHourSchema).optional(),
});
export type OutsideUsageRow = z.infer<typeof outsideUsageRowSchema>;

export const machineOutsideUsageBodySchema = z.object({
  rows: z.array(outsideUsageRowSchema).max(50_000),
  /** Epoch ms when the daemon produced the report; newer reports replace stored days. */
  reportedAt: z.number().int().nonnegative().optional(),
});
export type MachineOutsideUsageBody = z.infer<typeof machineOutsideUsageBodySchema>;

export const dailyUsageDaySchema = z.object({
  date,
  coordinator: tokens,
  tasks: tokens,
  outside: tokens,
  input: tokens,
  output: tokens,
  cacheRead: tokens,
  cacheWrite: tokens,
  models: z.record(z.string(), tokens),
  projects: z.record(z.string(), tokens),
  machines: z.record(z.string(), tokens),
  /** Outside-Cairn tokens by tool id (claude, codex, opencode, antigravity, ...). */
  tools: z.record(z.string(), tokens).optional(),
  thinking: tokens.optional(),
  cacheWrite5m: tokens.optional(),
  cacheWrite1h: tokens.optional(),
  todos: z.array(z.string()),
  cost: z.number().nonnegative().nullable(),
});
export type DailyUsageDay = z.infer<typeof dailyUsageDaySchema>;

export function dailyUsageTotal(
  day: Pick<DailyUsageDay, 'coordinator' | 'tasks' | 'outside'>,
): number {
  return day.coordinator + day.tasks + day.outside;
}

export const dailyUsageModelSchema = z.object({
  key: z.string(),
  name: z.string(),
  provider: z.string(),
});
export type DailyUsageModel = z.infer<typeof dailyUsageModelSchema>;

export const dailyUsageSchema = z.object({
  days: z.array(dailyUsageDaySchema),
  models: z.array(dailyUsageModelSchema),
  projects: z.array(z.object({ id: z.string(), name: z.string() })),
  machines: z.array(z.object({ id: z.string(), name: z.string() })),
});
export type DailyUsage = z.infer<typeof dailyUsageSchema>;
