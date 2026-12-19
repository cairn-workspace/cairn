#!/usr/bin/env node
import { execFileSync } from 'node:child_process';
import path from 'node:path';
import { performance } from 'node:perf_hooks';
import { pathToFileURL } from 'node:url';
import { parseArgs } from 'node:util';

let defaultSimulateVirtualEightHours = null;
try {
  const simMod = await import('./coverage-fuzz-sim.mjs');
  defaultSimulateVirtualEightHours = simMod.simulateVirtualEightHours;
} catch (error) {
  if (error?.code !== 'ERR_MODULE_NOT_FOUND') {
    throw error;
  }
}

export const SIM_TRIGGER_PATTERNS = [
  { name: 'oar-worker', pattern: /(?:^|[/_.-])oar-worker(?:[/_.-]|$)/i },
  { name: 'oar-stream', pattern: /(?:^|[/_.-])oar-stream(?:[/_.-]|$)/i },
  { name: 'stream', pattern: /(?:^|[/_.-])streams?(?:[/_.-]|$)/i },
  { name: 'task', pattern: /(?:^|[/_.-])tasks?(?:[/_.-]|$)/i },
  { name: 'ship', pattern: /(?:^|[/_.-])ships?(?:[/_.-]|$)/i },
  { name: 'runner', pattern: /(?:^|[/_.-])runners?(?:[/_.-]|$)/i },
];

const NON_RUNTIME_DOC_PATTERN = /(?:^|\/)docs\/|\.mdx?$/i;

