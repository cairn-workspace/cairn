import { execFileSync } from 'node:child_process';
import { mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { dirname } from 'node:path';
import { z } from 'zod';
import {
  DEFAULT_EVAL_HISTORY,
  EVAL_SCENARIOS,
} from '../../scripts/ops/verify/self-use-eval-section.mjs';
import {
  assignedModels,
  COORDINATOR_MODEL_ENV,
  isUnavailableTrial,
  modelChainFrom,
  runScenarioTrials,
  type ScenarioRun,
} from './classify.js';
import {
  assignedModelsCostMoney,
  canaryProbeForRun,
  HarnessInfraError,
  HarnessRefusal,
  isEntryPoint,
  outcomeOfReport,
  progress,
  readCredential,
  redact,
  reportOf,
  runCanary,
  runResultSchema,
  runStatus,
  scenarioResultSchema,
  type TrialReport,
} from './harness.js';
import { assertIsolatedWhenRequired, type IsolationProbes, realProbes } from './isolation.js';

export const SCENARIOS = EVAL_SCENARIOS;
export type ScenarioName = (typeof SCENARIOS)[number];
/** Scenarios run by --weekly and --signoff. */
export const DEFAULT_SCENARIOS: readonly ScenarioName[] = [
  'digest',
  'mail',
  'wechat',
  'computer',
  'code-task',
];

/** Hard cost cap of one repetition; each scenario enforces it itself and ends `incomplete` past it. */
export const CAPS_USD: Record<ScenarioName, number> = {
  digest: 0.3,
  mail: 0.3,
  wechat: 1,
  computer: 2,
  'code-task': 1,
  'coordinator-voice': 1,
  'coordinator-routing': 1,
  'followup-relay': 1,
  helpers: 1,
};

export const DEFAULT_RESULTS_PATH = DEFAULT_EVAL_HISTORY;
export const HISTORY_LIMIT = 200;
export const SIGNOFF_REPETITIONS = 3;

export type RunMode = 'change' | 'weekly' | 'signoff' | 'flake-check';

export interface RunPlan {
  mode: RunMode;
  scenarios: ScenarioName[];
  repetitions: number;
  required: number;
  /** Most a plan can spend if every repetition of every scenario hits its cap. */
  maxCostUsd: number;
  results: string;
}

export class UsageError extends Error {
  override readonly name = 'UsageError';
}

const USAGE = [
  'usage: node --import tsx self-use/run.ts <one of>',
  '  --scenario <name[,name]>     the scenarios a change affects, once each',
  '  --changed <git-ref>          the scenarios the files changed since <ref> affect, once each',
  '  --weekly                     digest, mail, wechat, computer, code-task, 1 repetition',
  '  --signoff                    digest, mail, wechat, computer, code-task, 3 repetitions, all must pass (phase sign-off)',
  '  --flake-check --scenario <n> one scenario, 3 repetitions, all must pass (tells a flake from a failure)',
  '  [--results <file>]           history file (default ~/.local/state/cairn/self-use/daily.json)',
  `scenarios: ${SCENARIOS.join(', ')}`,
  'There is no daily model run: the daily check is scripts/ops/verify/self-use-scorecard.mjs, which costs nothing.',
].join('\n');

/** Which scenario a changed path affects; every path prefix here names files that exist. */
export const AFFECTED: readonly { paths: readonly RegExp[]; scenarios: readonly ScenarioName[] }[] =
  [
    {
      paths: [
        /^apps\/server\/src\/services\/(?:schedules\/|coordinator\/coordinator-steps)/,
        /^eval\/self-use\/(digest|fixtures\/headlines)/,
      ],
      scenarios: ['digest'],
    },
    {
      paths: [
        /^apps\/server\/src\/services\/integrations\/(?:mcp-servers|connector-broker|connector-url-safety)/,
        /^eval\/self-use\/(mail|fixtures\/mail-mcp)/,
      ],
      scenarios: ['mail'],
    },
    {
      paths: [/^apps\/server\/src\/(?:services\/im\/|routes\/im)/, /^eval\/self-use\/wechat/],
      scenarios: ['wechat'],
    },
    {
      paths: [
        /^apps\/daemon\/src\/(browser\/|backend\/agent-browser)/,
        /^apps\/server\/src\/services\/(?:machines\/(?:agent-browser|browser-)|coordinator\/coordinator-browser)/,
        /^eval\/self-use\/(computer|fixtures\/job-board)/,
      ],
      scenarios: ['computer'],
    },
    {
      paths: [
        /^apps\/daemon\/src\/(workspace|machine-oar-runner|runtime\/oar\/)/,
        /^packages\/oar-runtime\//,
        /^apps\/server\/src\/services\/(?:oar\/oar-worker-|tasks\/build-|machines\/(?:machine-routing|machine-workspaces))/,
        /^eval\/self-use\/(code-task|cases)/,
      ],
      scenarios: ['code-task'],
    },
    {
      paths: [
        /^apps\/server\/src\/services\/coordinator\/(?!(?:wakes|steps)\.ts$).+/,
        /^apps\/server\/src\/services\/oar\/(?:oar-pi-agent-dir|oar-stream-store)/,
        /^eval\/self-use\/(harness|classify|isolation|run)/,
      ],
      scenarios: ['digest'],
    },
    {
      paths: [
        /^apps\/server\/src\/lib\/noop\.ts$/,
        /^apps\/server\/src\/services\/schedules\/automation-pipeline\.ts$/,
        /^apps\/server\/src\/services\/coordinator\/(?:index|wakes|steps|oar-coordinator-supervisor)\.ts$/,
        /^eval\/self-use\/coordinator-voice/,
      ],
      scenarios: ['coordinator-voice'],
    },
    {
      paths: [/^eval\/self-use\/coordinator-judgment/, /^eval\/self-use\/feature-map/],
      scenarios: ['coordinator-routing', 'followup-relay', 'helpers'],
    },
  ];

/** The scenarios a change affects; a change never selects every scenario. */
export function scenariosAffectedBy(paths: readonly string[]): ScenarioName[] {
  const hit = new Set<ScenarioName>();
  for (const path of paths)
    for (const rule of AFFECTED)
      if (rule.paths.some((pattern) => pattern.test(path)))
        for (const name of rule.scenarios) hit.add(name);
  return SCENARIOS.filter((name) => hit.has(name));
}

function changedPaths(ref: string, cwd: string): string[] {
  const out = execFileSync('git', ['diff', '--name-only', `${ref}...HEAD`], {
    cwd,
    encoding: 'utf8',
  });
  return out.split('\n').filter((line) => line !== '');
}

function parseScenarioNames(value: string): ScenarioName[] {
  const names = value.split(',').map((name) => name.trim());
  const unknown = names.filter((name) => !(SCENARIOS as readonly string[]).includes(name));
  if (unknown.length > 0) throw new UsageError(`unknown scenario ${unknown.join(', ')}\n${USAGE}`);
  return SCENARIOS.filter((name) => names.includes(name));
}

export function parseArgs(
  argv: readonly string[],
  options: { changedPaths?: (ref: string) => string[]; results?: string } = {},
): RunPlan {
  const flags = new Map<string, string | true>();
  for (let i = 0; i < argv.length; i += 1) {
    const flag = argv[i] as string;
    if (flag === '--') continue;
    if (['--scenario', '--changed', '--results'].includes(flag)) {
      i += 1;
      const value = argv[i];
      if (value === undefined) throw new UsageError(`${flag} needs a value\n${USAGE}`);
      flags.set(flag, value);
    } else if (['--weekly', '--signoff', '--flake-check'].includes(flag)) flags.set(flag, true);
    else if (flag === '--daily' || flag === '--repetitions')
      throw new UsageError(
        `${flag} is not a mode: repetitions are fixed by the mode, and the daily check is the free scorecard\n${USAGE}`,
      );
    else throw new UsageError(`unknown argument ${flag}\n${USAGE}`);
  }
  const scenarioFlag = flags.get('--scenario');
  const changedFlag = flags.get('--changed');
  const weekly = flags.has('--weekly');
  const signoff = flags.has('--signoff');
  const flake = flags.has('--flake-check');
  const modes = [
    weekly,
    signoff,
    flake,
    scenarioFlag !== undefined && !flake && !signoff,
    changedFlag !== undefined,
  ].filter(Boolean).length;
  if (modes !== 1) throw new UsageError(`pick exactly one mode\n${USAGE}`);
  const results =
    (flags.get('--results') as string | undefined) ?? options.results ?? DEFAULT_RESULTS_PATH;
  let mode: RunMode;
  let scenarios: ScenarioName[];
  let repetitions = 1;
  if (weekly) {
    mode = 'weekly';
    scenarios = [...DEFAULT_SCENARIOS];
  } else if (signoff) {
    mode = 'signoff';
    repetitions = SIGNOFF_REPETITIONS;
    scenarios =
      typeof scenarioFlag === 'string' ? parseScenarioNames(scenarioFlag) : [...DEFAULT_SCENARIOS];
  } else if (flake) {
    mode = 'flake-check';
    repetitions = SIGNOFF_REPETITIONS;
    if (typeof scenarioFlag !== 'string')
      throw new UsageError(`--flake-check needs the one scenario that went red\n${USAGE}`);
    scenarios = parseScenarioNames(scenarioFlag);
    if (scenarios.length !== 1)
      throw new UsageError(`--flake-check takes exactly one scenario\n${USAGE}`);
  } else if (typeof changedFlag === 'string') {
    mode = 'change';
    const paths = (options.changedPaths ?? ((ref) => changedPaths(ref, process.cwd())))(
      changedFlag,
    );
    scenarios = scenariosAffectedBy(paths);
  } else {
    mode = 'change';
    scenarios = parseScenarioNames(scenarioFlag as string);
  }
  const maxCostUsd = scenarios.reduce((sum, name) => sum + CAPS_USD[name] * repetitions, 0);
  return { mode, scenarios, repetitions, required: repetitions, maxCostUsd, results };
}

export const modelFallbackSchema = z.object({
  from: z.string(),
  to: z.string(),
  during: z.string(),
  reason: z.string(),
});
export type ModelFallback = z.infer<typeof modelFallbackSchema>;

export const runEntrySchema = runResultSchema.extend({
  mode: z.enum(['change', 'weekly', 'signoff', 'flake-check']),
  commit: z.string().optional(),
  coordinatorModel: z.string().optional(),
  fallbacks: z.array(modelFallbackSchema).default([]),
  scenarios: z.array(scenarioResultSchema.extend({ costUsd: z.number() })),
});
export type RunEntry = z.infer<typeof runEntrySchema>;

const historySchema = z.object({
  schema: z.literal('self-use-daily/1'),
  runs: z.array(runEntrySchema),
});

export function readHistory(path: string): RunEntry[] {
  try {
    return historySchema.parse(JSON.parse(readFileSync(path, 'utf8'))).runs;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return [];
    throw error;
  }
}

/** Adds one run to the history file, newest last, keeping the most recent HISTORY_LIMIT runs. */
export function appendRun(path: string, entry: RunEntry): void {
  const runs = [...readHistory(path), entry].slice(-HISTORY_LIMIT);
  mkdirSync(dirname(path), { recursive: true });
  const temp = `${path}.${process.pid}.tmp`;
  writeFileSync(temp, JSON.stringify({ schema: 'self-use-daily/1', runs }, null, 2));
  renameSync(temp, path);
}

export type ScenarioRunner = (apiKey: string) => Promise<TrialReport>;

export const RUNNERS: Record<ScenarioName, () => Promise<ScenarioRunner>> = {
  digest: async () => {
    const { runDigestTrial } = await import('./digest.js');
    return async (key) => reportOf(await runDigestTrial(key));
  },
  mail: async () => {
    const { runMailTrial } = await import('./mail.js');
    return async (key) => reportOf(await runMailTrial(key));
  },
  wechat: async () => {
    const { runWechatTrial } = await import('./wechat.js');
    return async (key) => reportOf(await runWechatTrial(key));
  },
  computer: async () => {
    const { runComputerTrial } = await import('./computer.js');
    return async (key) => reportOf(await runComputerTrial(key));
  },
  'code-task': async () => {
    const { caseOfDay, loadCases, runCodeTaskTrial } = await import('./code-task.js');
    return async (key) => {
      const cases = loadCases();
      const wanted = process.env.SELF_USE_CODE_CASE;
      const c = cases.find((x) => x.id === wanted) ?? caseOfDay(cases, Date.now());
      return reportOf(await runCodeTaskTrial(key, c));
    };
  },
  'coordinator-voice': async () => {
    const { runVoiceTrial } = await import('./coordinator-voice.js');
    return async (key) => reportOf(await runVoiceTrial(key));
  },
  'coordinator-routing': async () => {
    const { runCoordinatorRoutingTrial } = await import('./coordinator-judgment.js');
    return async (key) => reportOf(await runCoordinatorRoutingTrial(key));
  },
  'followup-relay': async () => {
    const { runFollowupRelayTrial } = await import('./coordinator-judgment.js');
    return async (key) => reportOf(await runFollowupRelayTrial(key));
  },
  helpers: async () => {
    const { runHelpersTrial } = await import('./coordinator-judgment.js');
    return async (key) => reportOf(await runHelpersTrial(key));
  },
};

export const WEEKLY_BUDGET_ENV = 'SELF_USE_WEEKLY_BUDGET_USD';
export const DEFAULT_WEEKLY_BUDGET_USD = 6;
const WEEK_MS = 7 * 86_400_000;

export interface Budget {
  limitUsd: number;
  /** What the history already holds for the trailing seven days. */
  spentBeforeUsd: number;
}

export function budgetFrom(
  env: NodeJS.ProcessEnv,
  history: readonly RunEntry[],
  now = Date.now(),
): Budget {
  const raw = env[WEEKLY_BUDGET_ENV]?.trim() ?? '';
  const limitUsd = raw === '' ? DEFAULT_WEEKLY_BUDGET_USD : Number(raw);
  if (!Number.isFinite(limitUsd) || limitUsd <= 0)
    throw new UsageError(`${WEEKLY_BUDGET_ENV} must be a positive number of USD, got ${raw}`);
  const spentBeforeUsd = history
    .filter((run) => now - Date.parse(run.startedAt) < WEEK_MS)
    .reduce((sum, run) => sum + run.scenarios.reduce((inner, s) => inner + s.costUsd, 0), 0);
  return { limitUsd, spentBeforeUsd };
}

export function assertWeeklyBudgetOpen(
  env: NodeJS.ProcessEnv = process.env,
  resultsPath = DEFAULT_RESULTS_PATH,
): void {
  if (!assignedModelsCostMoney(env)) return;
  const { limitUsd, spentBeforeUsd } = budgetFrom(env, readHistory(resultsPath));
  if (spentBeforeUsd >= limitUsd)
    throw new HarnessRefusal(
      `weekly paid-model budget used: ${spentBeforeUsd.toFixed(2)} of ${limitUsd} USD in the trailing seven days`,
    );
}

export interface RunDeps {
  apiKey: string;
  budget?: Budget | null;
  env?: NodeJS.ProcessEnv;
  runner: (scenario: ScenarioName) => Promise<ScenarioRunner>;
  canary?: () => Promise<
    (ReturnType<typeof runResultSchema.parse> & { unavailable?: boolean }) | null
  >;
  startedAt?: string;
  commit?: string;
}

function currentRepoCommit(cwd = process.cwd()): string | undefined {
  try {
    const sha = execFileSync('git', ['rev-parse', 'HEAD'], { cwd, encoding: 'utf8' }).trim();
    return sha.length > 0 ? sha : undefined;
  } catch {
    return undefined;
  }
}

/** Runs the plan: prepares runners first so refusals happen before spend, then canary and each scenario. */
export async function executeRun(
  plan: RunPlan,
  deps: RunDeps,
): Promise<{
  entry: RunEntry;
  evidence: Record<string, unknown>[];
  canaryFailed: boolean;
  budgetStop: { scenario: ScenarioName; wouldSpendUsd: number; limitUsd: number } | null;
}> {
  const startedAt = deps.startedAt ?? new Date().toISOString();
  const commit = deps.commit ?? currentRepoCommit();
  const runners = new Map<ScenarioName, ScenarioRunner>();
  for (const name of plan.scenarios) runners.set(name, await deps.runner(name));
  const env = deps.env ?? process.env;
  const modelAtStart = assignedModels(env).coordinator;
  const chain = modelChainFrom(modelAtStart);
  const fallbacks: ModelFallback[] = [];
  const restoreModel = useCoordinatorModel(env, modelAtStart);
  try {
    let at = 0;
    const advance = (during: string, reason: string): boolean => {
      const next = chain[at + 1];
      if (next === undefined) return false;
      fallbacks.push({ from: chain[at] as string, to: next, during, reason });
      progress('run', `model ${chain[at]} unavailable (${reason}): falling back to ${next}`);
      at += 1;
      useCoordinatorModel(env, next);
      return true;
    };
    for (;;) {
      progress('run', `canary: one-token call to each assigned model (${chain[at]})`);
      const canary =
        deps.canary === undefined
          ? await runCanary({ probe: canaryProbeForRun(deps.apiKey, env) }, startedAt)
          : await deps.canary();
      if (canary === null) break;
      if (canary.unavailable === true && advance('canary', `canary ${canary.status}`)) continue;
      const { unavailable: _unavailable, ...result } = canary;
      return {
        entry: runEntrySchema.parse({
          ...result,
          mode: plan.mode,
          ...(commit !== undefined ? { commit } : {}),
          coordinatorModel: chain[at],
          fallbacks,
          scenarios: [],
        }),
        evidence: [],
        canaryFailed: true,
        budgetStop: null,
      };
    }
    return await runScenarios(plan, deps, {
      runners,
      startedAt,
      commit,
      env,
      fallbacks,
      currentModel: () => chain[at] as string,
      advance,
    });
  } finally {
    restoreModel();
  }
}

interface ScenarioLoop {
  runners: Map<ScenarioName, ScenarioRunner>;
  startedAt: string;
  commit: string | undefined;
  env: NodeJS.ProcessEnv;
  fallbacks: ModelFallback[];
  currentModel: () => string;
  advance: (during: string, reason: string) => boolean;
}

function useCoordinatorModel(env: NodeJS.ProcessEnv, model: string): () => void {
  const targets = env === process.env ? [env] : [env, process.env];
  const previous = targets.map((target) => target[COORDINATOR_MODEL_ENV]);
  for (const target of targets) target[COORDINATOR_MODEL_ENV] = model;
  return () => {
    targets.forEach((target, i) => {
      const before = previous[i];
      if (before === undefined) delete target[COORDINATOR_MODEL_ENV];
      else target[COORDINATOR_MODEL_ENV] = before;
    });
  };
}

async function runScenarios(
  plan: RunPlan,
  deps: RunDeps,
  loop: ScenarioLoop,
): Promise<{
  entry: RunEntry;
  evidence: Record<string, unknown>[];
  canaryFailed: boolean;
  budgetStop: { scenario: ScenarioName; wouldSpendUsd: number; limitUsd: number } | null;
}> {
  const { runners, startedAt, commit, env, fallbacks } = loop;
  const evidence: Record<string, unknown>[] = [];
  const scenarios: RunEntry['scenarios'] = [];
  let budgetStop: { scenario: ScenarioName; wouldSpendUsd: number; limitUsd: number } | null = null;
  for (const name of plan.scenarios) {
    if (deps.budget != null && assignedModelsCostMoney(env)) {
      const spent = scenarios.reduce((sum, s) => sum + s.costUsd, 0);
      const wouldSpendUsd = deps.budget.spentBeforeUsd + spent + CAPS_USD[name] * plan.repetitions;
      if (wouldSpendUsd > deps.budget.limitUsd) {
        budgetStop = { scenario: name, wouldSpendUsd, limitUsd: deps.budget.limitUsd };
        break;
      }
    }
    const runner = runners.get(name) as ScenarioRunner;
    progress('run', `scenario ${name}: ${plan.repetitions} repetition(s)`);
    let recordedCaseId: string | undefined;
    const run: ScenarioRun = await runScenarioTrials(
      async () => {
        const report = await runner(deps.apiKey);
        progress(
          'run',
          `scenario ${name}: trial finished, failed checks [${report.failedChecks.join(', ')}]`,
        );
        if (typeof report.evidence.case === 'string' && report.evidence.case.length > 0) {
          recordedCaseId = report.evidence.case;
        }
        evidence.push({ scenario: name, model: loop.currentModel(), ...report.evidence });
        const outcome = outcomeOfReport(report);
        if (isUnavailableTrial(outcome)) loop.advance(name, outcome.reason);
        return outcome;
      },
      { repetitions: plan.repetitions, required: plan.required },
    );
    progress(
      'run',
      `scenario ${name}: ${run.verdict} (${run.repetitions
        .flatMap((rep) => rep.attempts.map((attempt) => attempt.reason))
        .join(' | ')})`,
    );
    const costUsd = run.repetitions.reduce(
      (sum, rep) => sum + rep.attempts.reduce((inner, a) => inner + a.costUsd, 0),
      0,
    );
    scenarios.push({
      scenario: name,
      verdict: run.verdict,
      ...(recordedCaseId !== undefined ? { caseId: recordedCaseId } : {}),
      repetitions: run.repetitions,
      costUsd,
    });
    if (run.verdict === 'infra:credentials') break;
  }
  const entry = runEntrySchema.parse({
    schema: 'self-use-run/1',
    status: budgetStop === null ? runStatus(scenarios.map((s) => s.verdict)) : 'incomplete',
    startedAt,
    mode: plan.mode,
    ...(commit !== undefined ? { commit } : {}),
    coordinatorModel: loop.currentModel(),
    fallbacks,
    scenarios,
  });
  return { entry, evidence, canaryFailed: false, budgetStop };
}

export function exitCodeOf(entry: RunEntry): number {
  if (entry.status === 'infra' || entry.status === 'infra:credentials') return 2;
  return entry.scenarios.every((s) => s.verdict === 'pass') ? 0 : 1;
}

/** Exit code of a run that threw: a harness refusal is a configuration error (78), infra is 2. */
export function exitCodeOfThrow(error: unknown): number {
  if (error instanceof HarnessRefusal) return 78;
  if (error instanceof HarnessInfraError) return 2;
  return 1;
}

export interface MainDeps {
  env?: NodeJS.ProcessEnv;
  probes?: IsolationProbes;
  readCredential?: (env?: NodeJS.ProcessEnv) => string;
  runner?: (scenario: ScenarioName) => Promise<ScenarioRunner>;
  canary?: RunDeps['canary'];
}

export async function main(argv: readonly string[], deps: MainDeps = {}): Promise<number> {
  let plan: RunPlan;
  try {
    plan = parseArgs(argv);
  } catch (error) {
    if (error instanceof UsageError) {
      console.error(error.message);
      return 64;
    }
    throw error;
  }
  if (plan.scenarios.length === 0) {
    console.log(JSON.stringify({ mode: plan.mode, scenarios: [], note: 'no scenario affected' }));
    return 0;
  }
  const env = deps.env ?? process.env;
  let apiKey = '';
  try {
    await assertIsolatedWhenRequired(env, deps.probes ?? realProbes);
    apiKey = (deps.readCredential ?? readCredential)(env);
    const budget = budgetFrom(env, readHistory(plan.results));
    console.log(
      JSON.stringify({
        plan: plan.mode,
        scenarios: plan.scenarios,
        repetitions: plan.repetitions,
        maxCostUsd: plan.maxCostUsd,
        weeklyBudget: budget,
      }),
    );
    const { entry, evidence, budgetStop } = await executeRun(plan, {
      apiKey,
      budget,
      env,
      runner: deps.runner ?? ((name) => RUNNERS[name]()),
      ...(deps.canary === undefined ? {} : { canary: deps.canary }),
    });
    appendRun(plan.results, entry);
    console.log(redact(JSON.stringify({ ...entry, evidence, budgetStop }), apiKey));
    return budgetStop === null ? exitCodeOf(entry) : 3;
  } catch (error) {
    if (error instanceof HarnessInfraError)
      console.log(JSON.stringify({ status: error.infraClass, message: error.message }));
    else if (error instanceof HarnessRefusal) console.error(error.message);
    else
      console.error(
        redact(error instanceof Error ? (error.stack ?? error.message) : String(error), apiKey),
      );
    return exitCodeOfThrow(error);
  }
}

if (isEntryPoint(import.meta.url)) {
  const code = await main(process.argv.slice(2));
  process.exitCode = code;
  // Let the event loop drain naturally, but force-exit if a child/keepalive handle lingers
  // after stdout and the results file have already been flushed.
  setTimeout(() => process.exit(code), 2000).unref();
}
