export declare const DEFAULT_EVAL_HISTORY: string;
export declare const DEFAULT_CODE_EXAM_HISTORY: string;
export declare const DEFAULT_CODE_EXAM_CASES: string;
export declare function resolveDefaultCodeExamCasesPath(): string;
export declare const EVAL_SCENARIOS: readonly [
  'digest',
  'mail',
  'wechat',
  'computer',
  'code-task',
  'coordinator-voice',
  'coordinator-routing',
  'followup-relay',
  'helpers',
];

interface EvalRun {
  startedAt: string;
  mode?: string;
  scenarios: {
    scenario: string;
    verdict: string;
    caseId?: string;
    costUsd?: number;
    repetitions: { attempts: { class: string }[] }[];
  }[];
}

export interface CodeTaskExamCaseStatus {
  id: string;
  productionLines: number;
  verdict: string | null;
  at: string | null;
}

export interface CodeTaskExamHarvestSnapshot {
  at: string | null;
  activeCases: number;
  devCases: number;
  holdoutCases: number;
  added: number;
  pruned: number;
}

export interface CodeTaskExamPassRatePoint {
  at: string;
  caseId: string;
  verdict: string;
  cumulativeTested: number;
  cumulativePass: number;
  cumulativeFail: number;
  rollingPassRate: number | null;
  devPassRate: number | null;
  holdoutPassRate: number | null;
}

export interface CodeTaskExamRollingHistory {
  targetBand: { min: number; max: number };
  inTargetBand: boolean;
  currentPassRate: number | null;
  devPassRate: number | null;
  holdoutPassRate: number | null;
  passRateTrend: CodeTaskExamPassRatePoint[];
  harvestSnapshots: CodeTaskExamHarvestSnapshot[];
}

export interface EvalSection {
  runsRecorded: number;
  scenarios: {
    scenario: string;
    last: {
      at: string;
      mode?: string;
      verdict: string;
      caseId?: string;
      infraAttempts: number;
      costUsd: number;
    }[];
  }[];
  canaryOnly: EvalRun[];
  codeTaskExam?: {
    totalCases: number;
    infraCount?: number;
    rollingHistory?: CodeTaskExamRollingHistory;
    cases: CodeTaskExamCaseStatus[];
  };
}

export declare function readEvalHistory(path?: string): EvalRun[];
export declare function readCodeExamHistory(path?: string): Record<string, unknown>[];
export declare function evalSection(
  runs: readonly EvalRun[],
  perScenario?: number,
  options?: {
    casesPath?: string;
    harvestHistoryPath?: string;
    harvestHistory?: readonly Record<string, unknown>[];
  },
): EvalSection;
export declare function formatEvalSection(section: EvalSection): string[];
