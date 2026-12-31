import { z } from 'zod';
import { workPolicyRecordSchema } from '../contracts/work-policy.js';
import { epochMs, nonBlankText, recordId } from '../protocol/common.js';
import { type RunnerOs, requiredCapabilitiesSchema } from '../protocol/machine-capabilities.js';
import type { StepKind } from '../protocol/step.js';
import { helperPolicySchema } from '../protocol/stream.js';
import { serviceTierSchema } from './fast-mode.js';
import { thinkingLevelSchema } from './thinking-levels.js';
import { topModelSchema } from './top-models.js';

export const ROUTE_USES = ['coordinator'] as const;
export type RouteUse = (typeof ROUTE_USES)[number];
export const routeUseSchema = z.enum(ROUTE_USES);

const SESSION_STEP_KINDS: ReadonlySet<StepKind> = new Set(['plan', 'build', 'session', 'verify']);

export const routeOverrideSchema = z.object({
  machineId: recordId.optional(),
  accountId: z.string().min(1).max(128).optional(),
  requiredCapabilities: requiredCapabilitiesSchema.optional(),
  model: topModelSchema.optional(),
  effort: thinkingLevelSchema.optional(),
  harness: nonBlankText.max(100).optional(),
  helperPolicy: helperPolicySchema.optional(),
  profileId: z.string().min(1).max(64).optional(),
  deferredStart: z
    .discriminatedUnion('reason', [
      z.object({
        reason: z.literal('runner_memory_low'),
        message: z.string().min(1).max(500),
        requestedAt: epochMs,
        threadId: z.string().min(1).max(128).optional(),
        accountId: z.string().min(1).max(128).optional(),
      }),
      z.object({
        reason: z.literal('runner_offline'),
        message: z.string().min(1).max(500),
        requestedAt: epochMs,
        threadId: z.string().min(1).max(128).optional(),
        accountId: z.string().min(1).max(128).optional(),
      }),
      z.object({
        reason: z.literal('prerequisite_task'),
        afterTaskId: recordId,
        message: z.string().min(1).max(500),
        requestedAt: epochMs,
        threadId: z.string().min(1).max(128).optional(),
        accountId: z.string().min(1).max(128).optional(),
      }),
    ])
    .optional(),
});
export type RouteOverride = z.infer<typeof routeOverrideSchema>;

export const routeOverrideInputSchema = routeOverrideSchema.omit({
  model: true,
  deferredStart: true,
});

export function withPlatform(
  override: RouteOverride | null | undefined,
  os: RunnerOs | null,
): RouteOverride | null {
  const { requiredCapabilities, ...rest } = override ?? {};
  const { os: _previous, ...needs } = requiredCapabilities ?? {};
  const required = os === null ? needs : { ...needs, os };
  const next =
    Object.keys(required).length > 0 ? { ...rest, requiredCapabilities: required } : rest;
  return Object.keys(next).length > 0 ? next : null;
}

export function isSessionStepKind(kind: StepKind): boolean {
  return SESSION_STEP_KINDS.has(kind);
}

export const routingRuleRecordSchema = z.object({
  id: recordId,
  teamId: recordId,
  use: routeUseSchema,
  provider: z.string(),
  modelId: z.string(),
  thinkingLevel: z.string().nullable(),
  serviceTier: serviceTierSchema.nullable().optional(),
  machineId: recordId.nullable(),
  requiredCapabilities: requiredCapabilitiesSchema.nullable(),
  seededFromAgentId: recordId.nullable(),
  createdAt: epochMs,
  updatedAt: epochMs,
});
export type RoutingRuleRecord = z.infer<typeof routingRuleRecordSchema>;

export const patchRoutingRuleBodySchema = z
  .object({
    provider: nonBlankText.optional(),
    modelId: nonBlankText.optional(),
    thinkingLevel: thinkingLevelSchema.nullable().optional(),
    serviceTier: serviceTierSchema.nullable().optional(),
    machineId: nonBlankText.nullable().optional(),
    requiredCapabilities: requiredCapabilitiesSchema.nullable().optional(),
    expectedUpdatedAt: epochMs.optional(),
  })
  .refine((body) => Object.keys(body).length > 0, { message: 'empty patch' });
export type PatchRoutingRuleBody = z.infer<typeof patchRoutingRuleBodySchema>;

export const COORDINATOR_DEFAULT_REASONS = [
  'anthropic-key',
  'provider',
  'claude-code',
  'antigravity',
  'devin',
  'acp',
  'none',
] as const;

export const coordinatorDefaultSchema = z.object({
  reason: z.enum(COORDINATOR_DEFAULT_REASONS),
  provider: z.string().nullable(),
  modelId: z.string().nullable(),
});
export type CoordinatorDefault = z.infer<typeof coordinatorDefaultSchema>;

export const RULE_ISSUE_REASONS = [
  'machine-unusable',
  'provider-missing',
  'provider-no-key',
] as const;
export type RuleIssueReason = (typeof RULE_ISSUE_REASONS)[number];

export const ruleFixSchema = z.object({
  provider: z.string(),
  modelId: z.string(),
  machineId: z.null().optional(),
  requiredCapabilities: z.null().optional(),
  thinkingLevel: z.null().optional(),
  expectedUpdatedAt: epochMs,
});
export type RuleFix = z.infer<typeof ruleFixSchema>;

export const ruleIssueSchema = z.object({
  use: routeUseSchema,
  reason: z.enum(RULE_ISSUE_REASONS),
  provider: z.string().optional(),
  machineId: recordId.optional(),
  suggested: ruleFixSchema.nullable(),
});
export type RuleIssue = z.infer<typeof ruleIssueSchema>;

export const teamRoutingSettingsSchema = z.object({
  rules: z.array(routingRuleRecordSchema),
  policies: z.array(workPolicyRecordSchema),
  coordinatorDefault: coordinatorDefaultSchema.optional(),
  ruleIssues: z.array(ruleIssueSchema).optional(),
});
export type TeamRoutingSettings = z.infer<typeof teamRoutingSettingsSchema>;
