import { readFileSync } from 'node:fs';
import { homedir, userInfo } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

function canonicalUserHome() {
  try {
    const infoHome = userInfo().homedir;
    if (typeof infoHome === 'string' && infoHome.length > 0) return infoHome;
  } catch {}
  return homedir();
}

export const DEFAULT_EVAL_HISTORY = join(
  canonicalUserHome(),
  '.local/state/cairn/self-use/daily.json',
);
const DEFAULT_CASES_PATH = resolve(
  dirname(fileURLToPath(import.meta.url)),
  '../../eval/self-use/cases.json',
);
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
  return (scenario.repetitions ?? [])
    .flatMap((rep) => rep.attempts ?? [])
    .filter((attempt) => attempt.class === 'infra' || attempt.class === 'infra:credentials').length;
}

function classifyCodeTaskCaseVerdict(scenario) {
  if (scenario.verdict === 'pass') return 'pass';
  if (scenario.verdict === 'no-verdict' || scenario.verdict === 'infra:credentials') return 'infra';
  const attempts = (scenario.repetitions ?? []).flatMap((rep) => rep.attempts ?? []);
  const hasInfraAttempt = attempts.some(
    (attempt) =>
      attempt.class === 'infra' ||
      attempt.class === 'infra:credentials' ||
      (typeof attempt.reason === 'string' && /ENOSPC/i.test(attempt.reason)),
  );
  if (hasInfraAttempt) return 'infra';
  const zeroCostNoTask =
    (scenario.costUsd ?? 0) === 0 &&
    attempts.some(
      (attempt) => Array.isArray(attempt.failedChecks) && attempt.failedChecks.includes('no-task'),
    );
  if (zeroCostNoTask) return 'infra';
  return scenario.verdict;
}

function readCodeTaskExamCases(casesPath = DEFAULT_CASES_PATH) {
  try {
    const parsed = JSON.parse(readFileSync(casesPath, 'utf8'));
    if (!Array.isArray(parsed.cases)) return [];
    return parsed.cases
      .filter((c) => typeof c?.id === 'string' && c.id.length > 0)
      .map((c) => ({
        id: c.id,
        split: c.split === 'holdout' ? 'holdout' : c.split === 'dev' ? 'dev' : null,
        productionLines: typeof c.productionLines === 'number' ? c.productionLines : 0,
      }));
  } catch {
    return [];
  }
}

/**
 * The last runs of each scenario, newest last. A provider outage or missing credential is an
 * `infra` mark and never a product failure, so the two stay apart.
 */
export function evalSection(runs, perScenario = PER_SCENARIO, options = {}) {
  const scenarios = EVAL_SCENARIOS.map((name) => {
    const seen = runs.flatMap((run) =>
      run.scenarios
        .filter((scenario) => scenario.scenario === name)
        .map((scenario) => ({
          at: run.startedAt,
          mode: run.mode,
          verdict: scenario.verdict,
          ...(typeof scenario.caseId === 'string' && scenario.caseId.length > 0
            ? { caseId: scenario.caseId }
            : {}),
          infraAttempts: infraAttempts(scenario),
          costUsd: scenario.costUsd ?? 0,
        })),
    );
    return { scenario: name, last: seen.slice(-perScenario) };
  });
  const canaryOnly = runs.filter((run) => run.scenarios.length === 0).slice(-perScenario);
  const examCases = readCodeTaskExamCases(options.casesPath);
  const latestByCase = new Map();
  for (const run of runs) {
    for (const scenario of run.scenarios ?? []) {
      if (scenario.scenario !== 'code-task') continue;
      if (typeof scenario.caseId === 'string' && scenario.caseId.length > 0) {
        latestByCase.set(scenario.caseId, {
          caseId: scenario.caseId,
          verdict: classifyCodeTaskCaseVerdict(scenario),
          at: run.startedAt,
        });
      }
    }
  }
  const examCasesWithVerdicts = examCases.map((c) => {
    const latest = latestByCase.get(c.id);
    return {
      id: c.id,
      split: c.split,
      productionLines: c.productionLines,
      verdict: latest?.verdict ?? null,
      at: latest?.at ?? null,
    };
  });
  const summarizeSplit = (name) => {
    const group = examCasesWithVerdicts.filter((c) => c.split === name);
    const pass = group.filter((c) => c.verdict === 'pass').length;
    const fail = group.filter((c) => c.verdict === 'fail').length;
    const infra = group.filter((c) => c.verdict === 'infra').length;
    return {
      total: group.length,
      tested: pass + fail,
      pass,
      fail,
      infra,
    };
  };
  const infraCount = examCasesWithVerdicts.filter((c) => c.verdict === 'infra').length;
  const codeTaskExam = {
    totalCases: examCases.length,
    infraCount,
    splits: {
      dev: summarizeSplit('dev'),
      holdout: summarizeSplit('holdout'),
    },
    cases: examCasesWithVerdicts,
  };
  return { runsRecorded: runs.length, scenarios, canaryOnly, codeTaskExam };
}

const MARK = {
  pass: 'pass',
  fail: 'FAIL',
  incomplete: 'incomplete',
  infra: 'infra',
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
  if (section.codeTaskExam && section.codeTaskExam.totalCases > 0) {
    const validTested = section.codeTaskExam.cases.filter(
      (c) => c.verdict === 'pass' || c.verdict === 'fail',
    );
    const infraCount = section.codeTaskExam.infraCount ?? 0;
    const recorded = section.codeTaskExam.cases.filter((c) => c.verdict !== null);
    const splits = section.codeTaskExam.splits;
    const fmtSplit = (s) => `${s.pass}/${s.total}${s.infra > 0 ? ` (${s.infra} infra)` : ''}`;
    const splitSummary =
      splits && (splits.dev.total > 0 || splits.holdout.total > 0)
        ? ` [dev ${fmtSplit(splits.dev)}, holdout ${fmtSplit(splits.holdout)}]`
        : '';
    const infraSummary = infraCount > 0 ? `, ${infraCount} infra` : '';
    const perCase =
      recorded.length > 0
        ? ` (${recorded.map((c) => `${c.id}=${MARK[c.verdict] ?? c.verdict}`).join(', ')})`
        : '';
    lines.push(
      `   code-task exam: ${section.codeTaskExam.totalCases} admitted cases, ${validTested.length} with per-case verdict${infraSummary}${splitSummary}${perCase}`,
    );
  }
  if (section.canaryOnly.length > 0)
    lines.push(`   runs stopped by the provider canary: ${section.canaryOnly.length}`);
  return lines;
}
