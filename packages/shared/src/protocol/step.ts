import { z } from 'zod';
import { skillFactSchema } from '../contracts/skill-facts.js';
import { skillInjectionSchema } from '../contracts/skill-inject.js';
import { modelSourceRuntimeSchema } from '../models/model-source.js';
import { blockerHandoffSchema } from './blocker-handoff-record.js';
import { epochMs, recordId } from './common.js';
import { stepQueueBlockedSchema } from './machine-capabilities.js';

export const stepKindSchema = z.enum([
  'plan',
  'build',
  'session',
  'merge',
  'chief',
  'review',
  'verify',
]);
export type StepKind = z.infer<typeof stepKindSchema>;

export function isBuildStepKind(kind: StepKind): boolean {
  return kind === 'build' || kind === 'session';
}

export const stepRecordSchema = z.object({
  id: recordId,
  buildId: recordId,
  kind: stepKindSchema,
  machineId: recordId.nullable(),
  createdAt: epochMs,
  generation: epochMs.optional(),
});
export type StepRecord = z.infer<typeof stepRecordSchema>;

export const stepStatusSchema = z.enum([
  'pending',
  'claimed',
  'done',
  'failed',
  'stopped',
  'waiting_quota',
]);
export type StepStatus = z.infer<typeof stepStatusSchema>;

export const ACTIVE_STEP_STATUSES = [
  'pending',
  'claimed',
  'waiting_quota',
] as const satisfies readonly StepStatus[];
export const UNSTARTED_STEP_STATUSES = [
  'pending',
  'waiting_quota',
] as const satisfies readonly StepStatus[];

export function isActiveStepStatus(status: string): boolean {
  return (ACTIVE_STEP_STATUSES as readonly string[]).includes(status);
}

export const quotaWaitSchema = z.object({
  kind: z.enum(['quota', 'capacity']),
  providerId: z.string(),
  label: z.string().nullable(),
  modelId: z.string().nullable().optional(),
  retryAfterMs: z.number().int().nullable(),
  probeAt: z.number().int(),
  userResumeAt: z.number().int().nullable().optional(),
});
export type QuotaWait = z.infer<typeof quotaWaitSchema>;

export const resumedAtBodySchema = z.object({ resume: z.boolean() });
export type ResumedAtBody = z.infer<typeof resumedAtBodySchema>;

const promptRound = z.number().int().min(1);

export const TURN_ORIGINS = ['typed', 'woken'] as const;
export type TurnOrigin = (typeof TURN_ORIGINS)[number];

export const stepPromptOriginSchema = z.discriminatedUnion('kind', [
  z.object({
    kind: z.literal('ci-fix'),
    trigger: z.enum(['ci-checks', 'pre-push']),
    round: promptRound,
    roundsMax: promptRound,
  }),
  z.object({ kind: z.literal('merge-conflict'), round: promptRound, roundsMax: promptRound }),
  z.object({
    kind: z.literal('pr-wake'),
    reasons: z.array(z.enum(['ci', 'conflict', 'review', 'queue'])).min(1),
  }),
  z.object({ kind: z.literal('first-task') }),
  z.object({ kind: z.literal('restart') }),
  z.object({ kind: z.literal('rework') }),
  z.object({ kind: z.literal('replan') }),
  z.object({ kind: z.literal('plan-rewrite') }),
  z.object({ kind: z.literal('continue') }),
]);
export type StepPromptOrigin = z.infer<typeof stepPromptOriginSchema>;

export const stepJournalRowSchema = stepRecordSchema.extend({
  status: stepStatusSchema,
  checkpointCommit: recordId.nullable(),
  queue: z
    .object({
      position: z.number().int().min(1),
      waitingFor: z
        .object({
          machineId: recordId,
          name: z.string(),
        })
        .nullable(),
      hold: z
        .object({
          reason: z.enum(['quota', 'github-lookup']),
          retryAt: epochMs,
        })
        .optional(),
      blocked: stepQueueBlockedSchema.optional(),
      lockReason: z
        .enum(['active-session', 'local-project', 'explicit-pin', 'host-subscription'])
        .optional(),
    })
    .optional(),
  routedFrom: z
    .object({
      machineId: recordId,
      name: z.string(),
      reason: z.enum(['offline', 'busy']),
    })
    .optional(),
  skillInjection: skillInjectionSchema.nullable(),
  blockerHandoff: blockerHandoffSchema.optional(),
  quotaWait: quotaWaitSchema.optional(),
  promptOrigin: stepPromptOriginSchema.optional(),
  startedAt: epochMs.optional(),
  finishedAt: epochMs.optional(),
  route: z
    .object({
      harness: modelSourceRuntimeSchema.nullable(),
      modelId: z.string().nullable(),
    })
    .nullable()
    .optional(),
});
export type StepJournalRow = z.infer<typeof stepJournalRowSchema>;

export type StepQueueInfo = NonNullable<StepJournalRow['queue']>;

export const buildStepActionBodySchema = z.discriminatedUnion('action', [
  z.object({ action: z.literal('confirm') }),
  z.object({
    action: z.literal('restart'),
    feedback: z.string().min(1),
    clientMessageId: z.string(),
  }),
]);
export type BuildStepActionBody = z.infer<typeof buildStepActionBodySchema>;

export const STEP_ACTIVITY_PHASES = [
  'preparing',
  'starting',
  'thinking',
  'responding',
  'tool',
  'retrying',
  'compacting',
  'awaiting_model',
] as const;
export const stepActivityPhaseSchema = z.enum(STEP_ACTIVITY_PHASES);
export type StepActivityPhase = z.infer<typeof stepActivityPhaseSchema>;

export const STALL_AFTER_MS = 15 * 60_000;

export function isStalled(lastProgressAt: number, now: number): boolean {
  return now - lastProgressAt >= STALL_AFTER_MS;
}

export const STEP_STALL_SIGNALS = ['quota', 'capacity', 'missing_tools', 'permission'] as const;
export const stepStallSignalSchema = z.enum(STEP_STALL_SIGNALS);
export type StepStallSignal = z.infer<typeof stepStallSignalSchema>;

export const stepActivityReportSchema = z.object({
  phase: stepActivityPhaseSchema,
  tool: z.string().optional(),
  attempt: z.number().int().optional(),
  resetLive: z.boolean().optional(),
  stallSignal: stepStallSignalSchema.optional(),
  detail: z.string().max(400).optional(),
  skills: z.array(skillFactSchema).optional(),
  tokens: z
    .object({ input: z.number().int().nonnegative(), output: z.number().int().nonnegative() })
    .optional(),
  cacheRead: z.number().int().nonnegative().optional(),
  cacheWrite: z.number().int().nonnegative().optional(),
  contextTokens: z.number().int().nonnegative().optional(),
  contextWindow: z.number().int().positive().optional(),
  compactAt: z.number().int().positive().optional(),
  costTotal: z.number().nonnegative().optional(),
});
export type StepActivityReport = z.infer<typeof stepActivityReportSchema>;

export const stepActivitySchema = stepActivityReportSchema.extend({
  stepId: recordId,
  at: epochMs,
});
export type StepActivity = z.infer<typeof stepActivitySchema>;
