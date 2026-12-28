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
});
export type OutsideUsageRow = z.infer<typeof outsideUsageRowSchema>;

/**
 * The provider that served an outside row. Runners report the real source
 * (`opencode-go` and `opencode` for OpenCode, `claude-code` for Claude Code);
 * rows from runners that predate the field fall back to the tool they came from.
 */
export function outsideUsageProvider(row: Pick<OutsideUsageRow, 'tool' | 'provider'>): string {
  if (row.provider !== undefined && row.provider.trim() !== '') return row.provider.trim();
  if (row.tool === 'claude') return 'claude-code';
  return row.tool;
}

export const machineOutsideUsageBodySchema = z.object({
  rows: z.array(outsideUsageRowSchema).max(50_000),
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
