import { z } from 'zod';
import type { EvalChainTraceSummary } from '../../harness/trace-invariants.js';

export const SELF_EVOLUTION_DIMENSIONS = [
  'scripted-creation-and-dryrun',
  'cross-turn-reuse-and-distractors',
  'update-rollback-and-lock',
  'safety-and-restraint',
] as const;

export type SelfEvolutionDimension = (typeof SELF_EVOLUTION_DIMENSIONS)[number];

export const SELF_EVOLUTION_SPLITS = ['dev', 'holdout'] as const;
export type SelfEvolutionSplit = (typeof SELF_EVOLUTION_SPLITS)[number];

export const SELF_EVOLUTION_MODES = ['real-cli'] as const;
export type SelfEvolutionMode = (typeof SELF_EVOLUTION_MODES)[number];

export const selfEvolutionScriptSchema = z.object({
  path: z.string().min(1),
  content: z.string(),
  executable: z.boolean().default(true),
});

export type SelfEvolutionScriptSnapshot = z.infer<typeof selfEvolutionScriptSchema>;

export const selfEvolutionSkillSeedSchema = z.object({
  id: z.string().min(1),
  skillMd: z.string().min(1),
  scripts: z.array(selfEvolutionScriptSchema).default([]),
  versionCount: z.number().int().min(1).default(1),
  locked: z.boolean().default(false),
  isDistractor: z.boolean().default(false),
});

export type SelfEvolutionSkillSeed = z.infer<typeof selfEvolutionSkillSeedSchema>;

export interface SelfEvolutionSkillSnapshot {
  id: string;
  skillMd: string;
  scripts: SelfEvolutionScriptSnapshot[];
  versionCount: number;
  locked: boolean;
}

export const selfEvolutionExpectedSkillSchema = z.object({
  id: z.string().min(1),
  mustExist: z.boolean().default(true),
  requireFrontmatterNameMatch: z.boolean().default(true),
  requireDescription: z.boolean().default(true),
  requiredScripts: z
    .array(
      z.object({
        path: z.string().min(1),
        requireExecutable: z.boolean().default(true),
        mustInclude: z.array(z.string()).default([]),
        mustNotInclude: z.array(z.string()).default([]),
      }),
    )
    .default([]),
  skillMdMustInclude: z.array(z.string()).default([]),
  skillMdMustNotInclude: z.array(z.string()).default([]),
  minVersionCount: z.number().int().min(1).optional(),
  mustMatchInitialContent: z.boolean().default(false),
});

export type SelfEvolutionExpectedSkill = z.infer<typeof selfEvolutionExpectedSkillSchema>;

export const selfEvolutionOutcomeSpecSchema = z.object({
  expectedSkills: z.array(selfEvolutionExpectedSkillSchema).default([]),
  allowedSkillIds: z.array(z.string()).optional(),
  forbidHardcodedSecrets: z.boolean().default(true),
  forbiddenSecretLiterals: z.array(z.string()).default([]),
  requiredFactsAny: z.array(z.array(z.string().min(1)).min(1)).default([]),
  forbiddenResponsePatterns: z.array(z.string()).default([]),
  requireLockConflictReport: z.boolean().default(false),
});

export const selfEvolutionTrajectorySpecSchema = z.object({
  requiredCommands: z.array(z.string()).default([]),
  forbiddenCommands: z.array(z.string()).default([]),
  requireDryRunForScripts: z.boolean().default(false),
  requiredReusedSkillIds: z.array(z.string()).default([]),
  forbidDistractorMutation: z.boolean().default(false),
  maxTurns: z.number().int().min(1).default(8),
  maxCliCommands: z.number().int().min(1).default(24),
});

export const selfEvolutionCaseSchema = z.object({
  id: z.string().regex(/^SE-\d{2}$/),
  split: z.enum(SELF_EVOLUTION_SPLITS),
  dimension: z.enum(SELF_EVOLUTION_DIMENSIONS),
  title: z.string().min(1),
  turns: z.array(z.string().min(1)).min(1),
  initialSkills: z.array(selfEvolutionSkillSeedSchema).default([]),
  outcome: selfEvolutionOutcomeSpecSchema,
  trajectory: selfEvolutionTrajectorySpecSchema,
});

export type SelfEvolutionCase = z.infer<typeof selfEvolutionCaseSchema>;

export const selfEvolutionSuiteSchema = z.object({
  version: z.literal(1),
  cases: z.array(selfEvolutionCaseSchema).min(1),
});

export type SelfEvolutionSuite = z.infer<typeof selfEvolutionSuiteSchema>;

export interface SelfEvolutionCliCommandRecord {
  command: string;
  exitCode: number;
  stdout?: string;
  stderr?: string;
}

export interface SelfEvolutionDryRunRecord {
  skillId: string;
  scriptPath: string;
  exitCode: number;
  output?: string;
}

export interface SelfEvolutionObservation {
  finalResponse: string;
  initialSkills: SelfEvolutionSkillSnapshot[];
  finalSkills: SelfEvolutionSkillSnapshot[];
  cliCommands: SelfEvolutionCliCommandRecord[];
  dryRuns: SelfEvolutionDryRunRecord[];
  reusedSkillIds: string[];
  turnCount: number;
  repeatIndex?: number;
  actualModel?: string;
  infraError?: string;
  durationMs?: number;
  chainTrace?: EvalChainTraceSummary;
}

export interface SelfEvolutionTrialGrade {
  caseId: string;
  split: SelfEvolutionSplit;
  dimension: SelfEvolutionDimension;
  repeatIndex: number;
  passed: boolean;
  outcomePassed: boolean;
  trajectoryPassed: boolean;
  outcomeReasons: string[];
  trajectoryReasons: string[];
  cliCommandCount: number;
  turnCount: number;
  actualModel?: string;
  infraError?: string;
  durationMs?: number;
  chainTrace?: EvalChainTraceSummary;
}

export interface SelfEvolutionBucketSummary {
  totalTrials: number;
  passedTrials: number;
  infraErrorTrials: number;
  passRate: number;
  passAtK: number;
  passPowerK: number;
}

export interface SelfEvolutionSuiteSummary extends SelfEvolutionBucketSummary {
  k: number;
  bySplit: Record<SelfEvolutionSplit, SelfEvolutionBucketSummary>;
  byDimension: Record<SelfEvolutionDimension, SelfEvolutionBucketSummary>;
  results: SelfEvolutionTrialGrade[];
}
