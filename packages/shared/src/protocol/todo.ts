import { z } from 'zod';
import { routeOverrideSchema } from '../models/routing-rule.js';
import { thinkingLevelSchema } from '../models/thinking-levels.js';
import { contextCacheSchema } from '../models/token-usage.js';
import { CHIEF_THREAD_ID_PREFIX } from './chief.js';
import {
  epochMs,
  nonBlankText,
  phaseSchema,
  recordId,
  todoLifecycleSchema,
  todoWaitReasonSchema,
} from './common.js';
import { PR_SUBSCRIPTION_EVENTS, prSubscriptionEventSchema } from './event-triggers.js';
import { stepQueueBlockedSchema } from './machine-capabilities.js';
import { githubIssueSourceRef, parseGithubIssueSourceRef } from './project.js';
import { quotaWaitSchema } from './step.js';
import {
  helperPolicySchema,
  oarPreparingSchema,
  oarStructuredErrorSchema,
  taskMergeConflictSchema,
  taskShipSchema,
} from './stream.js';
import { taskAppSchema } from './task-app.js';
import { RETRY_FAILURE_CLASSES, RETRY_REASON_CODES } from './task-failure.js';
import { type TaskDecision, taskDecisionSchema, taskRequestSchema } from './task-request.js';

export const buildHistoryEntrySchema = z.object({
  buildId: recordId,
  createdAt: epochMs,
});

export const RESEARCH_BEFORE_PLAN_SOURCE_KIND = 'research-before-plan';
export const RESEARCH_STUCK_SOURCE_KIND = 'research-stuck';
export const TASK_SOURCE_KINDS = [
  'github-issue',
  'github-issue-self',
  'orchestration',
  'research-intake',
  'research-citation-check',
  RESEARCH_BEFORE_PLAN_SOURCE_KIND,
  RESEARCH_STUCK_SOURCE_KIND,
] as const;
export const todoSourceKindSchema = z.enum(TASK_SOURCE_KINDS);
export type TodoSourceKind = z.infer<typeof todoSourceKindSchema>;

export { githubIssueSourceRef, parseGithubIssueSourceRef };

export function orchestrationSourceRef(threadId: string): string {
  if (!threadId.startsWith(CHIEF_THREAD_ID_PREFIX)) {
    throw new Error(`orchestrationSourceRef: not a chief thread id: ${threadId}`);
  }
  return `chief:${threadId.slice(CHIEF_THREAD_ID_PREFIX.length)}`;
}

export function parseOrchestrationSourceRef(ref: string): { threadId: string } | null {
  const m = /^chief:(.+)$/.exec(ref);
  if (m === null) return null;
  return { threadId: `${CHIEF_THREAD_ID_PREFIX}${m[1]}` };
}

export const TODO_MODES = ['plan', 'execute', 'lookup'] as const;
export const todoModeSchema = z.enum(TODO_MODES);
export type TodoMode = z.infer<typeof todoModeSchema>;

export const INFO_OUTPUT_KINDS = ['info', 'report', 'dataset', 'link'] as const;
export const DELIVERABLE_OUTPUT_KINDS = ['code', ...INFO_OUTPUT_KINDS] as const;
export const todoOutputSchema = z.enum(DELIVERABLE_OUTPUT_KINDS);
export type TodoOutputKind = z.infer<typeof todoOutputSchema>;
export type InfoOutputKind = Exclude<TodoOutputKind, 'code'>;
export function isInfoOutput(output: string | null | undefined): output is InfoOutputKind {
  return (INFO_OUTPUT_KINDS as readonly string[]).includes(output ?? '');
}

export const usageCostSchema = z.object({
  input: z.number(),
  output: z.number(),
  cacheRead: z.number(),
  cacheWrite: z.number(),
  total: z.number(),
  priced: z.boolean().optional(),
});
export type UsageCost = z.infer<typeof usageCostSchema>;

export { type TaskDecision, taskDecisionSchema };

export const THREAD_OWNERS = ['owner', 'coordinator'] as const;

export const todoSectionSchema = z.enum([
  'needs_input',
  'failed',
  'up_next',
  'working',
  'resolved',
  'stopped',
]);
export type TodoSection = z.infer<typeof todoSectionSchema>;

export const retryFailureClassSchema = z.enum(RETRY_FAILURE_CLASSES);
export const retryReasonCodeSchema = z.enum(RETRY_REASON_CODES);

export const todoRetryStateSchema = z.discriminatedUnion('state', [
  z.object({
    state: z.literal('scheduled'),
    failureClass: z.enum(['transient', 'rate_limit', 'unknown']),
    reasonCode: retryReasonCodeSchema,
    attempt: z.number().int().min(1),
    nextRetryAt: epochMs,
  }),
  z.object({
    state: z.literal('parked'),
    failureClass: retryFailureClassSchema,
    reasonCode: retryReasonCodeSchema,
    attemptsMade: z.number().int().min(0),
    detail: z.string().nullable(),
  }),
]);
export type TodoRetryState = z.infer<typeof todoRetryStateSchema>;

