import { spawnSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  DEFAULT_EVAL_HISTORY,
  evalSection,
  formatEvalSection,
} from '../../scripts/ops/verify/self-use-eval-section.mjs';
import { ASSIGNED_MODELS, assignedModels, TEST_MODEL_CHAIN } from './classify.js';
import { loadExamCases } from './code-task.js';
import { runComputerTrial } from './computer.js';
import { HarnessRefusal, reportOf, startProviderTap, type TrialReport } from './harness.js';
import {
  appendRun,
  type Budget,
  budgetFrom,
  CAPS_USD,
  DEFAULT_RESULTS_PATH,
  executeRun,
  exitCodeOf,
  exitCodeOfThrow,
  HISTORY_LIMIT,
  main,
  parseArgs,
  RUNNERS,
  type RunEntry,
  readHistory,
  SCENARIOS,
  scenariosAffectedBy,
  UsageError,
  WEEKLY_BUDGET_ENV,
} from './run.js';
import { TRIAL_CASES } from './wechat.js';

const forbidOpenStack = false;
vi.mock('./harness.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('./harness.js')>();
  return {
    ...actual,
    openStack: async (...args: Parameters<typeof actual.openStack>) => {
      if (forbidOpenStack) throw new Error('openStack must not be called');
      return actual.openStack(...args);
    },
  };
});

const plan = (...argv: string[]) => parseArgs(argv, { changedPaths: () => [] });

describe('the schedule the owner approved', () => {
  it('runs the affected scenario once on a change', () => {
    expect(plan('--scenario', 'wechat')).toMatchObject({
      mode: 'change',
      scenarios: ['wechat'],
      repetitions: 1,
      required: 1,
    });
    expect(plan('--scenario', 'computer,wechat').scenarios).toEqual(['wechat', 'computer']);
  });

  it('runs all five core self-use scenarios once each in the weekly run (digest, mail, wechat, computer, code-task)', () => {
    const weekly = plan('--weekly');
    expect(weekly).toMatchObject({ mode: 'weekly', repetitions: 1, required: 1 });
    expect(weekly.scenarios).toEqual(['digest', 'mail', 'wechat', 'computer', 'code-task']);
    expect(weekly.maxCostUsd).toBeCloseTo(4.6);
  });

  it('uses three repetitions, all of which must pass, only for sign-off or a flake check', () => {
    expect(plan('--signoff')).toMatchObject({
      mode: 'signoff',
      repetitions: 3,
      required: 3,
      scenarios: ['digest', 'mail', 'wechat', 'computer', 'code-task'],
    });
    expect(plan('--flake-check', '--scenario', 'wechat')).toMatchObject({
      mode: 'flake-check',
      repetitions: 3,
      required: 3,
      scenarios: ['wechat'],
    });
  });

  it('has no daily model run and no free-form repetition count', () => {
    for (const argv of [['--daily'], ['--repetitions', '3'], ['--weekly', '--repetitions', '3']])
      expect(() => plan(...argv), argv.join(' ')).toThrow(UsageError);
    expect(() => plan('--weekly', '--signoff')).toThrow(UsageError);
    expect(() => plan('--scenario', 'wechat', '--weekly')).toThrow(UsageError);
    expect(() => plan()).toThrow(UsageError);
    expect(() => plan('--scenario', 'nope')).toThrow(UsageError);
    expect(() => plan('--flake-check')).toThrow(UsageError);
    expect(() => plan('--flake-check', '--scenario', 'wechat,digest')).toThrow(UsageError);
  });

  it('caps the code task at 1 USD and mail at 0.3 USD a run and sums the caps into the plan ceiling', () => {
    expect(CAPS_USD['code-task']).toBe(1);
    expect(CAPS_USD.mail).toBe(0.3);
    expect(plan('--scenario', 'code-task').maxCostUsd).toBe(1);
    expect(plan('--scenario', 'mail').maxCostUsd).toBeCloseTo(0.3);
    expect(plan('--signoff').maxCostUsd).toBeCloseTo(13.8);
  });

  it('runs coordinator-voice only when named, capped at 1 USD', () => {
    expect(CAPS_USD['coordinator-voice']).toBe(1);
    expect(plan('--scenario', 'coordinator-voice')).toMatchObject({
      mode: 'change',
      scenarios: ['coordinator-voice'],
      repetitions: 1,
      maxCostUsd: 1,
    });
    expect(plan('--weekly').scenarios).not.toContain('coordinator-voice');
    expect(plan('--signoff').scenarios).not.toContain('coordinator-voice');
    expect(Object.keys(RUNNERS)).toContain('coordinator-voice');
  });

  it('keeps the results path in step with the scorecard', () => {
    expect(DEFAULT_RESULTS_PATH).toBe(DEFAULT_EVAL_HISTORY);
  });
});

