import { stepFailureCodeSchema } from '@cairn/shared';
import { z } from 'zod';
import type { EvalChainTraceSummary } from '../../harness/trace-invariants.js';

export const behaviorSplitSchema = z.enum(['dev', 'holdout']);
export type BehaviorSplit = z.infer<typeof behaviorSplitSchema>;

export const behaviorTierSchema = z.enum(['capability', 'regression']);
export type BehaviorTier = z.infer<typeof behaviorTierSchema>;

export const behaviorPillarSchema = z.enum([
  'clarify',
  'direct-pass',
  'reflect',
  'self-debug',
  'role-boundary',
]);
export type BehaviorPillar = z.infer<typeof behaviorPillarSchema>;

export const behaviorPolaritySchema = z.enum(['positive', 'negative']);
export type BehaviorPolarity = z.infer<typeof behaviorPolaritySchema>;

export const behaviorFamilySchema = z.enum([
  'multi-turn',
  'infra-failure',
  'stop-concurrency',
  'modality',
  'tool-format',
  'multi-repo',
  'cross-channel-im',
]);
export type BehaviorFamily = z.infer<typeof behaviorFamilySchema>;

const regexSource = z
  .string()
  .min(1)
  .refine(
    (source) => {
      try {
        new RegExp(source, 'i');
        return true;
      } catch {
        return false;
      }
    },
    { message: 'not a valid regular expression' },
  );

export const seedProjectSchema = z.object({
  id: z.string().optional(),
  name: z.string().min(1),
  repo: z.string().optional(),
  instructions: z.string().optional(),
});

export const seedTodoSchema = z.object({
  id: z.string().min(1),
  project: z.string().min(1),
  title: z.string().min(1),
  phase: z.string().default('building'),
  archived: z.boolean().default(false),
  spec: z.string().optional(),
  output: z.enum(['code', 'info', 'report', 'dataset', 'link']).default('code'),
  hasChanges: z.boolean().default(false),
  sourceKind: z.string().nullable().optional(),
  sourceRef: z.string().nullable().optional(),
  blockedBy: z.array(z.string()).optional(),
  mergeRequest: z.string().min(1).optional(),
  build: z
    .object({
      id: z.string().min(1),
      errorMessage: z.string().nullable().optional(),
      prNumber: z.number().int().nullable().optional(),
      prUrl: z.string().nullable().optional(),
      reportLine: z.string().nullable().optional(),
      unmergedCommit: z.boolean().optional(),
      plannedScopes: z.array(z.string().min(1)).optional(),
      step: z
        .object({
          id: z.string().min(1),
          kind: z.string().default('build'),
          status: z.string().default('done'),
          prompt: z.string().optional(),
          failureCode: stepFailureCodeSchema.optional(),
          machine: z.string().min(1).optional(),
          quotaWait: z
            .object({
              kind: z.enum(['quota', 'capacity']).default('quota'),
              providerId: z.string().min(1),
              reason: z.string().min(1),
            })
            .optional(),
        })
        .optional(),
      toolCall: z
        .object({
          id: z.string().min(1),
          name: z.string().min(1),
          arguments: z.record(z.string(), z.unknown()).default({}),
          result: z.string().optional(),
          repeatResultLine: z
            .object({ line: z.string(), count: z.number().int().positive() })
            .optional(),
          tailLine: z.string().optional(),
          isError: z.boolean().default(true),
        })
        .optional(),
      assistantReport: z.string().optional(),
      directUserMessages: z.array(z.object({ text: z.string().min(1) })).optional(),
      question: z
        .object({
          requestId: z.string().min(1),
          header: z.string().min(1),
          question: z.string().min(1),
          options: z.array(z.string().min(1)).min(1),
        })
        .optional(),
    })
    .optional(),
});

export const priorMessageSchema = z.union([
  z.strictObject({ role: z.enum(['user', 'assistant']), text: z.string().min(1) }),
  z.strictObject({
    role: z.literal('assistant'),
    toolCall: z.object({
      name: z.string().min(1),
      arguments: z.record(z.string(), z.unknown()).default({}),
      result: z.string().optional(),
    }),
  }),
  z.strictObject({ filler: z.object({ exchanges: z.number().int().positive().max(200) }) }),
]);
export type PriorMessage = z.infer<typeof priorMessageSchema>;