export const todoExecutionSchema = z.object({
  runtime: z.string().min(1).optional(),
  modelId: z.string().min(1).optional(),
  provider: z.string().min(1).optional(),
  machineId: recordId.optional(),
  accountId: z.string().min(1).max(64).optional(),
  accountLabel: z.string().min(1).max(120).optional(),
  accountIdentity: z.string().min(1).max(200).optional(),
  accountPlan: z.string().min(1).max(64).optional(),
  preparing: oarPreparingSchema.optional(),
});
export type TodoExecution = z.infer<typeof todoExecutionSchema>;

export const todoActiveWatchSchema = z.object({
  id: recordId,
  kind: z.enum(['timer', 'pr', 'webhook', 'script', 'recurring']),
  nextRunAt: epochMs.nullable(),
  prNumber: z.number().int().positive().optional(),
  repo: z.string().min(1).max(256).optional(),
  events: z.array(prSubscriptionEventSchema).min(1).max(PR_SUBSCRIPTION_EVENTS.length).optional(),
  cron: z.string().nullable().optional(),
});
export type TodoActiveWatch = z.infer<typeof todoActiveWatchSchema>;

export const todoRecordSchema = z.object({
  id: recordId,
  teamId: recordId,
  projectId: recordId.nullable(),
  title: z.string(),
  spec: z.string(),
  phase: phaseSchema,
  lifecycle: todoLifecycleSchema.optional(),
  waitReason: todoWaitReasonSchema.optional(),
  phaseAt: epochMs,
  archivedAt: epochMs.nullish(),
  seqNum: z.number().int(),
  orderIndex: z.number(),
  githubLabelIds: z.array(recordId).optional(),
  latestBuildId: recordId.nullable(),
  /** Same value as `latestBuildId` when that id is a live OAR worker session. */
  oarSessionId: recordId.nullable().optional(),
  lastRunAt: epochMs.nullable(),
  hasChanges: z.boolean(),
  hasPlan: z.boolean(),
  buildHistory: z.array(buildHistoryEntrySchema),
  sourceTodo: recordId.nullable(),
  v: z.number().int(),
  createdBy: recordId.nullable(),
  ownerId: recordId.nullable(),
  sourceBuildId: z.string().nullable(),
  sourceKind: todoSourceKindSchema.nullable(),
  sourceRef: z.string().nullable(),
  output: todoOutputSchema.default('code'),
  mode: todoModeSchema.default('execute'),
  owner: z.enum(THREAD_OWNERS).nullable().default(null),
  section: todoSectionSchema.nullable().optional(),
  waitingOn: z
    .object({
      on: z.enum(['machine', 'quota', 'github-lookup', 'watch']),
      retryAt: epochMs.nullable(),
      waitingFor: z.object({ machineId: recordId, name: z.string() }).nullable().optional(),
      blocked: stepQueueBlockedSchema.optional(),
      watch: todoActiveWatchSchema.optional(),
    })
    .optional(),
  quotaWait: quotaWaitSchema.nullable().optional(),
  retry: todoRetryStateSchema.nullable().optional(),
  missingCommand: z.string().nullable().optional(),
  failureReason: z.string().nullable().optional(),
  failureCode: retryReasonCodeSchema.nullable().optional(),
  failureError: oarStructuredErrorSchema.nullable().optional(),
  lastProgressAt: epochMs.optional(),
  usageCost: usageCostSchema.optional(),
  context: z
    .object({
      tokens: z.number().int(),
      contextWindow: z.number().int(),
      compactAt: z.number().int().positive().optional(),
      resumeExpiresAt: epochMs.optional(),
      cache: contextCacheSchema.optional(),
    })
    .nullable()
    .optional(),
  verified: z.boolean().optional(),
  decisions: z.array(taskDecisionSchema).optional(),
  routeOverride: routeOverrideSchema.nullable().optional(),
  execution: todoExecutionSchema.optional(),
  ship: taskShipSchema.nullable().optional(),
  mergeConflict: taskMergeConflictSchema.nullable().optional(),
  request: z
    .lazy(() => taskRequestSchema)
    .nullable()
    .optional(),
  app: taskAppSchema.nullable().optional(),
});
export type TodoRecord = z.infer<typeof todoRecordSchema>;
export type TodoOwner = TodoRecord['owner'];
export type TodoWaitingOn = NonNullable<TodoRecord['waitingOn']>;

export const TODO_TITLE_MAX_CHARS = 200;

export const createTodoBodySchema = z
  .object({
    title: z.string().trim().max(TODO_TITLE_MAX_CHARS),
    spec: z.string(),
    output: todoOutputSchema.optional(),
    mode: todoModeSchema.optional(),
    machineId: nonBlankText.optional(),
    model: nonBlankText.max(200).optional(),
    effort: thinkingLevelSchema.optional(),
    harness: nonBlankText.max(100).optional(),
    helperPolicy: helperPolicySchema.optional(),
    start: z.boolean().optional(),
  })
  .refine((body) => body.title.trim() !== '' || body.spec.trim() !== '', {
    message: 'title or spec is required',
    path: ['spec'],
  });
export type CreateTodoBody = z.infer<typeof createTodoBodySchema>;
