import { readFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';

export const DEFAULT_EVAL_HISTORY = join(homedir(), '.local/state/cairn/self-use/daily.json');
/** The scenarios `eval/self-use/run.ts` runs; it imports this list, so the two cannot drift. */
export const EVAL_SCENARIOS = Object.freeze([
  'digest',
  'mail',
  'wechat',
  'computer',
  'code-task',
  'coordinator-voice',
  'coordinator-routing',
  'followup-relay',
  'helpers',
]);
const PER_SCENARIO = 7;

/** The acceptance-eval history written by `eval/self-use/run.ts`; a missing file is an empty history. */
export function readEvalHistory(path = DEFAULT_EVAL_HISTORY) {
  try {
    const parsed = JSON.parse(readFileSync(path, 'utf8'));
    return Array.isArray(parsed.runs) ? parsed.runs : [];
  } catch (error) {
    if (error?.code === 'ENOENT') return [];
    throw error;
  }
}

function infraAttempts(scenario) {
  return scenario.repetitions
    .flatMap((rep) => rep.attempts)
    .filter((attempt) => attempt.class === 'infra' || attempt.class === 'infra:credentials').length;
}

/**
 * The last runs of each scenario, newest last. A provider outage or missing credential is an
 * `infra` mark and never a product failure, so the two stay apart.
 */
export function evalSection(runs, perScenario = PER_SCENARIO) {
  const scenarios = EVAL_SCENARIOS.map((name) => {
    const seen = runs.flatMap((run) =>
      run.scenarios
        .filter((scenario) => scenario.scenario === name)
        .map((scenario) => ({
          at: run.startedAt,
          mode: run.mode,
          verdict: scenario.verdict,
          infraAttempts: infraAttempts(scenario),
          costUsd: scenario.costUsd ?? 0,
        })),
    );
    return { scenario: name, last: seen.slice(-perScenario) };
  });
  const canaryOnly = runs.filter((run) => run.scenarios.length === 0).slice(-perScenario);
  return { runsRecorded: runs.length, scenarios, canaryOnly };
}

const MARK = {
  pass: 'pass',
  fail: 'FAIL',
  incomplete: 'incomplete',
  'no-verdict': 'infra',
  'infra:credentials': 'infra',
};

export function formatEvalSection(section) {
  if (section.runsRecorded === 0)
    return ['7 acceptance evals: no run recorded yet (weekly run, or one per change)'];
  const lines = [
    '7 acceptance evals (last 7 runs per scenario, oldest first; infra is not a product failure):',
  ];
  for (const entry of section.scenarios) {
    const marks =
      entry.last.length === 0
        ? 'never run'
        : entry.last
            .map((r) => `${MARK[r.verdict] ?? r.verdict}${r.infraAttempts > 0 ? '+infra' : ''}`)
            .join(' ');
    lines.push(`   ${entry.scenario}: ${marks}`);
  }
  if (section.canaryOnly.length > 0)
    lines.push(`   runs stopped by the provider canary: ${section.canaryOnly.length}`);
  return lines;
}
