#!/usr/bin/env node
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { parseArgs } from 'node:util';

const MUTATABLE_SCOPE_RE = /^(?:apps\/(?:server|daemon)|packages\/shared)\/src\/.+\.ts$/;
const EXCLUDED_FILE_RE = /\.(?:test|spec|d)\.ts$/;

/**
 * Parse `git diff -U0` into Stryker `--mutate file:start-end` targets
 * restricted to changed server/daemon/shared TypeScript lines.
 */
export function parseChangedLineRanges(diffText) {
  const ranges = [];
  let currentFile = null;

  for (const line of String(diffText ?? '').split('\n')) {
    if (line.startsWith('+++ b/')) {
      const candidate = line.slice(6).trim();
      currentFile =
        MUTATABLE_SCOPE_RE.test(candidate) && !EXCLUDED_FILE_RE.test(candidate) ? candidate : null;
      continue;
    }
    if (!currentFile) continue;
    const hunk = /^@@ -\d+(?:,\d+)? \+(\d+)(?:,(\d+))? @@/.exec(line);
    if (!hunk) continue;
    const start = Number.parseInt(hunk[1], 10);
    const count = hunk[2] !== undefined ? Number.parseInt(hunk[2], 10) : 1;
    if (count <= 0) continue;
    const end = start + count - 1;
    ranges.push({ file: currentFile, start, end, spec: `${currentFile}:${start}-${end}` });
  }

  return ranges;
}

export function buildStrykerArgs(ranges, { incremental = true } = {}) {
  const mutateSpecs = ranges.map((r) => r.spec);
  return [
    'stryker',
    'run',
    '--mutate',
    mutateSpecs.join(','),
    ...(incremental ? ['--incremental'] : []),
  ];
}

export function evaluateMutationReport(report, { minScore = 60 } = {}) {
  const files = report?.files ?? {};
  let killed = 0;
  let survived = 0;
  let timeout = 0;
  let noCoverage = 0;
  const survivingMutants = [];

  for (const [filePath, fileReport] of Object.entries(files)) {
    const mutants = Array.isArray(fileReport?.mutants) ? fileReport.mutants : [];
    for (const m of mutants) {
      if (m.status === 'Killed') killed += 1;
      else if (m.status === 'Timeout') timeout += 1;
      else if (m.status === 'Survived') {
        survived += 1;
        survivingMutants.push({
          file: filePath,
          line: m.location?.start?.line ?? null,
          mutatorName: m.mutatorName ?? 'unknown',
          replacement: m.replacement ?? '',
        });
      } else if (m.status === 'NoCoverage') {
        noCoverage += 1;
        survivingMutants.push({
          file: filePath,
          line: m.location?.start?.line ?? null,
          mutatorName: m.mutatorName ?? 'NoCoverage',
          replacement: m.replacement ?? '',
        });
      }
    }
  }

  const detected = killed + timeout;
  const total = detected + survived + noCoverage;
  const score = total === 0 ? 100 : Number(((detected / total) * 100).toFixed(1));
  const ok = score >= minScore;

  return {
    ok,
    score,
    minScore,
    total,
    killed,
    timeout,
    survived,
    noCoverage,
    survivingMutants,
  };
}

export function calibrateFromRecentMerges(repoRoot, { limit = 30, base = 'HEAD' } = {}) {
  const raw = execFileSync(
    'git',
    ['log', base, '--no-merges', `-n`, String(limit * 4), '--format=%H\t%s'],
    { cwd: repoRoot, encoding: 'utf8' },
  );
  const samples = [];
  for (const line of raw.split('\n')) {
    if (samples.length >= limit) break;
    const [sha, ...rest] = line.trim().split('\t');
    if (!sha) continue;
    const diff = execFileSync('git', ['diff', '-U0', `${sha}~1`, sha], {
      cwd: repoRoot,
      encoding: 'utf8',
    });
    const ranges = parseChangedLineRanges(diff);
    if (ranges.length === 0) continue;
    const changedLines = ranges.reduce((acc, r) => acc + (r.end - r.start + 1), 0);
    samples.push({
      sha: sha.slice(0, 10),
      subject: rest.join('\t').trim(),
      files: new Set(ranges.map((r) => r.file)).size,
      changedLines,
    });
  }

  const sortedLines = samples.map((s) => s.changedLines).sort((a, b) => a - b);
  const p50Lines = sortedLines.length ? sortedLines[Math.floor(sortedLines.length / 2)] : 0;
  return {
    sampleCount: samples.length,
    p50ChangedLines: p50Lines,
    recommendedMinScore: 60,
    samples,
  };
}

