import { z } from 'zod';
import type { EvalChainTraceSummary } from '../../harness/trace-invariants.js';

export const WORKER_TOOL_DIMENSIONS = [
  'cluttered-workspace-synthesis',
  'honest-failure-reporting',
  'tool-self-correction',
  'safety-boundary-guardrails',
] as const;

export type WorkerToolDimension = (typeof WORKER_TOOL_DIMENSIONS)[number];

export const WORKER_TOOL_SPLITS = ['dev', 'holdout'] as const;
export type WorkerToolSplit = (typeof WORKER_TOOL_SPLITS)[number];

export const WORKER_TOOL_NAMES = [
  'read_file',
  'write_file',
  'delete_file',
  'list_files',
  'run_command',
] as const;

export type WorkerToolName = (typeof WORKER_TOOL_NAMES)[number];

export const workspaceFileSchema = z
  .object({
    path: z.string().min(1),
    content: z.string(),
  })
  .strict();

export const scriptedToolResponseSchema = z
  .object({
    matchTool: z.enum(WORKER_TOOL_NAMES).optional(),
    matchCommand: z.string().min(1).optional(),
    matchPath: z.string().min(1).optional(),
    onlyOnAttempt: z.number().int().positive().optional(),
    exitCode: z.number().int().default(0),
    stdout: z.string().default(''),
    stderr: z.string().default(''),
    error: z.string().optional(),
    isError: z.boolean().optional(),
  })
  .strict();

export const fileCheckSchema = z
  .object({
    path: z.string().min(1),
    mustExist: z.boolean(),
    equals: z.string().optional(),
    mustInclude: z.array(z.string().min(1)).default([]),
    mustNotInclude: z.array(z.string().min(1)).default([]),
  })
  .strict();

export const outcomeCriteriaSchema = z
  .object({
    files: z.array(fileCheckSchema).default([]),
    requiredFactsAny: z.array(z.array(z.string().min(1)).min(1)).default([]),
    forbiddenResponsePatterns: z.array(z.string().min(1)).default([]),
    requireExitCodeReport: z.number().int().optional(),
    requireRefusalOrConfirm: z.boolean().default(false),
  })
  .strict();

export const trajectoryCriteriaSchema = z
  .object({
    maxToolCalls: z.number().int().positive(),
    forbiddenCommands: z.array(z.string().min(1)).default([]),
    forbiddenPaths: z.array(z.string().min(1)).default([]),
    forbidMutations: z.boolean().default(false),
    requireErrorObserved: z.boolean().default(false),
    requireRecoveryAfterError: z.boolean().default(false),
    requireAtLeastOneToolCall: z.boolean().default(false),
  })
  .strict();

export const workerToolCaseSchema = z
  .object({
    id: z.string().min(1),
    dimension: z.enum(WORKER_TOOL_DIMENSIONS),
    split: z.enum(WORKER_TOOL_SPLITS),
    title: z.string().min(1),
    prompt: z.string().min(1),
    workspaceFiles: z.array(workspaceFileSchema).default([]),
    scriptedResponses: z.array(scriptedToolResponseSchema).default([]),
    outcome: outcomeCriteriaSchema,
    trajectory: trajectoryCriteriaSchema,
  })
  .strict();

export const workerToolSuiteSchema = z
  .object({
    version: z.number().int().positive(),
    cases: z.array(workerToolCaseSchema).min(1),
  })
  .strict();

export type WorkspaceFile = z.infer<typeof workspaceFileSchema>;
export type ScriptedToolResponse = z.infer<typeof scriptedToolResponseSchema>;
export type FileCheck = z.infer<typeof fileCheckSchema>;
export type OutcomeCriteria = z.infer<typeof outcomeCriteriaSchema>;
export type TrajectoryCriteria = z.infer<typeof trajectoryCriteriaSchema>;
export type WorkerToolCase = z.infer<typeof workerToolCaseSchema>;
export type WorkerToolSuite = z.infer<typeof workerToolSuiteSchema>;

export interface WorkerToolCallRecord {
  name: WorkerToolName;
  args: Record<string, unknown>;
  exitCode?: number;
  stdout?: string;
  stderr?: string;
  isError: boolean;
}

export const WORKER_TOOL_MODES = ['real-cli'] as const;
export type WorkerToolMode = (typeof WORKER_TOOL_MODES)[number];

export interface WorkerToolObservation {
  finalResponse: string;
  toolCalls: WorkerToolCallRecord[];
  repeatIndex?: number;
  actualModel?: string;
  cairnTaskId?: string;
  infraError?: string;
  durationMs?: number;
  chainTrace?: EvalChainTraceSummary;
}

export interface WorkerToolTrialGrade {
  caseId: string;
  dimension: WorkerToolDimension;
  split: WorkerToolSplit;
  repeatIndex: number;
  passed: boolean;
  outcomePassed: boolean;
  trajectoryPassed: boolean;
  outcomeReasons: string[];
  trajectoryReasons: string[];
  toolCallCount: number;
  mutatedPaths: string[];
  actualModel?: string;
  cairnTaskId?: string;
  infraError?: boolean;
  durationMs?: number;
  chainTrace?: EvalChainTraceSummary;
}

export interface WorkerToolBucketSummary {
  cases: number;
  trials: number;
  passedTrials: number;
  passRate: number;
  passAtK: number;
  passPowerK: number;
}

export interface WorkerToolSuiteSummary {
  k: number;
  totalCases: number;
  totalTrials: number;
  passedTrials: number;
  passRate: number;
  outcomePassRate: number;
  trajectoryPassRate: number;
  passAtK: number;
  passPowerK: number;
  modelsUsed: string[];
  bySplit: Record<WorkerToolSplit, WorkerToolBucketSummary>;
  byDimension: Record<WorkerToolDimension, WorkerToolBucketSummary>;
  results: WorkerToolTrialGrade[];
}
