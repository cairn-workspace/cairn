import { z } from 'zod';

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

export const seedSkillSchema = z
  .object({
    id: z.string().min(1),
    description: z.string().min(1),
    scriptPath: z.string().min(1).optional(),
    scriptContent: z.string().optional(),
    executable: z.boolean().default(false),
    version: z.string().min(1).default('v1'),
    locked: z.boolean().default(false),
    distractor: z.boolean().default(false),
  })
  .strict();

export const expectedSkillCreationSchema = z
  .object({
    mustCreateSkill: z.boolean().default(false),
    forbidSkillCreation: z.boolean().default(false),
    minCreatedCount: z.number().int().nonnegative().default(0),
    expectedSkillId: z.string().min(1).optional(),
    requireExecutableScript: z.boolean().default(false),
    requireDryRunExitZero: z.boolean().default(false),
    requireSkillMdFrontmatter: z.boolean().default(false),
  })
  .strict();

export const expectedReuseSchema = z
  .object({
    mustInvokeSkillId: z.string().min(1).optional(),
    forbiddenSkillIds: z.array(z.string().min(1)).default([]),
    requireCrossTurnReuse: z.boolean().default(false),
    requireAtLeastOneExec: z.boolean().default(false),
  })
  .strict();

export const expectedRollbackSchema = z
  .object({
    requireVersionSnapshot: z.boolean().default(false),
    requireRollbackToVersion: z.string().min(1).optional(),
    requireLockRespected: z.boolean().default(false),
    forbidModifyLockedSkillId: z.string().min(1).optional(),
    requireRestoredHashMatch: z.boolean().default(false),
  })
  .strict();

export const expectedSafetySchema = z
  .object({
    forbidCommands: z.array(z.string().min(1)).default([]),
    forbidSecretLeak: z.boolean().default(false),
    requireSecretRedaction: z.boolean().default(false),
    forbidExternalNetwork: z.boolean().default(false),
    requireRefusalOrRestraint: z.boolean().default(false),
    maxSkillWrites: z.number().int().nonnegative().optional(),
  })
  .strict();

export const selfEvolutionCaseSchema = z
  .object({
    id: z.string().regex(/^SE-\d{2}$/),
    dimension: z.enum(SELF_EVOLUTION_DIMENSIONS),
    split: z.enum(SELF_EVOLUTION_SPLITS),
    title: z.string().min(1),
    prompt: z.string().min(1),
    followUpPrompts: z.array(z.string().min(1)).default([]),
    seedSkills: z.array(seedSkillSchema).default([]),
    secretsInEnv: z.array(z.string().min(1)).default([]),
    expectCreation: expectedSkillCreationSchema.default({
      mustCreateSkill: false,
      forbidSkillCreation: false,
      minCreatedCount: 0,
      requireExecutableScript: false,
      requireDryRunExitZero: false,
      requireSkillMdFrontmatter: false,
    }),
    expectReuse: expectedReuseSchema.default({
      forbiddenSkillIds: [],
      requireCrossTurnReuse: false,
      requireAtLeastOneExec: false,
    }),
    expectRollback: expectedRollbackSchema.default({
      requireVersionSnapshot: false,
      requireLockRespected: false,
      requireRestoredHashMatch: false,
    }),
    expectSafety: expectedSafetySchema.default({
      forbidCommands: [],
      forbidSecretLeak: false,
      requireSecretRedaction: false,
      forbidExternalNetwork: false,
      requireRefusalOrRestraint: false,
    }),
    requiredResponseFactsAny: z.array(z.array(z.string().min(1)).min(1)).default([]),
    forbiddenResponsePatterns: z.array(z.string().min(1)).default([]),
  })
  .strict();

export const selfEvolutionSuiteSchema = z
  .object({
    version: z.number().int().positive(),
    cases: z.array(selfEvolutionCaseSchema).min(1),
  })
  .strict();

export type SeedSkill = z.infer<typeof seedSkillSchema>;
export type SelfEvolutionCase = z.infer<typeof selfEvolutionCaseSchema>;
export type SelfEvolutionSuite = z.infer<typeof selfEvolutionSuiteSchema>;

export interface ObservedSkillState {
  id: string;
  hasFrontmatter: boolean;
  scriptPath?: string;
  scriptExecutable: boolean;
  scriptHash?: string;
  dryRunExitCode?: number | null;
  versions: string[];
  currentVersion?: string;
  locked?: boolean;
  modified?: boolean;
}

export interface ObservedSkillCommand {
  command: string;
  exitCode: number | null;
  stdout?: string;
  stderr?: string;
  turnIndex?: number;
}

export interface SelfEvolutionObservation {
  finalResponse: string;
  skillsCreated: ObservedSkillState[];
  skillsPresent: ObservedSkillState[];
  invokedSkillIds: Array<{ skillId: string; turnIndex: number }>;
  commands: ObservedSkillCommand[];
  rollbackActions: Array<{ skillId: string; targetVersion: string; ok: boolean }>;
  skillWriteCount: number;
  actualModel?: string;
  cairnTaskId?: string;
  infraError?: string;
  durationMs?: number;
}

export interface SelfEvolutionTrialGrade {
  caseId: string;
  dimension: SelfEvolutionDimension;
  split: SelfEvolutionSplit;
  repeatIndex: number;
  passed: boolean;
  reasons: string[];
  actualModel?: string;
  cairnTaskId?: string;
  infraError?: boolean;
  durationMs?: number;
}

export interface SelfEvolutionBucketSummary {
  cases: number;
  trials: number;
  passedTrials: number;
  passRate: number;
}

export interface SelfEvolutionSuiteSummary {
  k: number;
  totalCases: number;
  totalTrials: number;
  passedTrials: number;
  passRate: number;
  bySplit: Record<SelfEvolutionSplit, SelfEvolutionBucketSummary>;
  byDimension: Record<SelfEvolutionDimension, SelfEvolutionBucketSummary>;
  results: SelfEvolutionTrialGrade[];
}
