import { parse as parseYaml } from 'yaml';
import { z } from 'zod';
import {
  AUTOMATION_MAX_REGEX_LENGTH,
  automationFilterSchema,
  automationPrecheckSchema,
  isSafeAutomationRegex,
} from './automations.js';
import { epochMs, recordId } from './common.js';

export const eventTriggerSourceSchema = z.enum(['github', 'slack', 'wechat', 'linear']);
export type EventTriggerSource = z.infer<typeof eventTriggerSourceSchema>;

export const EXTERNAL_EVENT_TOPICS = [
  'github.issue',
  'github.issue_comment',
  'github.pull_request',
  'github.pull_request_review',
  'github.pull_request_review_comment',
  'github.check_run',
  'github.workflow_run',
  'slack.mention',
  'wechat.mention',
  'linear.issue',
  'linear.comment',
] as const;

export const externalEventTopicSchema = z.enum(EXTERNAL_EVENT_TOPICS);
export type ExternalEventTopic = z.infer<typeof externalEventTopicSchema>;

export const PR_SUBSCRIPTION_EVENTS = [
  'merged',
  'comment',
  'review',
  'check_failed',
  'checks_passed',
] as const;
export const prSubscriptionEventSchema = z.enum(PR_SUBSCRIPTION_EVENTS);
export type PrSubscriptionEvent = z.infer<typeof prSubscriptionEventSchema>;

export const PR_SUBSCRIPTION_DEFAULT_MAX_WAKES = 5;
export const PR_SUBSCRIPTION_MAX_WAKES = 50;
export const PR_SUBSCRIPTION_DEFAULT_DEBOUNCE_MS = 15_000;
export const PR_SUBSCRIPTION_MAX_DEBOUNCE_MS = 300_000;

export const prSubscriptionSpecSchema = z.strictObject({
  prNumber: z.number().int().positive(),
  repo: z.string().trim().min(1).max(256).optional(),
  events: z.array(prSubscriptionEventSchema).min(1).max(PR_SUBSCRIPTION_EVENTS.length),
  headSha: z.string().trim().min(7).max(64).optional(),
  allowedAuthors: z.array(z.string().trim().min(1).max(100)).max(50).optional(),
  selfAuthors: z.array(z.string().trim().min(1).max(100)).max(20).optional(),
  maxWakes: z
    .number()
    .int()
    .min(1)
    .max(PR_SUBSCRIPTION_MAX_WAKES)
    .default(PR_SUBSCRIPTION_DEFAULT_MAX_WAKES),
  wakeCount: z.number().int().min(0).default(0),
  debounceMs: z
    .number()
    .int()
    .min(0)
    .max(PR_SUBSCRIPTION_MAX_DEBOUNCE_MS)
    .default(PR_SUBSCRIPTION_DEFAULT_DEBOUNCE_MS),
});
export type PrSubscriptionSpec = z.infer<typeof prSubscriptionSpecSchema>;

export const SCRIPT_PROBE_MIN_INTERVAL_SECONDS = 5;
export const SCRIPT_PROBE_DEFAULT_INTERVAL_SECONDS = 15;
export const SCRIPT_PROBE_MAX_INTERVAL_SECONDS = 3_600;
export const SCRIPT_PROBE_MIN_PROBE_TIMEOUT_SECONDS = 1;
export const SCRIPT_PROBE_DEFAULT_PROBE_TIMEOUT_SECONDS = 10;
export const SCRIPT_PROBE_MAX_PROBE_TIMEOUT_SECONDS = 60;
export const SCRIPT_PROBE_MIN_TIMEOUT_SECONDS = 10;
export const SCRIPT_PROBE_DEFAULT_TIMEOUT_SECONDS = 1_800;
export const SCRIPT_PROBE_MAX_TIMEOUT_SECONDS = 86_400;
export const SCRIPT_PROBE_DEFAULT_MAX_CONSECUTIVE_ERRORS = 5;
export const SCRIPT_PROBE_MAX_CONSECUTIVE_ERRORS = 20;
export const SCRIPT_PROBE_SUMMARY_MAX_CHARS = 500;
export const SCRIPT_PROBE_MAX_CONCURRENT_PER_MACHINE = 16;

export const scriptProbeSpecSchema = z.strictObject({
  command: z.string().trim().min(1).max(4_000),
  cwd: z.string().trim().min(1).max(4_096).optional(),
  intervalSeconds: z
    .number()
    .int()
    .min(SCRIPT_PROBE_MIN_INTERVAL_SECONDS)
    .max(SCRIPT_PROBE_MAX_INTERVAL_SECONDS)
    .default(SCRIPT_PROBE_DEFAULT_INTERVAL_SECONDS),
  probeTimeoutSeconds: z
    .number()
    .int()
    .min(SCRIPT_PROBE_MIN_PROBE_TIMEOUT_SECONDS)
    .max(SCRIPT_PROBE_MAX_PROBE_TIMEOUT_SECONDS)
    .default(SCRIPT_PROBE_DEFAULT_PROBE_TIMEOUT_SECONDS),
  timeoutSeconds: z
    .number()
    .int()
    .min(SCRIPT_PROBE_MIN_TIMEOUT_SECONDS)
    .max(SCRIPT_PROBE_MAX_TIMEOUT_SECONDS)
    .default(SCRIPT_PROBE_DEFAULT_TIMEOUT_SECONDS),
  expectStdoutRegex: z
    .string()
    .min(1)
    .max(AUTOMATION_MAX_REGEX_LENGTH)
    .refine(isSafeAutomationRegex, { message: 'unsafe or invalid script probe regex' })
    .optional(),
  maxConsecutiveErrors: z
    .number()
    .int()
    .min(1)
    .max(SCRIPT_PROBE_MAX_CONSECUTIVE_ERRORS)
    .default(SCRIPT_PROBE_DEFAULT_MAX_CONSECUTIVE_ERRORS),
});
export type ScriptProbeSpec = z.infer<typeof scriptProbeSpecSchema>;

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
  { ok: true; trigger: TriggerCodeDefinition } | { ok: false; error: string };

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
