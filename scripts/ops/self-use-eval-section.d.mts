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
    costUsd?: number;
    repetitions: { attempts: { class: string }[] }[];
  }[];
}

export interface EvalSection {
  runsRecorded: number;
  scenarios: {
    scenario: string;
    last: { at: string; mode?: string; verdict: string; infraAttempts: number; costUsd: number }[];
  }[];
  canaryOnly: EvalRun[];
}

export declare function readEvalHistory(path?: string): EvalRun[];
export declare function evalSection(runs: readonly EvalRun[], perScenario?: number): EvalSection;
export declare function formatEvalSection(section: EvalSection): string[];
