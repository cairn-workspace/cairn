#!/usr/bin/env node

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
  UNKNOWN_BUG_SOURCES,
} from './unknown-bugs-sources.mjs';
import {
  runRealAssumptionMatrix,
  runRealDifferentialRuns,
  runRealPlaywrightMonkey,
  startEphemeralVerifyStack,
} from './unknown-bugs-verify-harness.mjs';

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
        viewportWidth: 800,
        scrollWidth: step === 3 ? 840 : 800,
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
        payload: 'ok: /Users/alice/Code/path.ts',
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
      "export const BAD_PATH = '/Users/alice/secret/file.txt';\n",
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
  steps = Number(process.env.CAIRN_MONKEY_STEPS || 12),
  onlySource = null,
  includeHostLogs = true,
  recordLedger = true,
  includeSeedCheck = false,
} = {}) {
  const home = homedir();
  const sinceMs = Date.now() - 24 * 60 * 60 * 1000;
  const shouldRun = (name) => !onlySource || onlySource === name;

  const needsStack =
    shouldRun('log_intake') ||
    shouldRun('invariant_monkey') ||
    shouldRun('assumption_matrix') ||
    shouldRun('differential_runs');
  const needsWeb = shouldRun('invariant_monkey');

  let logEvents = [];
  let uniqueLogFps = [];
  let monkey = { seed, steps, violations: [], realBrowser: false };
  let matrixResult = { totalCases: 0, findings: [], realVerifyStack: false };
  let diffRuns = [];
  let diffFindings = [];
  let sweepResult = { rulesChecked: 0, findings: [] };

  let stack = null;
  try {
    if (needsStack) {
      stack = await startEphemeralVerifyStack({ repoRoot, withWeb: needsWeb });
    }

    if (shouldRun('invariant_monkey') && stack) {
      monkey = await runRealPlaywrightMonkey({ repoRoot, stack, seed, steps });
    }

    if (shouldRun('assumption_matrix') && stack) {
      matrixResult = await runRealAssumptionMatrix({ stack });
    }

    if (shouldRun('differential_runs') && stack) {
      const diffRes = await runRealDifferentialRuns({ repoRoot, stack });
      diffRuns = diffRes.runs;
      diffFindings = diffRes.diffs;
    }

    if (shouldRun('log_intake')) {
      const jsonlPaths = [
        ...(includeHostLogs
          ? [
              join(home, '.cairn/structured-errors.jsonl'),
              join(home, '.cairn-server/structured-errors.jsonl'),
            ]
          : []),
        ...(stack ? [stack.structuredErrorLogPath] : []),
      ];
      const rawPaths = includeHostLogs ? [join(home, '.cairn/daemon.log')] : [];
      logEvents = parseStructuredLogEvents(jsonlPaths, rawPaths, { sinceMs });
      uniqueLogFps = [...new Set(logEvents.map((e) => e.fingerprint))];
    }
  } finally {
    if (stack) await stack.stop();
  }

  if (shouldRun('class_sweep')) {
    sweepResult = runClassSweep({ repoRoot });
  }

  const seeded = includeSeedCheck ? await runSeededVerification(repoRoot) : null;

  if (recordLedger) {
    const entries = [
      ...(shouldRun('log_intake')
        ? [
            {
              source: 'log_intake',
              bugsFound: uniqueLogFps.length,
              seededCaught: seeded?.log_intake?.caught ? 1 : 0,
              fingerprints: uniqueLogFps,
            },
          ]
        : []),
      ...(shouldRun('invariant_monkey')
        ? [
            {
              source: 'invariant_monkey',
              bugsFound: monkey.violations.length,
              seededCaught: seeded?.invariant_monkey?.caught ? 1 : 0,
              fingerprints: monkey.violations.map((v) => v.fingerprint),
            },
          ]
        : []),
      ...(shouldRun('assumption_matrix')
        ? [
            {
              source: 'assumption_matrix',
              bugsFound: matrixResult.findings.length,
              seededCaught: seeded?.assumption_matrix?.caught ? 1 : 0,
              fingerprints: matrixResult.findings.map((f) => f.fingerprint),
            },
          ]
        : []),
      ...(shouldRun('differential_runs')
        ? [
            {
              source: 'differential_runs',
              bugsFound: diffFindings.length,
              seededCaught: seeded?.differential_runs?.caught ? 1 : 0,
              fingerprints: diffFindings.map((d) => d.fingerprint),
            },
          ]
        : []),
      ...(shouldRun('class_sweep')
        ? [
            {
              source: 'class_sweep',
              bugsFound: sweepResult.findings.length,
              seededCaught: seeded?.class_sweep?.caught ? 1 : 0,
              fingerprints: sweepResult.findings.map((f) => f.fingerprint),
            },
          ]
        : []),
    ];
    for (const e of entries) appendUnknownBugLedger(ledgerPath, e);
  }

  const summary = summarizeUnknownBugsSources(readUnknownBugLedger(ledgerPath));
  return {
    logIntake: {
      events: logEvents.length,
      uniqueCauses: uniqueLogFps.length,
      samples: logEvents.slice(0, 5).map((e) => ({ level: e.level, message: e.message })),
    },
    invariantMonkey: {
      seed: monkey.seed,
      steps: monkey.steps,
      realBrowser: monkey.realBrowser,
      violations: monkey.violations.length,
      details: monkey.violations.slice(0, 5),
    },
    assumptionMatrix: {
      totalCases: matrixResult.totalCases,
      realVerifyStack: matrixResult.realVerifyStack,
      findings: matrixResult.findings.length,
      details: matrixResult.findings.slice(0, 5),
    },
    differentialRuns: {
      compared: diffRuns.map((r) => r.label),
      diffs: diffFindings.length,
      details: diffFindings.slice(0, 5),
    },
    classSweep: {
      rulesChecked: sweepResult.rulesChecked,
      findings: sweepResult.findings.length,
      details: sweepResult.findings.slice(0, 5),
    },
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
      steps: { type: 'string', default: '12' },
      source: { type: 'string' },
      'no-host-logs': { type: 'boolean', default: false },
      'seed-check': { type: 'boolean', default: false },
      'no-record': { type: 'boolean', default: false },
      json: { type: 'boolean', default: false },
    },
    strict: false,
  });

  const onlySource = values.source ? String(values.source) : null;
  if (onlySource && !UNKNOWN_BUG_SOURCES.includes(onlySource)) {
    throw new Error(
      `Unknown source "${onlySource}"; expected one of ${UNKNOWN_BUG_SOURCES.join(', ')}`,
    );
  }

  const out = await runUnattendedSuite({
    repoRoot: resolve(values['repo-root']),
    ledgerPath: resolve(values.ledger),
    seed: Number(values.seed) || 18501,
    steps: Number(values.steps) || 12,
    onlySource,
    includeHostLogs: !values['no-host-logs'],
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