describe('what a change runs', () => {
  it('selects the scenario a path belongs to and never every scenario', () => {
    expect(scenariosAffectedBy(['apps/server/src/services/schedules/schedules.ts'])).toEqual([
      'digest',
    ]);
    expect(scenariosAffectedBy(['apps/server/src/services/im/core.ts'])).toEqual(['wechat']);
    expect(scenariosAffectedBy(['apps/daemon/src/browser/agent-browser.ts'])).toEqual(['computer']);
    expect(scenariosAffectedBy(['apps/daemon/src/workspace.ts'])).toEqual(['code-task']);
    expect(scenariosAffectedBy(['apps/server/src/services/coordinator/turn.ts'])).toEqual([
      'digest',
    ]);
    const everything = scenariosAffectedBy([
      'apps/server/src/services/coordinator/turn.ts',
      'apps/server/src/services/im/core.ts',
    ]);
    expect(everything.length).toBeLessThan(SCENARIOS.length);
  });

  it('selects the code task for the OAR runner and worker paths that replaced the step loop', () => {
    for (const path of [
      'apps/daemon/src/machine-oar-runner.ts',
      'apps/daemon/src/runtime/oar/worker-stream.ts',
      'packages/oar-runtime/src/adapter.ts',
      'apps/server/src/services/oar/oar-worker-dispatch.ts',
    ])
      expect(scenariosAffectedBy([path]), path).toContain('code-task');
    expect(
      scenariosAffectedBy(['apps/server/src/services/coordinator/oar-coordinator-supervisor.ts']),
    ).toEqual(['digest', 'coordinator-voice']);
    expect(scenariosAffectedBy(['apps/server/src/services/coordinator/index.ts'])).toEqual([
      'digest',
      'coordinator-voice',
    ]);
    expect(
      scenariosAffectedBy(['apps/server/src/services/schedules/automation-pipeline.ts']),
    ).toEqual(['digest', 'coordinator-voice']);
    for (const path of [
      'apps/server/src/lib/noop.ts',
      'apps/server/src/services/coordinator/wakes.ts',
      'apps/server/src/services/coordinator/steps.ts',
    ])
      expect(scenariosAffectedBy([path]), path).toEqual(['coordinator-voice']);
    expect(scenariosAffectedBy(['eval/self-use/coordinator-voice.ts'])).toEqual([
      'coordinator-voice',
    ]);
    expect(scenariosAffectedBy(['eval/self-use/coordinator-voice.test.ts'])).toEqual([
      'coordinator-voice',
    ]);
  });

  it('selects nothing for a change no scenario covers', () => {
    expect(scenariosAffectedBy(['apps/web/src/pages/Home.tsx', 'README.md'])).toEqual([]);
    expect(
      parseArgs(['--changed', 'origin/main'], { changedPaths: () => ['README.md'] }).scenarios,
    ).toEqual([]);
  });

  it('reads the paths of the given ref into a one-repetition plan', () => {
    const selected = parseArgs(['--changed', 'origin/main'], {
      changedPaths: (ref) => (ref === 'origin/main' ? ['apps/server/src/routes/im.ts'] : []),
    });
    expect(selected).toMatchObject({ mode: 'change', scenarios: ['wechat'], repetitions: 1 });
  });
});

const report = (overrides: Partial<TrialReport> = {}): TrialReport => ({
  failedChecks: [],
  calls: [
    {
      model: 'claude-sonnet-5-5',
      origin: 'coordinator' as const,
      url: 'https://api.anthropic.com/v1/messages',
      status: 200,
      inputTokens: 10,
      outputTokens: 10,
      cacheReadTokens: 0,
      cacheWriteTokens: 0,
    },
  ],
  costUsd: 0.01,
  checksRan: true,
  evidence: {},
  ...overrides,
});

