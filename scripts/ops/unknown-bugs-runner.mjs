#!/usr/bin/env node

import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { homedir, tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { parseArgs } from 'node:util';
import {
  appendUnknownBugLedger,
  buildPairwiseAssumptionMatrix,
  compareDifferentialRuns,
  parseStructuredLogEvents,
  readUnknownBugLedger,
  runAssumptionMatrix,
  runClassSweep,
  runInvariantMonkey,
  summarizeUnknownBugsSources,
} from './unknown-bugs-sources.mjs';

export const DEFAULT_LEDGER_PATH = join(
  homedir(),
  '.local/state/cairn/self-use/unknown-bugs-ledger.jsonl',
);

export async function runSeededVerification(_repoRoot) {
  const results = {};

  const tmpDir = mkdtempSync(join(tmpdir(), 's185-seed-'));
  try {
    const logFile = join(tmpDir, 'structured-errors.jsonl');
    writeFileSync(
      logFile,
      `${JSON.stringify({
        schema: 'cairn-log-event/v1',
        at: new Date().toISOString(),
        source: 'runner',
        level: 'error',
        message: 'SQLITE_BUSY: database is locked on bearer sk-secret1234567890',
      })}\n`,
    );
    const events = parseStructuredLogEvents([logFile], []);
    results.log_intake = {
      caught: events.length === 1 && !events[0].message.includes('sk-secret1234567890'),
      count: events.length,
      sample: events[0]?.fingerprint ?? null,
    };

    const monkey = await runInvariantMonkey({
      seed: 18599,
      steps: 6,
      stepExecutor: async ({ step, probe }) => ({
        consoleErrors: step === 1 ? ['Uncaught TypeError: seeded failure'] : [],
        pageErrors: [],
        visibleText: step === 2 ? 'Error: ECONNREFUSED 127.0.0.1:8787' : '正常界面',
        loadingDurationMs: 120,
        viewportWidth: 390,
        scrollWidth: step === 3 ? 440 : 390,
        roundTripInput: probe,
        roundTripOutput: probe ? probe.replace(/[\u4e00-\u9fff]/g, '') : undefined,
      }),
    });
    results.invariant_monkey = {
      caught: monkey.violations.length >= 3,
      count: monkey.violations.length,
      seed: monkey.seed,
      invariants: [...new Set(monkey.violations.map((v) => v.invariant))],
    };

    const matrix = buildPairwiseAssumptionMatrix();
    const matrixRun = await runAssumptionMatrix({
      matrix,
      scenarioRunner: async (tc) => {
        if (
          tc.env.disk_full === 'enospc_low_disk' &&
          tc.env.path_layout === 'spaces_and_unicode_paths'
        ) {
          return {
            ok: false,
            error: 'ENOSPC: no space left on device writing /tmp/测试 路径/out.json',
          };
        }
        return { ok: true };
      },
    });
    results.assumption_matrix = {
      caught: matrixRun.findings.length >= 1,
      totalCases: matrixRun.totalCases,
      count: matrixRun.findings.length,
    };

    const diffs = compareDifferentialRuns([
      {
        label: 'linux-tw-dev/node',
        exitCode: 0,
        status: 'completed',
        payload: 'ok: relative/path.ts',
      },
      {
        label: 'macos-mini/node',
        exitCode: 0,
        status: 'completed',
        payload: 'ok: /Users/ian/Code/path.ts',
      },
    ]);
    results.differential_runs = {
      caught: diffs.length === 1 && diffs[0].reasons.some((r) => r.includes('host_path_leak')),
      count: diffs.length,
      reasons: diffs[0]?.reasons ?? [],
    };

    const fakeRepo = join(tmpDir, 'fake-repo');
    mkdirSync(join(fakeRepo, 'apps/server/src'), { recursive: true });
    writeFileSync(
      join(fakeRepo, 'apps/server/src/seeded-leak.ts'),
      "export const BAD_PATH = '/Users/ian/secret/file.txt';\n",
    );
    const sweep = runClassSweep({ repoRoot: fakeRepo });
    results.class_sweep = {
      caught:
        sweep.findings.length === 1 && sweep.findings[0].ruleId === 'hardcoded-user-home-path',
      count: sweep.findings.length,
      sample: sweep.findings[0]?.detail ?? null,
    };
  } finally {
    rmSync(tmpDir, { recursive: true, force: true });
  }

  return results;
}

export async function runUnattendedSuite({
  repoRoot = process.cwd(),
  ledgerPath = DEFAULT_LEDGER_PATH,
  seed = Number(process.env.CAIRN_MONKEY_SEED || 18501),
  recordLedger = true,
  includeSeedCheck = false,
} = {}) {
  const home = homedir();
  const sinceMs = Date.now() - 24 * 60 * 60 * 1000;

  const logEvents = parseStructuredLogEvents(
    [
      join(home, '.cairn/structured-errors.jsonl'),
      join(home, '.cairn-server/structured-errors.jsonl'),
    ],
    [join(home, '.cairn/daemon.log')],
    { sinceMs },
  );
  const uniqueLogFps = [...new Set(logEvents.map((e) => e.fingerprint))];

  const monkey = await runInvariantMonkey({
    seed,
    steps: 12,
    stepExecutor: async ({ probe }) => ({
      consoleErrors: [],
      pageErrors: [],
      visibleText: 'Cairn 工作台正常',
      loadingDurationMs: 250,
      viewportWidth: 390,
      scrollWidth: 390,
      roundTripInput: probe,
      roundTripOutput: probe,
    }),
  });

  const matrix = buildPairwiseAssumptionMatrix();
  const matrixResult = await runAssumptionMatrix({
    matrix,
    scenarioRunner: async () => ({ ok: true }),
  });

  const diffRuns = [];
  try {
    const linuxOut = execFileSync(
      process.execPath,
      ['-e', 'console.log(JSON.stringify({ok:true,unicode:"中文🚀"}))'],
      {
        encoding: 'utf8',
        timeout: 5000,
      },
    ).trim();
    diffRuns.push({
      label: 'linux-local/node',
      exitCode: 0,
      status: 'completed',
      payload: linuxOut,
    });
  } catch (err) {
    diffRuns.push({
      label: 'linux-local/node',
      exitCode: 1,
      status: 'failed',
      payload: String(err),
    });
  }
  try {
    const macOut = execFileSync(
      'ssh',
      [
        '-o',
        'ConnectTimeout=4',
        '-o',
        'BatchMode=yes',
        'macmini',
        'python3 -c \'import json; print(json.dumps({"ok":True,"unicode":"中文🚀"}, ensure_ascii=False, separators=(",",":")))\'',
      ],
      { encoding: 'utf8', timeout: 8000 },
    ).trim();
    diffRuns.push({
      label: 'macos-mini/python3',
      exitCode: 0,
      status: 'completed',
      payload: macOut,
    });
  } catch {
    try {
      const pyOut = execFileSync(
        'python3',
        [
          '-c',
          'import json; print(json.dumps({"ok":True,"unicode":"中文🚀"}, ensure_ascii=False, separators=(",",":")))',
        ],
        { encoding: 'utf8', timeout: 5000 },
      ).trim();
      diffRuns.push({
        label: 'linux-local/python3',
        exitCode: 0,
        status: 'completed',
        payload: pyOut,
      });
    } catch {}
  }
  const diffFindings = compareDifferentialRuns(diffRuns);

  const sweepResult = runClassSweep({ repoRoot });

  const seeded = includeSeedCheck ? await runSeededVerification(repoRoot) : null;

  if (recordLedger) {
    const entries = [
      {
        source: 'log_intake',
        bugsFound: uniqueLogFps.length,
        seededCaught: seeded?.log_intake?.caught ? 1 : 0,
        fingerprints: uniqueLogFps,
      },
      {
        source: 'invariant_monkey',
        bugsFound: monkey.violations.length,
        seededCaught: seeded?.invariant_monkey?.caught ? 1 : 0,
        fingerprints: monkey.violations.map((v) => v.fingerprint),
      },
      {
        source: 'assumption_matrix',
        bugsFound: matrixResult.findings.length,
        seededCaught: seeded?.assumption_matrix?.caught ? 1 : 0,
        fingerprints: matrixResult.findings.map((f) => f.fingerprint),
      },
      {
        source: 'differential_runs',
        bugsFound: diffFindings.length,
        seededCaught: seeded?.differential_runs?.caught ? 1 : 0,
        fingerprints: diffFindings.map((d) => d.fingerprint),
      },
      {
        source: 'class_sweep',
        bugsFound: sweepResult.findings.length,
        seededCaught: seeded?.class_sweep?.caught ? 1 : 0,
        fingerprints: sweepResult.findings.map((f) => f.fingerprint),
      },
    ];
    for (const e of entries) appendUnknownBugLedger(ledgerPath, e);
  }

  const summary = summarizeUnknownBugsSources(readUnknownBugLedger(ledgerPath));
  return {
    logIntake: { events: logEvents.length, uniqueCauses: uniqueLogFps.length },
    invariantMonkey: {
      seed: monkey.seed,
      steps: monkey.steps,
      violations: monkey.violations.length,
    },
    assumptionMatrix: {
      totalCases: matrixResult.totalCases,
      findings: matrixResult.findings.length,
    },
    differentialRuns: { compared: diffRuns.map((r) => r.label), diffs: diffFindings.length },
    classSweep: { rulesChecked: sweepResult.rulesChecked, findings: sweepResult.findings.length },
    seeded,
    summary,
  };
}

async function main() {
  const { values } = parseArgs({
    options: {
      'repo-root': { type: 'string', default: process.cwd() },
      ledger: { type: 'string', default: DEFAULT_LEDGER_PATH },
      seed: { type: 'string', default: '18501' },
      'seed-check': { type: 'boolean', default: false },
      'no-record': { type: 'boolean', default: false },
      json: { type: 'boolean', default: false },
    },
    strict: false,
  });

  const out = await runUnattendedSuite({
    repoRoot: resolve(values['repo-root']),
    ledgerPath: resolve(values.ledger),
    seed: Number(values.seed) || 18501,
    recordLedger: !values['no-record'],
    includeSeedCheck: Boolean(values['seed-check']),
  });

  if (values.json) {
    console.log(JSON.stringify(out, null, 2));
  } else {
    console.log(
      `[unknown-bugs] log_intake=${out.logIntake.uniqueCauses} monkey=${out.invariantMonkey.violations} matrix=${out.assumptionMatrix.findings}/${out.assumptionMatrix.totalCases} diff=${out.differentialRuns.diffs} sweep=${out.classSweep.findings}`,
    );
  }
}

if (
  process.argv[1] &&
  existsSync(process.argv[1]) &&
  realpathSync(process.argv[1]) === realpathSync(new URL(import.meta.url).pathname)
) {
  main().catch((err) => {
    console.error(err);
    process.exit(1);
  });
}