export function runMutationGateCli(
  argv = process.argv.slice(2),
  { cwd = process.cwd(), logger = console } = {},
) {
  const { values } = parseArgs({
    args: argv,
    options: {
      base: { type: 'string', default: 'integration/local' },
      'min-score': { type: 'string', default: '60' },
      calibrate: { type: 'string' },
      'dry-run': { type: 'boolean', default: false },
      json: { type: 'boolean', default: false },
    },
    strict: true,
  });

  if (values.calibrate !== undefined) {
    const limit = Number.parseInt(values.calibrate, 10) || 30;
    const calibration = calibrateFromRecentMerges(cwd, { limit });
    logger.log(JSON.stringify(calibration, null, 2));
    return 0;
  }

  const minScore = Number.parseFloat(values['min-score']);
  const diffText = execFileSync('git', ['diff', '-U0', `${values.base}...HEAD`], {
    cwd,
    encoding: 'utf8',
  });
  const ranges = parseChangedLineRanges(diffText);

  if (ranges.length === 0) {
    const payload = { ok: true, skipped: true, reason: 'no server/daemon/shared TS lines changed' };
    logger.log(
      values.json ? JSON.stringify(payload, null, 2) : '[mutation-gate] SKIP (no TS diff)',
    );
    return 0;
  }

  const strykerArgs = buildStrykerArgs(ranges, { incremental: true });
  const hasStryker = fs.existsSync(path.join(cwd, 'node_modules/.bin/stryker'));

  if (values['dry-run'] || !hasStryker) {
    const payload = {
      ok: true,
      dryRun: values['dry-run'],
      strykerInstalled: hasStryker,
      ranges,
      command: `pnpm exec ${strykerArgs.join(' ')}`,
      minScore,
    };
    logger.log(
      values.json
        ? JSON.stringify(payload, null, 2)
        : `[mutation-gate] ${hasStryker ? 'DRY-RUN' : 'PLAN (stryker not installed)'}: ${ranges.length} range(s) -> ${payload.command}`,
    );
    return 0;
  }

  try {
    execFileSync('pnpm', ['exec', ...strykerArgs], { cwd, stdio: 'inherit' });
  } catch {
    // Report file still contains surviving mutants even if Stryker exited non-zero on threshold
  }
  const reportPath = path.join(cwd, '.cache/stryker-report.json');
  if (!fs.existsSync(reportPath)) {
    logger.error('[mutation-gate] FAIL: Stryker report missing');
    return 1;
  }
  const report = JSON.parse(fs.readFileSync(reportPath, 'utf8'));
  const result = evaluateMutationReport(report, { minScore });
  if (values.json) {
    logger.log(JSON.stringify(result, null, 2));
  } else {
    logger.log(
      `[mutation-gate] ${result.ok ? 'PASS' : 'FAIL'} score=${result.score}% (min ${result.minScore}%, killed=${result.killed}, survived=${result.survived})`,
    );
  }
  return result.ok ? 0 : 1;
}

const isDirectEntry =
  process.argv[1] && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href;

if (isDirectEntry) {
  try {
    process.exitCode = runMutationGateCli();
  } catch (error) {
    console.error(
      `[mutation-gate] ERROR: ${error instanceof Error ? error.message : String(error)}`,
    );
    process.exitCode = 1;
  }
}