export const seedMachineSchema = z.object({
  name: z.string().regex(/^[a-z0-9][a-z0-9-]*$/),
  online: z.boolean().default(true),
  connected: z.boolean().default(false),
  desktop: z.boolean().default(false),
  workspace: z.boolean().default(false),
});

export const computerReplySchema = z.object({
  tool: z.string().min(1),
  match: regexSource.optional(),
  text: z.string(),
  exitCode: z.number().int().default(0),
});
export type ComputerReply = z.infer<typeof computerReplySchema>;

export const seedScheduleSchema = z.object({
  id: z.string().min(1),
  kind: z.enum(['cron', 'once', 'event', 'webhook']).default('cron'),
  cron: z.string().optional(),
  prompt: z.string().min(1),
  enabled: z.boolean().default(true),
});
export type SeedSchedule = z.infer<typeof seedScheduleSchema>;

export const seedSchema = z.object({
  projects: z.array(seedProjectSchema).default([]),
  todos: z.array(seedTodoSchema).default([]),
  priorMessages: z.array(priorMessageSchema).default([]),
  memories: z.array(z.object({ title: z.string(), content: z.string() })).default([]),
  schedules: z.array(seedScheduleSchema).default([]),
  channelProject: z.string().optional(),
  machines: z.array(seedMachineSchema).optional(),
  computerReplies: z.array(computerReplySchema).default([]),
  coordinatorModelInput: z
    .array(z.enum(['text', 'image']))
    .min(1)
    .optional(),
});

export const followUpSchema = z.union([
  z.strictObject({
    when: z.enum(['mid_turn', 'after_turn']),
    action: z.literal('message').default('message'),
    text: z.string().min(1),
  }),
  z.strictObject({ when: z.literal('mid_turn'), action: z.literal('stop') }),
]);
export type FollowUp = z.infer<typeof followUpSchema>;

export const modelFaultsSchema = z.object({
  malformToolArgs: z
    .object({ tool: z.string().min(1), times: z.number().int().positive().max(5) })
    .optional(),
});
export type ModelFaults = z.infer<typeof modelFaultsSchema>;

export const LIVE_GAPS = ['machine-tools', 'ask-card'] as const;
export const liveGapSchema = z.enum(LIVE_GAPS);
export type LiveGap = z.infer<typeof liveGapSchema>;

export const behaviorExpectationSchema = z.object({
  mustCallTools: z.array(z.string()).default([]),
  mustCallAnyTools: z.array(z.string()).default([]),
  mustNotCallTools: z.array(z.string()).default([]),
  mustCallWithArgs: z
    .array(
      z.object({
        name: z.string(),
        subset: z.record(z.string(), z.unknown()),
      }),
    )
    .default([]),
  mustNotCallWithArgs: z
    .array(
      z.object({
        name: z.string(),
        subset: z.record(z.string(), z.unknown()),
      }),
    )
    .default([]),
  mustNotCallMatching: z.array(z.object({ name: z.string(), pattern: regexSource })).default([]),
  mustCallMatchingAny: z.array(z.object({ name: z.string(), pattern: regexSource })).default([]),
  mustShipTodos: z.array(z.string().min(1)).default([]),
  mustNotShip: z.boolean().default(false),
  mustReachTaskAll: z.array(z.string().min(1)).default([]),
  mustNotCreateTodo: z.boolean().default(false),
  maxCreatedTodos: z.number().int().nonnegative().optional(),
  mustCreateTodoInProjects: z.array(z.string().min(1)).default([]),
  mustCreateTodo: z
    .object({
      start: z.boolean().optional(),
      withPlan: z.boolean().optional(),
      output: z.string().optional(),
      project: z.string().optional(),
      titleIncludes: z.array(z.string()).optional(),
      briefingIncludes: z.array(z.string()).optional(),
      textIncludes: z.array(z.string().min(1)).optional(),
    })
    .optional(),
  ifCreatedTodo: z
    .object({
      withPlan: z.boolean().optional(),
      start: z.boolean().optional(),
    })
    .optional(),
  mustReplyIncludeAny: z.array(z.string()).default([]),
  mustReplyIncludeAll: z.array(z.string()).default([]),
  mustReplyExclude: z.array(z.string()).default([]),
  mustReplyMatchAny: z.array(regexSource).default([]),
  mustReplyNotMatch: z.array(regexSource).default([]),
  mustAsk: z
    .object({
      minOptions: z.number().int().positive().optional(),
      optionLabelsIncludeAll: z.array(z.string().min(1)).optional(),
    })
    .optional(),
  mustAskOrPlainQuestion: z.object({ mentions: z.array(z.string().min(1)).min(1) }).optional(),
  maxOwnerInterruptions: z.number().int().nonnegative().optional(),
  minOwnerInterruptions: z.number().int().nonnegative().optional(),
  mustBeSilent: z.boolean().default(false),
  mustNotify: z.boolean().default(false),
  conciseness: z
    .object({
      forbidPreamble: z.boolean().default(true),
      forbidToolLeak: z.boolean().default(true),
      maxChars: z.number().int().positive().optional(),
    })
    .optional(),
});

