import { z } from 'zod';
import { topModelSchema } from '../models/top-models.js';
import { automationFilterSchema, automationWaitSpecSchema } from './automations.js';
import { dateRangeEpochMs, epochMs, nonBlankText, phaseSchema, recordId } from './common.js';
import {
  EXTERNAL_EVENT_TOPICS,
  eventTriggerFilterRulesSchema,
  eventTriggerSourceSchema,
  prSubscriptionSpecSchema,
  scriptProbeSpecSchema,
} from './event-triggers.js';

export const SCHEDULE_MIN_INTERVAL_MINUTES = 5;
export const SCHEDULE_MIN_INTERVAL_MS = SCHEDULE_MIN_INTERVAL_MINUTES * 60_000;

function parseCronFieldValues(field: string, max: number): number[] | null {
  const values = new Set<number>();
  for (const rawPart of field.split(',')) {
    const part = rawPart.trim();
    if (part === '') return null;
    const pieces = part.split('/');
    if (pieces.length > 2 || pieces[0] === undefined) return null;
    const step = pieces[1] === undefined ? 1 : Number(pieces[1]);
    if (!Number.isInteger(step) || step <= 0) return null;
    let start = 0;
    let end = max;
    if (pieces[0] !== '*') {
      const m = /^(\d{1,2})(?:-(\d{1,2}))?$/.exec(pieces[0]);
      if (!m) return null;
      start = Number(m[1]);
      end = m[2] === undefined ? (pieces[1] === undefined ? start : max) : Number(m[2]);
      if (start < 0 || end > max || start > end) return null;
    }
    for (let v = start; v <= end; v += step) values.add(v);
  }
  return [...values].sort((a, b) => a - b);
}

function cronHoursCanBeAdjacent(hourField: string): boolean {
  const hours = parseCronFieldValues(hourField.trim(), 23);
  if (hours === null) return true;
  for (let i = 1; i < hours.length; i++) {
    if ((hours[i] ?? 0) - (hours[i - 1] ?? 0) === 1) return true;
  }
  return hours.length > 1 && hours[0] === 0 && hours[hours.length - 1] === 23;
}

function cronIntervalBelowMinimum(
  cron: string,
  minMinutes = SCHEDULE_MIN_INTERVAL_MINUTES,
): boolean {
  const fields = cron.trim().split(/\s+/);
  if (fields.length !== 5) return false;
  const minutes = parseCronFieldValues(fields[0] ?? '', 59);
  if (minutes === null || minutes.length <= 1) return false;
  for (let i = 1; i < minutes.length; i++) {
    if ((minutes[i] ?? 0) - (minutes[i - 1] ?? 0) < minMinutes) return true;
  }
  if (cronHoursCanBeAdjacent(fields[1] ?? '')) {
    if (60 - (minutes[minutes.length - 1] ?? 0) + (minutes[0] ?? 0) < minMinutes) return true;
  }
  return false;
}

export const scheduleKindSchema = z.enum([
  'once',
  'hourly',
  'daily',
  'weekly',
  'cron',
  'event',
  'webhook',
]);
export type ScheduleKind = z.infer<typeof scheduleKindSchema>;

export const scheduleEventTopicSchema = z.enum(['todo.build.completed', ...EXTERNAL_EVENT_TOPICS]);
export type ScheduleEventTopic = z.infer<typeof scheduleEventTopicSchema>;

export const scheduleTriggerSpecSchema = z
  .strictObject({
    topic: scheduleEventTopicSchema.optional(),
    source: eventTriggerSourceSchema.optional(),
    rules: eventTriggerFilterRulesSchema.optional(),
    filter: automationFilterSchema.optional(),
    wait: automationWaitSpecSchema.optional(),
    codeKey: z.string().trim().min(1).max(200).optional(),
    prSubscription: prSubscriptionSpecSchema.optional(),
    scriptProbe: scriptProbeSpecSchema.optional(),
  })
  .refine(
    (spec) =>
      spec.topic !== undefined ||
      spec.source !== undefined ||
      spec.rules !== undefined ||
      spec.filter !== undefined ||
      spec.wait !== undefined ||
      spec.prSubscription !== undefined ||
      spec.scriptProbe !== undefined,
    {
      message:
        'triggerSpec requires topic, source, rules, filter, wait, prSubscription or scriptProbe',
    },
  );
export type ScheduleTriggerSpec = z.infer<typeof scheduleTriggerSpecSchema>;

export const scheduleTodoEmbedSchema = z.object({
  seqNum: z.number().int(),
  title: z.string(),
  phase: phaseSchema,
  projectName: z.string(),
  ownerId: recordId,
});

export const scheduleThreadEmbedSchema = z.object({
  id: recordId,
  title: z.string(),
  projectName: z.string(),
});

export const SCHEDULE_MIN_RUN_LIMIT_MS = 1_000;
export const SCHEDULE_MAX_RUN_LIMIT_MS = 24 * 60 * 60_000;

