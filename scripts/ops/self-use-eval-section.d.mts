export const DEFAULT_EVAL_HISTORY: string;
export const EVAL_SCENARIOS: readonly [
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

export function readEvalHistory(path?: string): EvalRun[];
export function evalSection(runs: readonly EvalRun[], perScenario?: number): EvalSection;
export function formatEvalSection(section: EvalSection): string[];