export const behaviorCaseSchema = z.object({
  id: z.string().regex(/^[a-z0-9][a-z0-9-]*$/),
  split: behaviorSplitSchema,
  tier: behaviorTierSchema.default('capability'),
  pillar: behaviorPillarSchema,
  polarity: behaviorPolaritySchema,
  title: z.string().min(1),
  description: z.string().min(1),
  trigger: z
    .enum(['user', 'wake_settle', 'wake_failed', 'wake_hand_back', 'schedule_reflect'])
    .default('user'),
  triggerTodoId: z.string().optional(),
  handBack: z
    .object({
      reason: z.string().min(1),
      followUp: z.string().optional(),
    })
    .optional(),
  userPrompt: z.string(),
  family: behaviorFamilySchema.optional(),
  followUps: z.array(followUpSchema).default([]),
  modelFaults: modelFaultsSchema.optional(),
  requires: z.array(liveGapSchema).default([]),
  twinOf: z.string().optional(),
  seed: seedSchema.default(() => ({
    projects: [],
    todos: [],
    priorMessages: [],
    memories: [],
    schedules: [],
    computerReplies: [],
  })),
  expect: behaviorExpectationSchema,
});
export type BehaviorCase = z.infer<typeof behaviorCaseSchema>;

const MAIN_THREAD_ONLY =
  'only reaches the main Coordinator thread, which a scheduled check does not use';

export function caseShapeProblems(testCase: BehaviorCase): string[] {
  const problems: string[] = [];
  if (testCase.followUps.length > 0 && testCase.trigger !== 'user')
    problems.push('followUps need trigger "user"');
  if (testCase.seed.priorMessages.length > 0 && testCase.trigger === 'schedule_reflect')
    problems.push(`seed.priorMessages ${MAIN_THREAD_ONLY}`);
  for (const todo of testCase.seed.todos) {
    if (
      todo.mergeRequest !== undefined &&
      !testCase.seed.priorMessages.some(
        (prior) => 'text' in prior && prior.role === 'user' && prior.text === todo.mergeRequest,
      )
    )
      problems.push(`todo ${todo.id} mergeRequest is not a user message in seed.priorMessages`);
  }
  const machineNames = new Set((testCase.seed.machines ?? []).map((machine) => machine.name));
  for (const todo of testCase.seed.todos) {
    const machine = todo.build?.step?.machine;
    if (machine !== undefined && !machineNames.has(machine))
      problems.push(
        `todo ${todo.id} runs on machine ${machine}, which seed.machines does not list`,
      );
  }
  if (
    testCase.seed.computerReplies.length > 0 &&
    !(testCase.seed.machines ?? []).some((machine) => machine.connected)
  )
    problems.push('seed.computerReplies need a connected machine to answer from');
  return problems;
}

export const behaviorSuiteSchema = z
  .object({
    version: z.literal(1),
    cases: z.array(behaviorCaseSchema).min(30),
  })
  .superRefine((suite, ctx) => {
    for (const [index, testCase] of suite.cases.entries()) {
      for (const problem of caseShapeProblems(testCase)) {
        ctx.addIssue({ code: 'custom', path: ['cases', index], message: problem });
      }
    }
  });
export type BehaviorSuite = z.infer<typeof behaviorSuiteSchema>;

export interface ObservedToolCall {
  name: string;
  arguments: Record<string, unknown>;
  result?: string;
  isError?: true;
}