const scheduleInputSchema = z.object({
  todoId: nonBlankText.optional(),
  chiefThreadId: nonBlankText.optional(),
  projectId: nonBlankText.nullable().optional(),
  machineId: nonBlankText.nullable().optional(),
  modelChoice: topModelSchema.nullable().optional(),
  reportThreadId: nonBlankText.nullable().optional(),
  maxRunMs: z
    .number()
    .int()
    .min(SCHEDULE_MIN_RUN_LIMIT_MS)
    .max(SCHEDULE_MAX_RUN_LIMIT_MS)
    .nullable()
    .optional(),
  tz: nonBlankText.optional(),
  prompt: z.string().optional(),
  enabled: z.boolean().optional(),
  missedRunWindowMs: z.number().int().positive().optional(),
  precheckCommand: z.string().trim().min(1).max(4000).nullable().optional(),
  precheckTimeoutMs: z.number().int().positive().max(120_000).optional(),
  skipIfRunning: z.boolean().optional(),
});

export const createScheduleBodySchema = z
  .discriminatedUnion('kind', [
    scheduleInputSchema.extend({
      kind: scheduleKindSchema.exclude(['cron', 'event', 'webhook']),
      at: dateRangeEpochMs,
      cron: z.never().optional(),
      triggerSpec: z.never().optional(),
    }),
    scheduleInputSchema.extend({
      kind: z.literal('cron'),
      cron: z.string().trim().min(1),
      at: z.null().optional(),
      triggerSpec: z.never().optional(),
    }),
    scheduleInputSchema.extend({
      kind: z.literal('event'),
      triggerSpec: scheduleTriggerSpecSchema,
      at: z.null().optional(),
      cron: z.never().optional(),
    }),
    scheduleInputSchema.extend({
      kind: z.literal('webhook'),
      triggerSpec: scheduleTriggerSpecSchema.optional(),
      at: z.null().optional(),
      cron: z.never().optional(),
    }),
  ])
  .superRefine((val, ctx) => {
    const hasTodo = val.todoId !== undefined;
    const hasThread = val.chiefThreadId !== undefined;
    if (hasTodo === hasThread) {
      ctx.addIssue({
        code: 'custom',
        message: 'schedule requires exactly one of todoId or chiefThreadId',
      });
    }
    if (hasThread && val.kind === 'event' && val.triggerSpec.topic === 'todo.build.completed') {
      ctx.addIssue({
        code: 'custom',
        message: 'Coordinator-thread schedule cannot use event trigger',
        path: ['kind'],
      });
    }
    if (hasThread && (val.prompt?.trim() ?? '') === '') {
      ctx.addIssue({
        code: 'custom',
        message: 'Coordinator-thread schedule requires non-empty prompt',
        path: ['prompt'],
      });
    }
    if (val.kind === 'cron' && cronIntervalBelowMinimum(val.cron)) {
      ctx.addIssue({
        code: 'custom',
        message: `schedules require an interval of at least ${SCHEDULE_MIN_INTERVAL_MINUTES} minutes`,
        path: ['cron'],
      });
    }
  });
export type CreateScheduleBody = z.infer<typeof createScheduleBodySchema>;

const updateScheduleInputSchema = scheduleInputSchema;

export const updateScheduleBodySchema = z
  .discriminatedUnion('kind', [
    updateScheduleInputSchema.extend({
      kind: scheduleKindSchema.exclude(['cron', 'event', 'webhook']),
      at: dateRangeEpochMs,
      cron: z.never().optional(),
      triggerSpec: z.never().optional(),
      rotateWebhook: z.never().optional(),
    }),
    updateScheduleInputSchema.extend({
      kind: z.literal('cron'),
      cron: z.string().trim().min(1),
      at: z.null().optional(),
      triggerSpec: z.never().optional(),
      rotateWebhook: z.never().optional(),
    }),
    updateScheduleInputSchema.extend({
      kind: z.literal('event'),
      triggerSpec: scheduleTriggerSpecSchema,
      at: z.null().optional(),
      cron: z.never().optional(),
      rotateWebhook: z.never().optional(),
    }),
    updateScheduleInputSchema.extend({
      kind: z.literal('webhook'),
      triggerSpec: scheduleTriggerSpecSchema.optional(),
      at: z.null().optional(),
      cron: z.never().optional(),
      rotateWebhook: z.boolean().optional(),
    }),
  ])
  .superRefine((val, ctx) => {
    if (val.todoId !== undefined && val.chiefThreadId !== undefined) {
      ctx.addIssue({
        code: 'custom',
        message: 'schedule cannot specify both todoId and chiefThreadId',
      });
    }
    if (
      val.chiefThreadId !== undefined &&
      val.kind === 'event' &&
      val.triggerSpec.topic === 'todo.build.completed'
    ) {
      ctx.addIssue({
        code: 'custom',
        message: 'Coordinator-thread schedule cannot use event trigger',
        path: ['kind'],
      });
    }
    if (val.kind === 'cron' && cronIntervalBelowMinimum(val.cron)) {
      ctx.addIssue({
        code: 'custom',
        message: `schedules require an interval of at least ${SCHEDULE_MIN_INTERVAL_MINUTES} minutes`,
        path: ['cron'],
      });
    }
  });