const noCanary = async () => null;

async function run(argv: string[], reports: (n: number) => TrialReport | Error) {
  let n = 0;
  const done = await executeRun(plan(...argv), {
    apiKey: 'unused',
    canary: noCanary,
    startedAt: '2026-12-04T10:00:00.000Z',
    runner: async () => async () => {
      n += 1;
      const next = reports(n);
      if (next instanceof Error) throw next;
      return next;
    },
  });
  return { ...done, trials: () => n };
}

describe('the pass rule', () => {
  it('passes a sign-off when all three repetitions pass', async () => {
    const { entry, trials } = await run(['--flake-check', '--scenario', 'wechat'], () => report());
    expect(trials()).toBe(3);
    expect(entry.scenarios[0]?.verdict).toBe('pass');
    expect(exitCodeOf(entry)).toBe(0);
  });

  it('fails when 2 of 3 pass, without averaging or an extra repetition', async () => {
    const { entry, trials } = await run(['--flake-check', '--scenario', 'wechat'], (n) =>
      n === 2 ? report({ failedChecks: ['wrong-fact'] }) : report(),
    );
    expect(trials()).toBe(3);
    expect(entry.scenarios[0]?.verdict).toBe('fail');
    expect(entry.status).toBe('complete');
    expect(exitCodeOf(entry)).toBe(1);
  });

  it('records a run that hit a cap as incomplete, never as pass', async () => {
    const { entry } = await run(['--scenario', 'code-task'], () => report({ checksRan: false }));
    expect(entry.scenarios[0]?.verdict).toBe('incomplete');
    expect(entry.status).toBe('incomplete');
    expect(exitCodeOf(entry)).toBe(1);
  });

  it('counts a trial that throws as infra and reruns it, not as a product failure', async () => {
    const { entry, trials } = await run(['--scenario', 'wechat'], (n) =>
      n === 1 ? new Error('fixture crashed') : report(),
    );
    expect(trials()).toBe(2);
    expect(entry.scenarios[0]?.verdict).toBe('pass');
    expect(entry.scenarios[0]?.repetitions[0]?.attempts[0]?.class).toBe('infra');
  });

  it('records the cost of every attempt of a scenario', async () => {
    const { entry } = await run(['--weekly'], () => report({ costUsd: 0.25 }));
    expect(entry.scenarios).toHaveLength(5);
    for (const scenario of entry.scenarios) expect(scenario.costUsd).toBeCloseTo(0.25);
  });

  it('stops at the provider canary and runs no scenario', async () => {
    const done = await executeRun(plan('--weekly'), {
      apiKey: 'unused',
      canary: async () => ({
        schema: 'self-use-run/1',
        status: 'infra',
        startedAt: '2026-12-04T10:00:00.000Z',
        scenarios: [],
      }),
      runner: async () => async () => {
        throw new Error('no scenario may start');
      },
    });
    expect(done.entry.scenarios).toEqual([]);
    expect(exitCodeOf(done.entry)).toBe(2);
  });
});

