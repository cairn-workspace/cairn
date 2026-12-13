export declare const DEFAULT_EVAL_HISTORY: string;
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
    cases: CodeTaskExamCaseStatus[];
  };
}

export declare function readEvalHistory(path?: string): EvalRun[];
export declare function evalSection(
  runs: readonly EvalRun[],
  perScenario?: number,
  options?: { casesPath?: string },
): EvalSection;
export declare function formatEvalSection(section: EvalSection): string[];