function normalizeRepoPath(filePath) {
  return String(filePath).trim().replaceAll('\\', '/').replace(/^\.\//, '');
}

export function shouldRunSimGate(changedFiles = []) {
  const matchedFiles = [];
  const seen = new Set();

  for (const rawFile of changedFiles) {
    const normalized = normalizeRepoPath(rawFile);
    if (!normalized || seen.has(normalized) || NON_RUNTIME_DOC_PATTERN.test(normalized)) {
      continue;
    }
    seen.add(normalized);

    const matched = SIM_TRIGGER_PATTERNS.some(({ pattern }) => pattern.test(normalized));
    if (matched) {
      matchedFiles.push(normalized);
    }
  }

  return {
    shouldRun: matchedFiles.length > 0,
    matchedFiles,
  };
}

export function buildSimReproCommand(seed) {
  return `node scripts/ops/quality/sim-gate.mjs --seed ${seed}`;
}

export function runSimGate({
  seedCount = 100,
  baseSeed = 17500,
  seeds,
  stopOnFirstFailure = false,
  simulateFn = defaultSimulateVirtualEightHours,
  logger = console,
  silent = false,
} = {}) {
  if (typeof simulateFn !== 'function') {
    throw new Error(
      'simulateVirtualEightHours is unavailable. Pass simulateFn or ensure scripts/ops/quality/coverage-fuzz-sim.mjs exports simulateVirtualEightHours.',
    );
  }

  const targetSeeds = Array.isArray(seeds)
    ? seeds
    : Array.from({ length: seedCount }, (_, index) => baseSeed + index);

  const startedAt = performance.now();
  const failures = [];
  let seedsRun = 0;

  for (const seed of targetSeeds) {
    seedsRun += 1;
    let outcome;
    let thrownError = null;

    try {
      outcome = simulateFn({ seed });
    } catch (error) {
      thrownError = error instanceof Error ? error.message : String(error);
    }

    const findings = Array.isArray(outcome?.findings) ? outcome.findings : [];
    const failed = thrownError !== null || outcome?.ok === false || findings.length > 0;

    if (failed) {
      const reproCommand = buildSimReproCommand(seed);
      const failure = {
        seed,
        findings: thrownError ? [...findings, thrownError] : findings,
        reproCommand,
      };
      failures.push(failure);

      if (!silent && logger?.error) {
        const detail =
          failure.findings.length > 0
            ? failure.findings.join('; ')
            : 'simulation returned ok=false';
        logger.error(`[sim-gate] FAIL seed=${seed}: ${detail}`);
        logger.error(`[sim-gate] Reproduce with: ${reproCommand}`);
      }

      if (stopOnFirstFailure) {
        break;
      }
    }
  }

  const durationMs = Number((performance.now() - startedAt).toFixed(2));
  const ok = failures.length === 0;

  if (!silent && ok && logger?.log) {
    logger.log(`[sim-gate] PASS (${seedsRun} seed(s) verified in ${durationMs} ms)`);
  }

  return {
    ok,
    seedsRun,
    baseSeed: targetSeeds[0] ?? baseSeed,
    durationMs,
    failures,
    reproCommands: failures.map((item) => item.reproCommand),
  };
}

export function resolveChangedFilesFromGit(baseRef, cwd = process.cwd()) {
  const candidates = baseRef
    ? [
        ['diff', '--name-only', `${baseRef}...HEAD`],
        ['diff', '--name-only', baseRef],
      ]
    : [['diff', '--name-only', 'HEAD']];

  for (const args of candidates) {
    try {
      const stdout = execFileSync('git', args, {
        cwd,
        encoding: 'utf8',
        stdio: ['ignore', 'pipe', 'ignore'],
      });
      return stdout
        .split('\n')
        .map((line) => line.trim())
        .filter(Boolean);
    } catch {
      // Try next diff strategy.
    }
  }

  throw new Error(`Unable to compute git diff against base ref "${baseRef ?? 'HEAD'}"`);
}

export function runSimGateCli(
  argv = process.argv.slice(2),
  { cwd = process.cwd(), logger = console } = {},
) {
  const { values } = parseArgs({
    args: argv,
    options: {
      base: { type: 'string' },
      seeds: { type: 'string' },
      seed: { type: 'string' },
      force: { type: 'boolean', default: false },
      json: { type: 'boolean', default: false },
      'fail-fast': { type: 'boolean', default: false },
      'base-seed': { type: 'string' },
    },
    strict: true,
  });

  const singleSeed = values.seed !== undefined ? Number.parseInt(values.seed, 10) : undefined;
  if (values.seed !== undefined && Number.isNaN(singleSeed)) {
    throw new Error(`Invalid --seed value: ${values.seed}`);
  }

  const seedCount = values.seeds !== undefined ? Number.parseInt(values.seeds, 10) : 100;
  if (Number.isNaN(seedCount) || seedCount <= 0) {
    throw new Error(`Invalid --seeds value: ${values.seeds}`);
  }

  const baseSeed =
    values['base-seed'] !== undefined ? Number.parseInt(values['base-seed'], 10) : 17500;
  if (Number.isNaN(baseSeed)) {
    throw new Error(`Invalid --base-seed value: ${values['base-seed']}`);
  }

  let matchedFiles = [];
  if (singleSeed === undefined && !values.force && values.base) {
    const changedFiles = resolveChangedFilesFromGit(values.base, cwd);
    const gateDecision = shouldRunSimGate(changedFiles);
    matchedFiles = gateDecision.matchedFiles;

    if (!gateDecision.shouldRun) {
      const skippedPayload = {
        ok: true,
        skipped: true,
        shouldRun: false,
        matchedFiles: [],
      };
      if (values.json) {
        logger.log(JSON.stringify(skippedPayload, null, 2));
      } else {
        logger.log(
          `[sim-gate] SKIP (no lifecycle/runtime trigger files touched vs ${values.base})`,
        );
      }
      return 0;
    }
  }

  const result = runSimGate({
    seedCount,
    baseSeed,
    seeds: singleSeed !== undefined ? [singleSeed] : undefined,
    stopOnFirstFailure: values['fail-fast'],
    logger,
    silent: values.json,
  });

  if (values.json) {
    logger.log(
      JSON.stringify(
        {
          ...result,
          skipped: false,
          matchedFiles,
        },
        null,
        2,
      ),
    );
  }

  return result.ok ? 0 : 1;
}

const isDirectEntry =
  process.argv[1] && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href;

if (isDirectEntry) {
  try {
    process.exitCode = runSimGateCli();
  } catch (error) {
    console.error(`[sim-gate] ERROR: ${error instanceof Error ? error.message : String(error)}`);
    process.exitCode = 1;
  }
}