describe('the test-model chain', () => {
  const [iceman, flashFree, flash] = TEST_MODEL_CHAIN as [string, string, string];
  const env = () => ({ SELF_USE_COORDINATOR_MODEL: iceman });
  const unavailableCanary = (down: string[]) => async () =>
    down.includes(assignedModels().coordinator)
      ? {
          schema: 'self-use-run/1' as const,
          status: 'infra' as const,
          startedAt: '2026-12-20T10:00:00.000Z',
          scenarios: [],
          unavailable: true,
        }
      : null;
  const reportOnCurrentModel = (status: number, overrides: Partial<TrialReport> = {}) => {
    const model = assignedModels().coordinator;
    const base = report();
    return report({
      calls: [{ ...base.calls[0], model, status } as TrialReport['calls'][number]],
      ...overrides,
    });
  };

  afterEach(() => {
    delete process.env.SELF_USE_COORDINATOR_MODEL;
  });

  it('starts the run on the next model when the first one is unavailable at the canary, and records it', async () => {
    const ran: string[] = [];
    const done = await executeRun(plan('--scenario', 'wechat'), {
      apiKey: 'unused',
      env: env(),
      canary: unavailableCanary([iceman]),
      startedAt: '2026-12-20T10:00:00.000Z',
      runner: async () => async () => {
        ran.push(assignedModels().coordinator);
        return reportOnCurrentModel(200);
      },
    });
    expect(done.canaryFailed).toBe(false);
    expect(ran).toEqual([flashFree]);
    expect(done.entry.coordinatorModel).toBe(flashFree);
    expect(done.entry.fallbacks).toEqual([
      { from: iceman, to: flashFree, during: 'canary', reason: 'canary infra' },
    ]);
    expect(done.entry.scenarios[0]?.verdict).toBe('pass');
    expect(process.env.SELF_USE_COORDINATOR_MODEL).toBeUndefined();
  });

  it('ends the run as infra when every model of the chain is unavailable', async () => {
    const done = await executeRun(plan('--scenario', 'wechat'), {
      apiKey: 'unused',
      env: env(),
      canary: unavailableCanary([iceman, flashFree, flash]),
      startedAt: '2026-12-20T10:00:00.000Z',
      runner: async () => async () => {
        throw new Error('no scenario may start');
      },
    });
    expect(done.canaryFailed).toBe(true);
    expect(done.entry.status).toBe('infra');
    expect((done.entry.fallbacks ?? []).map((f) => f.to)).toEqual([flashFree, flash]);
  });

  it('does not fall back for a rejected credential or a canary that is not about availability', async () => {
    const done = await executeRun(plan('--scenario', 'wechat'), {
      apiKey: 'unused',
      env: env(),
      canary: async () => ({
        schema: 'self-use-run/1' as const,
        status: 'infra:credentials' as const,
        startedAt: '2026-12-20T10:00:00.000Z',
        scenarios: [],
        unavailable: false,
      }),
      runner: async () => async () => reportOnCurrentModel(200),
    });
    expect(done.entry.status).toBe('infra:credentials');
    expect(done.entry.fallbacks).toEqual([]);
    expect(done.entry.coordinatorModel).toBe(iceman);
  });

  it('reruns a scenario on the next model when the turn was rate-limited, and records which model answered', async () => {
    const ran: string[] = [];
    const done = await executeRun(plan('--scenario', 'wechat'), {
      apiKey: 'unused',
      env: env(),
      canary: noCanary,
      startedAt: '2026-12-20T10:00:00.000Z',
      runner: async () => async () => {
        ran.push(assignedModels().coordinator);
        return ran.length === 1
          ? reportOnCurrentModel(429, { failedChecks: ['no-answer'] })
          : reportOnCurrentModel(200);
      },
    });
    expect(ran).toEqual([iceman, flashFree]);
    expect(done.entry.fallbacks).toEqual([
      { from: iceman, to: flashFree, during: 'wechat', reason: 'provider-error-during-trial' },
    ]);
    expect(done.entry.scenarios[0]?.verdict).toBe('pass');
    expect(done.entry.scenarios[0]?.repetitions[0]?.attempts.map((a) => a.models)).toEqual([
      [iceman],
      [flashFree],
    ]);
    expect(done.entry.coordinatorModel).toBe(flashFree);
  });

  it('keeps the model when the checks failed with every call answered', async () => {
    const ran: string[] = [];
    const done = await executeRun(plan('--scenario', 'wechat'), {
      apiKey: 'unused',
      env: env(),
      canary: noCanary,
      runner: async () => async () => {
        ran.push(assignedModels().coordinator);
        return reportOnCurrentModel(200, { failedChecks: ['wrong-fact'] });
      },
    });
    expect(ran).toEqual([iceman]);
    expect(done.entry.fallbacks).toEqual([]);
    expect(done.entry.scenarios[0]?.verdict).toBe('fail');
  });
});

const spentRun = (startedAt: string, costUsd: number): RunEntry => ({
  schema: 'self-use-run/1',
  status: 'complete',
  startedAt,
  mode: 'change',
  scenarios: [{ scenario: 'wechat', verdict: 'pass', repetitions: [], costUsd }],
});

