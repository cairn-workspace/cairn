import { existsSync, readFileSync } from 'node:fs';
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
export const DEFAULT_CODE_EXAM_HISTORY = join(
  canonicalUserHome(),
  '.local/state/cairn/self-use/code-exam-history.json',
);
export const DEFAULT_CODE_EXAM_CASES = join(
  canonicalUserHome(),
  '.local/state/cairn/self-use/cases.json',
);
const TARGET_BAND_MIN = 80;
const TARGET_BAND_MAX = 100;
export const REPO_CODE_EXAM_CASES = resolve(
  dirname(fileURLToPath(import.meta.url)),
  '../../../eval/self-use/cases.json',
);
const REPO_CASES_PATH = REPO_CODE_EXAM_CASES;

export function resolveDefaultCodeExamCasesPath() {
  const envPath = process.env.CAIRN_CODE_EXAM_CASES?.trim();
  if (envPath) return envPath;
  if (existsSync(DEFAULT_CODE_EXAM_CASES)) return DEFAULT_CODE_EXAM_CASES;
  return REPO_CASES_PATH;
}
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

export function readCodeExamHistory(path = DEFAULT_CODE_EXAM_HISTORY) {
  try {
    const parsed = JSON.parse(readFileSync(path, 'utf8'));
    return Array.isArray(parsed.entries) ? parsed.entries : [];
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

function readCodeTaskExamCases(casesPath = resolveDefaultCodeExamCasesPath()) {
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
  const splitById = new Map(examCases.map((c) => [c.id, c.split]));
  const runningByCase = new Map();
  const passRateTrend = [];
  for (const run of runs) {
    for (const scenario of run.scenarios ?? []) {
      if (scenario.scenario !== 'code-task') continue;
      if (typeof scenario.caseId !== 'string' || scenario.caseId.length === 0) continue;
      const verdict = classifyCodeTaskCaseVerdict(scenario);
      if (verdict !== 'pass' && verdict !== 'fail') continue;
      runningByCase.set(scenario.caseId, verdict);
      let cumulativePass = 0;
      let cumulativeFail = 0;
      let devPass = 0;
      let devTested = 0;
      let holdoutPass = 0;
      let holdoutTested = 0;
      for (const [id, v] of runningByCase.entries()) {
        if (v === 'pass') cumulativePass += 1;
        else cumulativeFail += 1;
        const sp = splitById.get(id);
        if (sp === 'dev') {
          devTested += 1;
          if (v === 'pass') devPass += 1;
        } else if (sp === 'holdout') {
          holdoutTested += 1;
          if (v === 'pass') holdoutPass += 1;
        }
      }
      const cumulativeTested = cumulativePass + cumulativeFail;
      passRateTrend.push({
        at: run.startedAt,
        caseId: scenario.caseId,
        verdict,
        cumulativeTested,
        cumulativePass,
        cumulativeFail,
        rollingPassRate: cumulativeTested > 0 ? cumulativePass / cumulativeTested : null,
        devPassRate: devTested > 0 ? devPass / devTested : null,
        holdoutPassRate: holdoutTested > 0 ? holdoutPass / holdoutTested : null,
      });
    }
  }
  const rawHarvestEntries = Array.isArray(options.harvestHistory)
    ? options.harvestHistory
    : readCodeExamHistory(options.harvestHistoryPath ?? DEFAULT_CODE_EXAM_HISTORY);
  const harvestSnapshots = rawHarvestEntries.slice(-8).map((entry) => ({
    at: entry.at ?? null,
    activeCases: typeof entry.activeCases === 'number' ? entry.activeCases : 0,
    devCases: typeof entry.devCases === 'number' ? entry.devCases : 0,
    holdoutCases: typeof entry.holdoutCases === 'number' ? entry.holdoutCases : 0,
    added: Array.isArray(entry.addedIds) ? entry.addedIds.length : (entry.added ?? 0),
    pruned: Array.isArray(entry.prunedIds) ? entry.prunedIds.length : (entry.pruned ?? 0),
  }));
  const devSplit = summarizeSplit('dev');
  const holdoutSplit = summarizeSplit('holdout');
  const totalPass = examCasesWithVerdicts.filter((c) => c.verdict === 'pass').length;
  const totalFail = examCasesWithVerdicts.filter((c) => c.verdict === 'fail').length;
  const totalTested = totalPass + totalFail;
  const rollingHistory = {
    targetBand: { min: TARGET_BAND_MIN, max: TARGET_BAND_MAX },
    inTargetBand: examCases.length >= TARGET_BAND_MIN && examCases.length <= TARGET_BAND_MAX,
    currentPassRate: totalTested > 0 ? totalPass / totalTested : null,
    devPassRate: devSplit.tested > 0 ? devSplit.pass / devSplit.tested : null,
    holdoutPassRate: holdoutSplit.tested > 0 ? holdoutSplit.pass / holdoutSplit.tested : null,
    passRateTrend: passRateTrend.slice(-12),
    harvestSnapshots,
  };
  const codeTaskExam = {
    totalCases: examCases.length,
    infraCount,
    splits: {
      dev: devSplit,
      holdout: holdoutSplit,
    },
    rollingHistory,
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
    const rolling = section.codeTaskExam.rollingHistory;
    if (rolling) {
      const fmtRate = (rate) => (rate === null ? 'n/a' : `${(rate * 100).toFixed(1)}%`);
      const bandStatus = rolling.inTargetBand ? 'in-band' : 'out-of-band';
      const latestHarvest = rolling.harvestSnapshots.at(-1);
      const harvestSummary = latestHarvest
        ? `; harvests ${rolling.harvestSnapshots.length} (latest ${latestHarvest.activeCases} cases, +${latestHarvest.added}/-${latestHarvest.pruned})`
        : '; harvests 0';
      lines.push(
        `   code-task exam rolling: ${section.codeTaskExam.totalCases} active cases (target ${rolling.targetBand.min}-${rolling.targetBand.max}, ${bandStatus}), pass rate ${fmtRate(rolling.currentPassRate)} (dev ${fmtRate(rolling.devPassRate)}, holdout ${fmtRate(rolling.holdoutPassRate)})${harvestSummary}`,
      );
    }
  }
  if (section.canaryOnly.length > 0)
    lines.push(`   runs stopped by the provider canary: ${section.canaryOnly.length}`);
  return lines;
}