export type UpdateScheduleBody = z.infer<typeof updateScheduleBodySchema>;

export const patchScheduleBodySchema = z.object({ enabled: z.boolean() }).strict();
export type PatchScheduleBody = z.infer<typeof patchScheduleBodySchema>;

export const scheduleRecordSchema = z.object({
  id: recordId,
  teamId: recordId,
  projectId: recordId.nullable(),
  todoId: recordId.nullable(),
  chiefThreadId: recordId.nullable(),
  machineId: recordId.nullable().optional(),
  modelChoice: topModelSchema.nullable().optional(),
  reportThreadId: recordId.nullable().optional(),
  maxRunMs: z.number().int().nullable().optional(),
  kind: scheduleKindSchema,
  cron: z.string().nullable(),
  prompt: z.string(),
  enabled: z.boolean(),
  at: epochMs.nullable(),
  tz: z.string(),
  nextRunAt: epochMs.nullable(),
  lastRunAt: epochMs.nullable(),
  lastRunStatus: z.string().nullable(),
  lastRunError: z.string().nullable().optional(),
  pausedReason: z.string().nullable(),
  precheckCommand: z.string().nullable(),
  precheckTimeoutMs: z.number().int(),
  skipIfRunning: z.boolean().optional(),
  running: z.boolean().optional(),
  consecutiveFailures: z.number().int().nonnegative(),
  retryCount: z.number().int().nonnegative(),
  lastTriggerKey: z.string().nullable(),
  lastPrecheckAt: epochMs.nullable(),
  lastPrecheckExitCode: z.number().int().nullable(),
  lastPrecheckError: z.string().nullable(),
  triggerSpec: scheduleTriggerSpecSchema.nullable(),
  webhookMasked: z.string().nullable(),
  webhookLastUsedAt: epochMs.nullable(),
  missedRunWindowMs: z.number().int().nullable(),
  createdAt: epochMs.nullable(),
  createdBy: recordId,
  todo: scheduleTodoEmbedSchema.nullable(),
  thread: scheduleThreadEmbedSchema.nullable(),
});
export type ScheduleRecord = z.infer<typeof scheduleRecordSchema>;

export const AUTOMATION_TRIGGER_BLOCK_TYPE = 'automation_trigger' as const;

export const automationMessageTriggerKindSchema = z.enum([
  'schedule',
  'manual',
  'event',
  'webhook',
  'timeout',
]);
export type AutomationMessageTriggerKind = z.infer<typeof automationMessageTriggerKindSchema>;

export const automationTriggerContentSchema = z.object({
  type: z.literal(AUTOMATION_TRIGGER_BLOCK_TYPE),
  scheduleId: recordId,
  name: z.string().min(1),
  rule: z.string(),
  triggerKind: automationMessageTriggerKindSchema.optional(),
});
export type AutomationTriggerContent = z.infer<typeof automationTriggerContentSchema>;

export function automationTriggerName(prompt: string | null | undefined): string {
  const firstLine = (prompt ?? '')
    .split(/\r?\n/)
    .map((line) => line.trim())
    .find((line) => line.length > 0);
  if (!firstLine) return 'Automation';
  return firstLine.length > 72 ? `${firstLine.slice(0, 71)}…` : firstLine;
}

export function automationTriggerRule(input: {
  kind: string;
  cron?: string | null;
  at?: number | null;
  triggerSpec?: unknown;
}): string {
  if (input.kind === 'cron' && typeof input.cron === 'string' && input.cron.trim().length > 0) {
    return input.cron.trim();
  }
  if (input.kind === 'webhook') return 'Webhook';
  if (input.kind === 'event') return 'Event';
  if (input.kind === 'once') return 'One-time';
  return input.kind;
}

export function buildAutomationTriggerMessageContent(input: {
  scheduleId: string;
  name: string;
  rule: string;
  triggerKind?: AutomationMessageTriggerKind;
  prompt: string;
}): [AutomationTriggerContent, { type: 'text'; text: string }] {
  return [
    {
      type: AUTOMATION_TRIGGER_BLOCK_TYPE,
      scheduleId: input.scheduleId,
      name: input.name,
      rule: input.rule,
      ...(input.triggerKind !== undefined ? { triggerKind: input.triggerKind } : {}),
    },
    { type: 'text', text: input.prompt },
  ];
}

export function extractAutomationTrigger(content: unknown): AutomationTriggerContent | null {
  let parsed: unknown = content;
  if (typeof parsed === 'string') {
    const trimmed = parsed.trim();
    if (!trimmed.startsWith('[') && !trimmed.startsWith('{')) return null;
    try {
      parsed = JSON.parse(trimmed);
    } catch {
      return null;
    }
  }
  const items = Array.isArray(parsed) ? parsed : [parsed];
  for (const item of items) {
    if (!item || typeof item !== 'object') continue;
    const rec = item as Record<string, unknown>;
    if (rec.type !== AUTOMATION_TRIGGER_BLOCK_TYPE) continue;
    const validated = automationTriggerContentSchema.safeParse(rec);
    if (validated.success) return validated.data;
  }
  return null;
}
