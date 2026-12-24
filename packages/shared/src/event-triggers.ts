import { parse as parseYaml } from 'yaml';
import { z } from 'zod';
import {
  AUTOMATION_MAX_REGEX_LENGTH,
  automationFilterSchema,
  automationPrecheckSchema,
  isSafeAutomationRegex,
} from './automations.js';
import { epochMs, recordId } from './records/common.js';

export const eventTriggerSourceSchema = z.enum(['github', 'slack', 'wechat', 'linear']);
export type EventTriggerSource = z.infer<typeof eventTriggerSourceSchema>;

export const EXTERNAL_EVENT_TOPICS = [
  'github.issue',
  'github.pull_request',
  'github.check_run',
  'github.workflow_run',
  'slack.mention',
  'wechat.mention',
  'linear.issue',
  'linear.comment',
] as const;

export const externalEventTopicSchema = z.enum(EXTERNAL_EVENT_TOPICS);
export type ExternalEventTopic = z.infer<typeof externalEventTopicSchema>;

export const eventTriggerFilterRulesSchema = z.strictObject({
  label: z.string().trim().min(1).max(200).optional(),
  labels: z.array(z.string().trim().min(1).max(200)).max(50).optional(),
  from_users: z.array(z.string().trim().min(1).max(200)).max(100).optional(),
  pattern: z
    .string()
    .min(1)
    .max(AUTOMATION_MAX_REGEX_LENGTH)
    .refine(isSafeAutomationRegex, { message: 'unsafe or invalid event trigger regex' })
    .optional(),
  exclude_contains: z.array(z.string().min(1).max(200)).max(50).optional(),
});
export type EventTriggerFilterRules = z.infer<typeof eventTriggerFilterRulesSchema>;

export const unroutedDeliveryReasonSchema = z.enum([
  'no_project_route',
  'no_trigger_for_source',
  'trigger_filters_rejected',
  'configuration_unavailable',
]);
export type UnroutedDeliveryReason = z.infer<typeof unroutedDeliveryReasonSchema>;

export const eventDeliveryStatusSchema = z.enum(['routed', 'unrouted', 'duplicate']);
export type EventDeliveryStatus = z.infer<typeof eventDeliveryStatusSchema>;

export const eventDeliveryLogRecordSchema = z.object({
  id: recordId,
  teamId: recordId,
  projectId: recordId.nullable(),
  scheduleId: recordId.nullable(),
  source: eventTriggerSourceSchema,
  topic: z.string().nullable(),
  deliveryId: z.string(),
  status: eventDeliveryStatusSchema,
  reason: unroutedDeliveryReasonSchema.nullable(),
  actor: z.string().nullable(),
  repository: z.string().nullable(),
  summary: z.string().nullable(),
  createdAt: epochMs,
});
export type EventDeliveryLogRecord = z.infer<typeof eventDeliveryLogRecordSchema>;

const triggerCodeFileSchema = z
  .strictObject({
    name: z.string().trim().min(1).max(200).optional(),
    source: eventTriggerSourceSchema,
    topic: externalEventTopicSchema.optional(),
    enabled: z.boolean().default(true),
    prompt: z.string().trim().min(1).max(16_000),
    rules: eventTriggerFilterRulesSchema.optional(),
    filter: automationFilterSchema.optional(),
    precheck: automationPrecheckSchema.optional(),
  })
  .superRefine((val, ctx) => {
    if (val.topic !== undefined && !val.topic.startsWith(`${val.source}.`)) {
      ctx.addIssue({
        code: 'custom',
        message: `topic ${val.topic} does not match source ${val.source}`,
        path: ['topic'],
      });
    }
  });

export type TriggerCodeDefinition = z.infer<typeof triggerCodeFileSchema> & {
  codeKey: string;
};

export type ParseTriggerYamlResult =
  | { ok: true; trigger: TriggerCodeDefinition }
  | { ok: false; error: string };

export function parseTriggerYamlFile(rawYaml: string, fileName: string): ParseTriggerYamlResult {
  const normalizedName = fileName.trim();
  if (normalizedName === '' || normalizedName.includes('/') || normalizedName.includes('\\')) {
    return { ok: false, error: 'invalid trigger file name' };
  }
  let parsed: unknown;
  try {
    parsed = parseYaml(rawYaml);
  } catch (error) {
    return {
      ok: false,
      error: error instanceof Error ? error.message : 'failed to parse trigger YAML',
    };
  }
  const checked = triggerCodeFileSchema.safeParse(parsed);
  if (!checked.success) {
    return {
      ok: false,
      error: checked.error.issues.map((issue) => issue.message).join('; '),
    };
  }
  return {
    ok: true,
    trigger: {
      ...checked.data,
      codeKey: `code:.cairn/triggers/${normalizedName}`,
    },
  };
}