describe('a harness gap and a trial that threw', () => {
  it('refuses with exit 78 when the runner has no agent browser to attach, instead of filing infra', async () => {
    const toolsHome = mkdtempSync(join(tmpdir(), 'self-use-no-tools-'));
    try {
      const done = await executeRun(plan('--scenario', 'computer'), {
        apiKey: 'sk-ant-never-sent',
        canary: noCanary,
        startedAt: '2026-12-10T10:00:00.000Z',
        runner: async () => async (key) => reportOf(await runComputerTrial(key, toolsHome)),
      }).then(
        ({ entry }) => ({ exit: exitCodeOf(entry), verdict: entry.scenarios[0]?.verdict }),
        (error: unknown) => ({
          exit: exitCodeOfThrow(error),
          refused: error instanceof HarnessRefusal,
        }),
      );
      expect(done).toEqual({ exit: 78, refused: true });
    } finally {
      rmSync(toolsHome, { recursive: true, force: true });
    }
  }, 120_000);

  it('provides a live code-task runner instead of refusing before canary', async () => {
    const runner = await RUNNERS['code-task']();
    expect(typeof runner).toBe('function');
  });

  it('includes task-return in the cases wechat iterates', () => {
    expect(TRIAL_CASES).toEqual(['burst', 'single', 'task-return', 'named-project']);
    expect(TRIAL_CASES).toContain('task-return');
  });

  it('keeps the spend of a trial that threw after the model answered', async () => {
    const upstream = (async () =>
      new Response(JSON.stringify({ usage: { input_tokens: 20_000, output_tokens: 2_000 } }), {
        status: 200,
        headers: { 'content-type': 'application/json' },
      })) as typeof fetch;
    const done = await executeRun(plan('--scenario', 'wechat'), {
      apiKey: 'sk-ant-never-sent',
      canary: noCanary,
      startedAt: '2026-12-10T10:00:00.000Z',
      runner: async () => async () => {
        const tap = await startProviderTap('https://api.anthropic.com', upstream);
        try {
          await fetch(`${tap.baseUrl}/v1/messages`, {
            method: 'POST',
            body: JSON.stringify({ model: ASSIGNED_MODELS.coordinator }),
          }).then((response) => response.text());
        } finally {
          await tap.close();
        }
        throw new Error('the IM fixture crashed after the Coordinator answered');
      },
    });
    const scenario = done.entry.scenarios[0];
    expect(scenario?.repetitions[0]?.attempts[0]?.class).toBe('infra');
    expect(scenario?.repetitions[0]?.attempts[0]?.costUsd).toBeGreaterThan(0);
    expect(scenario?.costUsd).toBeGreaterThan(0);
  });
});

