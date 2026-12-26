import { z } from 'zod';
import { epochMs, recordId } from './common.js';

export const TASK_APP_IDLE_MS = 30 * 60_000;
export const TASK_APP_OUTPUT_LINES = 40;
export const TASK_APP_LINE_MAX = 300;
export const TASK_APP_ICON_MAX = 24_000;
export const TASK_APP_ICON_TYPES = [
  'image/svg+xml',
  'image/png',
  'image/jpeg',
  'image/webp',
] as const;
const COMMAND_MAX = 2000;

export const taskAppIconSchema = z
  .string()
  .max(TASK_APP_ICON_MAX)
  .regex(/^data:image\/(?:svg\+xml|png|jpeg|webp);base64,[A-Za-z0-9+/]+=*$/);

export const taskAppOfferSchema = z.object({
  name: z.string().trim().min(1).max(60),
  command: z.string().trim().min(1).max(COMMAND_MAX),
  setup: z.string().trim().min(1).max(COMMAND_MAX).optional(),
  cwd: z.string().min(1).max(4096),
});
export type TaskAppOffer = z.infer<typeof taskAppOfferSchema>;

export const TASK_APP_STATUSES = [
  'ready',
  'starting',
  'running',
  'stopped',
  'failed',
  'fixing',
  'gone',
] as const;
export const taskAppStatusSchema = z.enum(TASK_APP_STATUSES);
export type TaskAppStatus = z.infer<typeof taskAppStatusSchema>;

export const taskAppStepSchema = z.enum(['setup', 'start', 'open']);
export type TaskAppStep = z.infer<typeof taskAppStepSchema>;

export const taskAppFailureSchema = z.object({
  kind: z.enum(['setup', 'exited', 'timeout', 'crashed']),
  reason: z.string().max(TASK_APP_LINE_MAX).nullable(),
  output: z.array(z.string().max(TASK_APP_LINE_MAX)).max(TASK_APP_OUTPUT_LINES),
});
export type TaskAppFailure = z.infer<typeof taskAppFailureSchema>;

const taskAppStateShape = {
  status: taskAppStatusSchema,
  step: taskAppStepSchema.optional(),
  port: z.number().int().min(1).max(65_535).optional(),
  failure: taskAppFailureSchema.optional(),
  icon: taskAppIconSchema.optional(),
};

export const taskAppSchema = taskAppOfferSchema.extend({
  ...taskAppStateShape,
  machineId: recordId,
  sessionId: recordId,
  offeredAt: epochMs,
  startedAt: epochMs.nullable(),
});
export type TaskApp = z.infer<typeof taskAppSchema>;

export const taskAppReportSchema = z.object({
  todoId: recordId,
  startedAt: epochMs,
  ...taskAppStateShape,
});
export type TaskAppReport = z.infer<typeof taskAppReportSchema>;

export const taskAppsReportBodySchema = z.object({
  apps: z.array(taskAppReportSchema).max(200),
  complete: z.boolean(),
});
export type TaskAppsReportBody = z.infer<typeof taskAppsReportBodySchema>;

export const taskAppActionBodySchema = z.object({
  action: z.enum(['start', 'stop', 'keep', 'fix']),
});
export type TaskAppAction = z.infer<typeof taskAppActionBodySchema>['action'];

export const taskAppOutputSchema = z.object({
  lines: z.array(z.string().max(TASK_APP_LINE_MAX)).max(TASK_APP_OUTPUT_LINES),
});
export type TaskAppOutput = z.infer<typeof taskAppOutputSchema>;

const NOTE_SCOPE = 'app:';

export const taskAppNoteScope = (todoId: string): string => `${NOTE_SCOPE}${todoId}`;

export const todoOfAppNoteScope = (scopeKey: string): string | null =>
  scopeKey.startsWith(NOTE_SCOPE) ? scopeKey.slice(NOTE_SCOPE.length) : null;

export const isTaskAppLive = (status: TaskAppStatus): boolean =>
  status === 'starting' || status === 'running';
