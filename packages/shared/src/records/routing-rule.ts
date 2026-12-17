import { z } from 'zod';
import { thinkingLevelSchema } from '../thinking-levels.js';
import { epochMs, nonBlankText, recordId } from './common.js';
import { type RunnerOs, requiredCapabilitiesSchema } from './machine-capabilities.js';
import { modelSourceRuntimeSchema } from './model-source.js';
import type { StepKind } from './step.js';
import { topModelSchema } from './top-models.js';
import { workPolicyRecordSchema } from './work-policy.js';

export const ROUTE_USES = ['coordinator', 'session', 'review'] as const;
export type RouteUse = (typeof ROUTE_USES)[number];
export const routeUseSchema = z.enum(ROUTE_USES);

const SESSION_STEP_KINDS: ReadonlySet<StepKind> = new Set(['plan', 'build', 'session', 'verify']);

export const routeOverrideSchema = z.object({
  machineId: recordId.optional(),
  requiredCapabilities: requiredCapabilitiesSchema.optional(),
  model: topModelSchema.optional(),
  profileId: z.string().min(1).max(64).optional(),
});
export type RouteOverride = z.infer<typeof routeOverrideSchema>;

export const routeOverrideInputSchema = routeOverrideSchema.omit({ model: true });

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
    machineId: nonBlankText.nullable().optional(),
    requiredCapabilities: requiredCapabilitiesSchema.nullable().optional(),
    expectedUpdatedAt: epochMs.optional(),
  })
  .refine((body) => Object.keys(body).length > 0, { message: 'empty patch' });
export type PatchRoutingRuleBody = z.infer<typeof patchRoutingRuleBodySchema>;

export const SESSION_DEFAULT_REASONS = [
  'coordinator',
  'claude-code',
  'antigravity',
  'devin',
  'provider',
  'none',
] as const;

export const sessionDefaultSchema = z.object({
  reason: z.enum(SESSION_DEFAULT_REASONS),
  provider: z.string().nullable(),
  modelId: z.string().nullable(),
});
export type SessionDefault = z.infer<typeof sessionDefaultSchema>;

export const COORDINATOR_DEFAULT_REASONS = [
  'anthropic-key',
  'provider',
  'claude-code',
  'antigravity',
  'devin',
  'none',
] as const;

export const coordinatorDefaultSchema = z.object({
  reason: z.enum(COORDINATOR_DEFAULT_REASONS),
  provider: z.string().nullable(),
  modelId: z.string().nullable(),
});
export type CoordinatorDefault = z.infer<typeof coordinatorDefaultSchema>;

export const RULE_ISSUE_REASONS = [
  'runtime-disabled',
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
  runtime: modelSourceRuntimeSchema.optional(),
  provider: z.string().optional(),
  machineId: recordId.optional(),
  suggested: ruleFixSchema.nullable(),
});
export type RuleIssue = z.infer<typeof ruleIssueSchema>;

export const teamRoutingSettingsSchema = z.object({
  rules: z.array(routingRuleRecordSchema),
  policies: z.array(workPolicyRecordSchema),
  sessionDefault: sessionDefaultSchema.optional(),
  coordinatorDefault: coordinatorDefaultSchema.optional(),
  ruleIssues: z.array(ruleIssueSchema).optional(),
});
export type TeamRoutingSettings = z.infer<typeof teamRoutingSettingsSchema>;