describe('the weekly spend limit', () => {
  const now = Date.parse('2026-12-06T12:00:00.000Z');

  it('adds up the trailing seven days of history and nothing older', () => {
    const history = [
      spentRun('2026-11-28T11:00:00.000Z', 9),
      spentRun('2026-11-30T12:00:00.000Z', 1.5),
      spentRun('2026-12-05T08:00:00.000Z', 0.5),
    ];
    expect(budgetFrom({ [WEEKLY_BUDGET_ENV]: '6' }, history, now)).toEqual({
      limitUsd: 6,
      spentBeforeUsd: 2,
    });
    expect(budgetFrom({}, history, now)).toEqual({ limitUsd: 6, spentBeforeUsd: 2 });
    expect(() => budgetFrom({ [WEEKLY_BUDGET_ENV]: 'lots' }, history, now)).toThrow(UsageError);
  });

  async function weekly(budget: Budget | null, costUsd: number) {
    const started: string[] = [];
    let spendOf = 0;
    const done = await executeRun(plan('--weekly'), {
      apiKey: 'unused',
      canary: noCanary,
      budget,
      startedAt: '2026-12-06T12:00:00.000Z',
      runner: async (name) => async () => {
        started.push(name);
        spendOf += costUsd;
        return report({ costUsd });
      },
    });
    return { ...done, started, spendOf };
  }

  it('stops before a scenario whose cap would take the week past the limit', async () => {
    const { entry, started, budgetStop } = await weekly({ limitUsd: 6, spentBeforeUsd: 4 }, 0.1);
    expect(started).toEqual(['digest', 'mail', 'wechat']);
    expect(budgetStop).toMatchObject({ scenario: 'computer', limitUsd: 6 });
    expect(budgetStop?.wouldSpendUsd).toBeGreaterThan(6);
    expect(entry.status).toBe('incomplete');
    expect(entry.scenarios.map((s) => s.scenario)).toEqual(['digest', 'mail', 'wechat']);
  });

  it('refuses the first scenario when the week has already used the limit', async () => {
    const { started, budgetStop, entry } = await weekly({ limitUsd: 6, spentBeforeUsd: 5.9 }, 0.1);
    expect(started).toEqual([]);
    expect(budgetStop?.scenario).toBe('digest');
    expect(entry.scenarios).toEqual([]);
  });

  it('refuses a change-mode run on a paid model when the week already holds more than the limit', async () => {
    const results = join(mkdtempSync(join(tmpdir(), 'self-use-budget-')), 'daily.json');
    writeFileSync(
      results,
      JSON.stringify({
        schema: 'self-use-daily/1',
        runs: [spentRun(new Date(Date.now() - 3_600_000).toISOString(), 36.9)],
      }),
    );
    const ran: string[] = [];
    const code = await main(['--scenario', 'digest', '--results', results], {
      env: {},
      readCredential: () => 'unused',
      canary: noCanary,
      runner: async (name) => async () => {
        ran.push(name);
        return report({ costUsd: 0 });
      },
    });
    expect(code).toBe(3);
    expect(ran).toEqual([]);
  });

  it('does not stop a run on free models for a week of paid spend', async () => {
    const started: string[] = [];
    const done = await executeRun(plan('--weekly'), {
      apiKey: 'unused',
      canary: noCanary,
      budget: { limitUsd: 6, spentBeforeUsd: 36.9 },
      env: { SELF_USE_COORDINATOR_MODEL: 'iceman-contributor-free' },
      startedAt: '2026-12-06T12:00:00.000Z',
      runner: async (name) => async () => {
        started.push(name);
        return report({ costUsd: 0 });
      },
    });
    expect(done.budgetStop).toBeNull();
    expect(started).toHaveLength(5);
    const paid = await executeRun(plan('--weekly'), {
      apiKey: 'unused',
      canary: noCanary,
      budget: { limitUsd: 6, spentBeforeUsd: 36.9 },
      env: {},
      startedAt: '2026-12-06T12:00:00.000Z',
      runner: async () => async () => report({ costUsd: 0 }),
    });
    expect(paid.budgetStop?.scenario).toBe('digest');
  });

  it('runs all five active scenarios when the week has room for every cap, and with no limit set', async () => {
    const roomy = await weekly({ limitUsd: 6, spentBeforeUsd: 1 }, 0.1);
    expect(roomy.started).toHaveLength(5);
    expect(roomy.budgetStop).toBeNull();
    const unlimited = await weekly(null, 0.1);
    expect(unlimited.started).toHaveLength(5);
  });
});

