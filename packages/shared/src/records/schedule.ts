import { z } from 'zod';
import { automationFilterSchema, automationWaitSpecSchema } from '../automations.js';
import {
  EXTERNAL_EVENT_TOPICS,
  eventTriggerFilterRulesSchema,
  eventTriggerSourceSchema,
  prSubscriptionSpecSchema,
} from '../event-triggers.js';
import { dateRangeEpochMs, epochMs, nonBlankText, phaseSchema, recordId } from './common.js';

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
  })
  .refine(
    (spec) =>
      spec.topic !== undefined ||
      spec.source !== undefined ||
      spec.rules !== undefined ||
      spec.filter !== undefined ||
      spec.wait !== undefined ||
      spec.prSubscription !== undefined,
    {
      message: 'triggerSpec requires topic, source, rules, filter, wait or prSubscription',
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

const scheduleInputSchema = z.object({
  todoId: nonBlankText.optional(),
  chiefThreadId: nonBlankText.optional(),
  projectId: nonBlankText.nullable().optional(),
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