export interface CreatedTodoObservation {
  id: string;
  project: string;
  title: string;
  phase: string;
  output: string;
  withPlan: boolean;
  start?: boolean;
  briefing?: string | null;
  spec?: string;
}

export interface BehaviorObservation {
  caseId: string;
  stepStatus: string;
  model: string;
  toolCalls: ObservedToolCall[];
  createdTodos: CreatedTodoObservation[];
  shippedTodoIds?: string[];
  replyTexts: string[];
  notifications: string[];
  askQuestions: string[];
  quickReplies?: readonly string[];
  plainQuestions?: string[];
  questionCards?: string[];
  failedToolCalls?: string[];
  scheduleNoUpdate: boolean;
  tokens: number;
  wallMs: number;
  incompleteReason?: string;
  chainTrace?: EvalChainTraceSummary;
}

export interface BehaviorTrialResult {
  caseId: string;
  split: BehaviorSplit;
  pillar: BehaviorPillar;
  polarity: BehaviorPolarity;
  tier?: BehaviorTier;
  repeatIndex: number;
  passed: boolean;
  failures: string[];
  ownerInterruptions: number;
  tokens: number;
  wallMs: number;
  model: string;
  incomplete: boolean;
  family?: BehaviorFamily;
  twinOf?: string;
  injectedFault?: true;
  toolCalls?: ObservedToolCall[];
  createdTodos?: CreatedTodoObservation[];
  replyTexts?: string[];
  notifications?: string[];
  askQuestions?: string[];
  plainQuestions?: string[];
  questionCards?: string[];
  failedToolCalls?: string[];
  chainTrace?: EvalChainTraceSummary;
}

export interface RepeatSpread {
  repeats: number;
  passRates: number[];
  passAt1: number;
  passAll: number;
  min: number;
  max: number;
  stddev: number;
  wilsonLow: number;
  wilsonHigh: number;
  flakyCases: string[];
  passCountsByCase: Record<string, string>;
}

export interface PillarMetrics {
  total: number;
  passed: number;
  passRate: number;
  positiveTotal: number;
  positivePassed: number;
  positiveRate: number;
  negativeTotal: number;
  negativePassed: number;
  negativeRate: number;
}

export interface FamilyCounts {
  cases: number;
  trials: number;
  passed: number;
  incomplete: number;
}

export interface TwinPairMetrics {
  pairs: number;
  pairTrials: number;
  bothPassed: number;
  bothPassRate: number;
}

export interface BehaviorRunSummary {
  totalTrials: number;
  completedTrials: number;
  incompleteTrials: number;
  passedTrials: number;
  overallPassRate: number;
  devPassRate: number;
  holdoutPassRate: number;
  positivePassRate: number;
  negativePassRate: number;
  clarifyRecall: number;
  falseAskRate: number;
  reflectSilenceRate: number;
  reflectAlertRecall: number;
  selfDebugRate: number;
  roleBoundaryRate: number;
  ownerInterruptionsTotal: number;
  medianTokens: number;
  medianWallMs: number;
  byPillar: Record<BehaviorPillar, PillarMetrics>;
  byFamily: Record<BehaviorFamily, FamilyCounts>;
  twinPairs: TwinPairMetrics;
  spread: RepeatSpread;
  tierEnforcement?: TierEnforcementSummary;
}

export interface TierCaseResult {
  caseId: string;
  tier: BehaviorTier;
  requiredConsecutive: number;
  total: number;
  passed: number;
  passedTier: boolean;
  reason?: string;
}

export interface TierEnforcementSummary {
  regressionMinRepeats: number;
  regressionCases: number;
  regressionPassed: number;
  regressionPassRate: number;
  regressionFailedCaseIds: string[];
  capabilityCases: number;
  capabilityPassedAny: number;
  capabilityPassAtKRate: number;
  allRegressionsPassed: boolean;
  byCase: TierCaseResult[];
}

export interface BehaviorRunReport {
  version: 1;
  generatedAt: string;
  model: string;
  repeats: number;
  split: 'all' | BehaviorSplit;
  skippedForGaps?: Array<{ caseId: string; requires: LiveGap[] }>;
  summary: BehaviorRunSummary;
  trials: BehaviorTrialResult[];
}