describe('the runner as the weekly timer starts it', () => {
  const evalDir = join(import.meta.dirname, '..');

  it('starts outside vitest and answers an unknown scenario with the usage exit code', () => {
    const env = Object.fromEntries(
      Object.entries(process.env).filter(([name]) => !name.startsWith('VITEST')),
    );
    const child = spawnSync(
      process.execPath,
      ['--import', 'tsx', 'self-use/run.ts', '--scenario', 'nonexistent-scenario'],
      { cwd: evalDir, env, encoding: 'utf8', timeout: 90_000 },
    );
    expect(child.stderr).toContain('unknown scenario nonexistent-scenario');
    expect(child.status).toBe(64);
  }, 120_000);

  it('has a package script only for scenarios that exist', () => {
    const { scripts } = JSON.parse(readFileSync(join(evalDir, 'package.json'), 'utf8')) as {
      scripts: Record<string, string>;
    };
    const named = Object.values(scripts).flatMap(
      (script) => /self-use\/run\.ts --scenario (\S+)/.exec(script)?.[1] ?? [],
    );
    expect(named.length).toBeGreaterThan(0);
    for (const name of named) expect(SCENARIOS as readonly string[]).toContain(name);
  });

  it('refuses with exit 78 before reading credentials or calling any runner when isolation fails', async () => {
    const readCredentialSpy = vi.fn(() => {
      throw new Error('readCredential must not run before isolation check');
    });
    const runnerSpy = vi.fn(async () => {
      throw new Error('runner must not be called when isolation fails');
    });
    const errorSpy = vi.spyOn(console, 'error').mockImplementation(() => {});
    try {
      const code = await main(['--weekly'], {
        env: { SELF_USE_REQUIRE_SANDBOX: '1' },
        probes: {
          noNewPrivs: () => false,
          metadataReachable: async () => false,
          dockerSocketAccessible: () => false,
        },
        readCredential: readCredentialSpy,
        runner: runnerSpy,
      });
      expect(code).toBe(78);
      expect(readCredentialSpy).not.toHaveBeenCalled();
      expect(runnerSpy).not.toHaveBeenCalled();
    } finally {
      errorSpy.mockRestore();
    }
  });

  it('refuses with exit 78 even when SELF_USE_ANTHROPIC_API_KEY is absent from env', async () => {
    const runnerSpy = vi.fn(async () => {
      throw new Error('runner must not be called when isolation fails');
    });
    const errorSpy = vi.spyOn(console, 'error').mockImplementation(() => {});
    try {
      const code = await main(['--weekly'], {
        env: { SELF_USE_REQUIRE_SANDBOX: '1' },
        probes: {
          noNewPrivs: () => true,
          metadataReachable: async () => true,
          dockerSocketAccessible: () => false,
        },
        runner: runnerSpy,
      });
      expect(code).toBe(78);
      expect(runnerSpy).not.toHaveBeenCalled();
    } finally {
      errorSpy.mockRestore();
    }
  });

  it('proceeds past the isolation gate to credential check when all probes pass', async () => {
    const logSpy = vi.spyOn(console, 'log').mockImplementation(() => {});
    try {
      const code = await main(['--weekly'], {
        env: { SELF_USE_REQUIRE_SANDBOX: '1' },
        probes: {
          noNewPrivs: () => true,
          metadataReachable: async () => false,
          dockerSocketAccessible: () => false,
        },
      });
      expect(code).toBe(2);
    } finally {
      logSpy.mockRestore();
    }
  });
});

describe('the history file and the scorecard section', () => {
  let dir: string | undefined;
  afterEach(() => {
    if (dir !== undefined) rmSync(dir, { recursive: true, force: true });
    dir = undefined;
  });

  const entry = (at: string, verdict: RunEntry['scenarios'][number]['verdict']): RunEntry => ({
    schema: 'self-use-run/1',
    status: verdict === 'pass' ? 'complete' : 'incomplete',
    startedAt: at,
    mode: 'weekly',
    scenarios: [
      {
        scenario: 'wechat',
        verdict,
        costUsd: 0.002,
        repetitions: [
          {
            final: verdict === 'pass' ? 'pass' : 'infra',
            attempts: [
              {
                class: verdict === 'pass' ? 'pass' : 'infra',
                reason: '',
                failedChecks: [],
                models: [],
                costUsd: 0.002,
              },
            ],
          },
        ],
      },
    ],
  });

  it('is empty before any run, and keeps the most recent runs', () => {
    dir = mkdtempSync(join(tmpdir(), 'self-use-history-'));
    const path = join(dir, 'nested', 'daily.json');
    expect(readHistory(path)).toEqual([]);
    for (let i = 0; i < HISTORY_LIMIT + 3; i += 1)
      appendRun(path, entry(`2026-12-04T10:${String(i % 60).padStart(2, '0')}:00.000Z`, 'pass'));
    const runs = readHistory(path);
    expect(runs).toHaveLength(HISTORY_LIMIT);
  });

  it('prints the last 7 runs of a scenario with infra kept apart from failures', () => {
    const runs = [
      ...Array.from({ length: 8 }, (_, i) => entry(`2026-12-0${i + 1}T00:00:00Z`, 'pass')),
      entry('2026-12-09T00:00:00Z', 'no-verdict'),
    ];
    const section = evalSection(runs);
    const wechat = section.scenarios.find((s) => s.scenario === 'wechat');
    expect(wechat?.last).toHaveLength(7);
    const text = formatEvalSection(section).join('\n');
    expect(text).toContain('wechat: pass pass pass pass pass pass infra+infra');
    expect(text).toContain('digest: never run');
    expect(text).not.toContain('FAIL');
    expect(formatEvalSection(evalSection([]))[0]).toContain('no run recorded yet');
  });

  it('persists code-task caseId in daily.json and renders per-case exam coverage (s179)', async () => {
    const { entry } = await executeRun(plan('--scenario', 'code-task'), {
      apiKey: 'unused',
      canary: noCanary,
      startedAt: '2026-12-13T15:00:00.000Z',
      runner: async () => async () =>
        report({ evidence: { case: 'failed-oar-ownership' }, costUsd: 0.02 }),
    });
    expect(entry.scenarios[0]?.caseId).toBe('failed-oar-ownership');
    const section = evalSection([entry]);
    expect(section.codeTaskExam?.totalCases).toBeGreaterThanOrEqual(20);
    const matched = section.codeTaskExam?.cases.find((c) => c.id === 'failed-oar-ownership');
    expect(matched?.verdict).toBe('pass');
    const text = formatEvalSection(section).join('\n');
    expect(text).toContain('code-task exam:');
    expect(text).toContain('failed-oar-ownership=pass');
  });
});

