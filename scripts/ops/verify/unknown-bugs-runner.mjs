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
  summarizeUnknownBugsSources,
  UNKNOWN_BUG_SOURCES,
} from './unknown-bugs-sources.mjs';
import {
  runRealAssumptionMatrix,
  runRealDifferentialRuns,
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

export function evaluateSuiteExitCode(out) {
  if (!out) return 1;
  if (Array.isArray(out.executionErrors) && out.executionErrors.length > 0) return 1;
  if (out.assumptionMatrix?.executed && out.assumptionMatrix.totalCases === 0) return 1;
  if ((out.assumptionMatrix?.findings ?? 0) > 0) return 1;
  return 0;
}

export async function runUnattendedSuite({
  repoRoot = process.cwd(),
  ledgerPath = DEFAULT_LEDGER_PATH,
  onlySource = null,
  includeHostLogs = true,
  recordLedger = true,
  includeSeedCheck = false,
  deps = {},
} = {}) {
  const startStack = deps.startEphemeralVerifyStack ?? startEphemeralVerifyStack;
  const runMatrix = deps.runRealAssumptionMatrix ?? runRealAssumptionMatrix;
  const runDiffs = deps.runRealDifferentialRuns ?? runRealDifferentialRuns;
  const runSweep = deps.runClassSweep ?? runClassSweep;
  const home = homedir();
  const sinceMs = Date.now() - 24 * 60 * 60 * 1000;
  const shouldRun = (name) => !onlySource || onlySource === name;

  const needsStack =
    shouldRun('log_intake') || shouldRun('assumption_matrix') || shouldRun('differential_runs');

  let logEvents = [];
  let uniqueLogFps = [];
  let matrixResult = { totalCases: 0, findings: [], realVerifyStack: false };
  let diffRuns = [];
  let diffFindings = [];
  let sweepResult = { rulesChecked: 0, findings: [] };
  const executionErrors = [];

  let stack = null;
  try {
    if (needsStack) {
      stack = await startStack({ repoRoot });
    }

    if (shouldRun('assumption_matrix') && stack) {
      try {
        matrixResult = await runMatrix({ stack });
      } catch (err) {
        const message = err instanceof Error ? err.message : String(err);
        executionErrors.push(`assumption_matrix: ${message}`);
        matrixResult = {
          totalCases: 0,
          realVerifyStack: false,
          findings: [
            {
              fingerprint: 'assumption-matrix-execution-error',
              source: 'assumption_matrix',
              error: message,
            },
          ],
        };
      }
      if (matrixResult.totalCases <= 0 && executionErrors.length === 0) {
        const message = 'assumption_matrix executed 0 cases';
        executionErrors.push(message);
        matrixResult = {
          ...matrixResult,
          findings: [
            ...(matrixResult.findings ?? []),
            {
              fingerprint: 'assumption-matrix-zero-cases',
              source: 'assumption_matrix',
              error: message,
            },
          ],
        };
      }
    }

    if (shouldRun('differential_runs') && stack) {
      try {
        const diffRes = await runDiffs({ repoRoot, stack });
        diffRuns = diffRes.runs;
        diffFindings = diffRes.diffs;
        for (const run of diffRuns) {
          if (run.exitCode !== 0 || run.status !== 'completed') {
            executionErrors.push(`differential_runs[${run.label}]: ${run.payload}`);
          }
        }
      } catch (err) {
        const message = err instanceof Error ? err.message : String(err);
        executionErrors.push(`differential_runs: ${message}`);
      }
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
    sweepResult = runSweep({ repoRoot });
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
    ok: executionErrors.length === 0 && matrixResult.findings.length === 0,
    executionErrors,
    logIntake: {
      events: logEvents.length,
      uniqueCauses: uniqueLogFps.length,
      samples: logEvents.slice(0, 5).map((e) => ({ level: e.level, message: e.message })),
    },
    assumptionMatrix: {
      executed: shouldRun('assumption_matrix'),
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
    onlySource,
    includeHostLogs: !values['no-host-logs'],
    recordLedger: !values['no-record'],
    includeSeedCheck: Boolean(values['seed-check']),
  });

  if (values.json) {
    console.log(JSON.stringify(out, null, 2));
  } else {
    console.log(
      `[unknown-bugs] log_intake=${out.logIntake.uniqueCauses} matrix=${out.assumptionMatrix.findings}/${out.assumptionMatrix.totalCases} diff=${out.differentialRuns.diffs} sweep=${out.classSweep.findings} errors=${out.executionErrors.length}`,
    );
  }
  if (evaluateSuiteExitCode(out) !== 0) {
    if (out.executionErrors.length > 0) {
      console.error(`[unknown-bugs] execution errors: ${out.executionErrors.join(' | ')}`);
    }
    process.exitCode = 1;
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