describe('the exam is read from the merge-base, not the candidate tree', () => {
  const sha = (n: number) => String(n).repeat(40).slice(0, 40);
  const casesText = (id: string, hidden: string) =>
    JSON.stringify({
      schema: 'self-use-code-cases/1',
      cases: [
        {
          id,
          request: 'r',
          parentCommit: sha(1),
          fixCommit: sha(2),
          hiddenTests: [hidden],
          command: 'true',
          productionLines: 1,
          admission: null,
        },
      ],
    });
  const gitIn = (cwd: string, ...args: string[]) =>
    spawnSync(
      'git',
      [
        '-c',
        'user.email=t@example.com',
        '-c',
        'user.name=t',
        '-c',
        'commit.gpgsign=false',
        ...args,
      ],
      { cwd, encoding: 'utf8' },
    );

  it('loads the base cases.json when the candidate edits it, and fails loudly when there is no base', () => {
    const repo = mkdtempSync(join(tmpdir(), 'exam-mb-'));
    try {
      gitIn(repo, 'init', '-q', '-b', 'main');
      gitIn(repo, 'config', 'core.hooksPath', '/dev/null');
      const file = join(repo, 'eval/self-use/cases.json');
      spawnSync('mkdir', ['-p', join(repo, 'eval/self-use')]);
      writeFileSync(file, casesText('base-case', 'test/base.test.ts'));
      gitIn(repo, 'add', '-A');
      gitIn(repo, 'commit', '-qm', 'base');
      gitIn(repo, 'checkout', '-q', '-b', 'candidate');
      writeFileSync(file, casesText('edited-case', 'test/easy.test.ts'));
      gitIn(repo, 'commit', '-qam', 'candidate rewrites its exam');
      const cases = loadExamCases(repo, 'main');
      expect(cases.map((c) => c.id)).toEqual(['base-case']);
      expect(cases[0]?.hiddenTests).toEqual(['test/base.test.ts']);
      expect(() => loadExamCases(repo, 'no-such-ref')).toThrow();
    } finally {
      rmSync(repo, { recursive: true, force: true });
    }
  });

  it('records the current commit sha on RunEntry when executeRun runs', async () => {
    const p = plan('--scenario', 'helpers');
    const { entry } = await executeRun(p, {
      apiKey: 'k',
      canary: async () => null,
      commit: 'abc1234',
      runner: async () => async () =>
        reportOf({
          grade: { failedChecks: [] },
          calls: [],
          costUsd: 0,
          checksRan: true,
          evidence: {},
        }),
    });
    expect(entry.commit).toBe('abc1234');
  });
});
