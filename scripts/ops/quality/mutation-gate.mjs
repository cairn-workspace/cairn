#!/usr/bin/env node
import { execFileSync, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { parseArgs } from 'node:util';

const MUTATABLE_SCOPE_RE = /^(?:apps\/(?:server|daemon)|packages\/shared)\/src\/.+\.ts$/;
const EXCLUDED_FILE_RE = /\.(?:test|spec|d)\.ts$/;
const MUTATABLE_DIFF_PATHS = ['apps/server/src', 'apps/daemon/src', 'packages/shared/src'];
const GIT_DIFF_MAX_BUFFER = 64 * 1024 * 1024;

const LINE_MUTATORS = [
  { name: 'EqualityOperator', pattern: /===/, replacement: '!==' },
  { name: 'EqualityOperator', pattern: /!==/, replacement: '===' },
  { name: 'LogicalOperator', pattern: /&&/, replacement: '||' },
  { name: 'LogicalOperator', pattern: /\|\|/, replacement: '&&' },
  { name: 'RelationalOperator', pattern: />=/, replacement: '>' },
  { name: 'RelationalOperator', pattern: /<=/, replacement: '<' },
  { name: 'BooleanLiteral', pattern: /\btrue\b/, replacement: 'false' },
  { name: 'BooleanLiteral', pattern: /\bfalse\b/, replacement: 'true' },
];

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

function stripStringsAndLineComment(line) {
  let out = '';
  let quote = null;
  for (let i = 0; i < line.length; i += 1) {
    const ch = line[i];
    const next = line[i + 1];
    if (quote) {
      if (ch === '\\') {
        i += 1;
        continue;
      }
      if (ch === quote) quote = null;
      continue;
    }
    if (ch === '/' && next === '/') break;
    if (ch === "'" || ch === '"' || ch === '`') {
      quote = ch;
      continue;
    }
    out += ch;
  }
  return out;
}

function delimiterDelta(code) {
  let brace = 0;
  let paren = 0;
  let bracket = 0;
  for (const ch of code) {
    if (ch === '{') brace += 1;
    else if (ch === '}') brace -= 1;
    else if (ch === '(') paren += 1;
    else if (ch === ')') paren -= 1;
    else if (ch === '[') bracket += 1;
    else if (ch === ']') bracket -= 1;
  }
  return { brace, paren, bracket };
}

export function findTypeOnlyLineNumbers(lines) {
  const typeLines = new Set();
  let mode = null;
  let braceDepth = 0;
  let parenDepth = 0;
  let bracketDepth = 0;
  let sawOpenBrace = false;
  let awaitingTypeRhs = false;

  for (let i = 0; i < lines.length; i += 1) {
    const lineNum = i + 1;
    const trimmed = lines[i].trim();
    const code = stripStringsAndLineComment(trimmed);

    if (mode === null) {
      if (/^(?:export\s+)?interface\b/.test(code)) {
        mode = 'interface';
        braceDepth = 0;
        parenDepth = 0;
        bracketDepth = 0;
        sawOpenBrace = false;
      } else if (/^(?:export\s+)?type\s+[A-Za-z_$]/.test(code)) {
        mode = 'type';
        braceDepth = 0;
        parenDepth = 0;
        bracketDepth = 0;
        sawOpenBrace = false;
        awaitingTypeRhs = false;
      } else {
        continue;
      }
    } else if (
      mode === 'type' &&
      !awaitingTypeRhs &&
      braceDepth === 0 &&
      parenDepth === 0 &&
      bracketDepth === 0 &&
      trimmed !== '' &&
      !trimmed.startsWith('//') &&
      !trimmed.startsWith('/*') &&
      !trimmed.startsWith('*') &&
      !/^[|&?:=,>)}\]<]/.test(code)
    ) {
      mode = null;
      i -= 1;
      continue;
    }

    typeLines.add(lineNum);
    const delta = delimiterDelta(code);
    if (code.includes('{')) sawOpenBrace = true;
    braceDepth = Math.max(0, braceDepth + delta.brace);
    parenDepth = Math.max(0, parenDepth + delta.paren);
    bracketDepth = Math.max(0, bracketDepth + delta.bracket);

    const balanced = braceDepth === 0 && parenDepth === 0 && bracketDepth === 0;
    if (mode === 'interface' && sawOpenBrace && balanced) {
      mode = null;
    } else if (mode === 'type' && balanced && code.trimEnd().endsWith(';')) {
      mode = null;
      awaitingTypeRhs = false;
    } else if (
      mode === 'type' &&
      trimmed !== '' &&
      !trimmed.startsWith('//') &&
      !trimmed.startsWith('/*') &&
      !trimmed.startsWith('*')
    ) {
      awaitingTypeRhs = /[=|&?:,(\[<]$/.test(code.trimEnd());
    }
  }

  return typeLines;
}

export function generateMutantsForRanges(repoRoot, ranges, { maxMutants = 20 } = {}) {
  const mutants = [];
  for (const range of ranges) {
    const absPath = path.resolve(repoRoot, range.file);
    if (!fs.existsSync(absPath)) continue;
    const lines = fs.readFileSync(absPath, 'utf8').split('\n');
    const typeOnlyLines = findTypeOnlyLineNumbers(lines);
    for (let lineNum = range.start; lineNum <= Math.min(range.end, lines.length); lineNum += 1) {
      if (typeOnlyLines.has(lineNum)) continue;
      const originalLine = lines[lineNum - 1];
      const trimmed = originalLine.trim();
      if (
        trimmed === '' ||
        trimmed.startsWith('//') ||
        trimmed.startsWith('*') ||
        trimmed.startsWith('/*') ||
        trimmed.startsWith('import ') ||
        trimmed.startsWith('export type ') ||
        trimmed.startsWith('export interface ') ||
        trimmed.startsWith('type ') ||
        trimmed.startsWith('interface ')
      ) {
        continue;
      }
      for (const mut of LINE_MUTATORS) {
        if (!mut.pattern.test(originalLine)) continue;
        const mutatedLine = originalLine.replace(mut.pattern, mut.replacement);
        if (mutatedLine === originalLine) continue;
        mutants.push({
          file: range.file,
          absPath,
          line: lineNum,
          mutatorName: mut.name,
          originalLine,
          mutatedLine,
          replacement: mut.replacement,
        });
        if (mutants.length >= maxMutants) return mutants;
        break;
      }
    }
  }
  return mutants;
}

const GENERIC_PARENT_DIRS = new Set([
  'src',
  'services',
  'routes',
  'lib',
  'protocol',
  'records',
  'runtime',
  'oar',
  'tasks',
  'coordinator',
  'machines',
  'integrations',
  'conversations',
  'memory',
  'providers',
  'schedules',
  'system',
  'desktop',
  'browser',
  'backend',
  'node',
  'client-host',
  'i18n',
  'components',
  'api',
  'store',
  'ui',
  'board',
  'detail',
  'overlay',
  'resources',
  'pages',
  'hooks',
  'utils',
]);

function listTestFiles(testDir, pkgRoot) {
  const out = [];
  const stack = [testDir];
  while (stack.length > 0) {
    const dir = stack.pop();
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
      const full = path.join(dir, entry.name);
      if (entry.isDirectory()) {
        stack.push(full);
      } else if (entry.isFile() && /\.(?:test|spec)\.[cm]?[jt]sx?$/.test(entry.name)) {
        out.push({
          name: entry.name,
          full,
          rel: path.relative(pkgRoot, full).replaceAll('\\', '/'),
        });
      }
    }
  }
  out.sort((a, b) => a.rel.localeCompare(b.rel));
  return out;
}

function resolveImporters(srcAbs, srcDir) {
  const stem = srcAbs.replace(/\.ts$/, '');
  const importerCandidates = new Set([srcAbs, stem]);
  const importers = new Set([stem]);
  const stack = [srcDir];
  const srcFiles = [];
  while (stack.length > 0) {
    const dir = stack.pop();
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
      const full = path.join(dir, entry.name);
      if (entry.isDirectory()) stack.push(full);
      else if (entry.isFile() && /\.(?:[cm]?ts|tsx)$/.test(entry.name)) srcFiles.push(full);
    }
  }
  const importRe = /(?:from|import)\s*['"](\.[^'"]+)['"]/g;
  const reverse = new Map();
  for (const file of srcFiles) {
    const content = fs.readFileSync(file, 'utf8');
    const dir = path.dirname(file);
    for (const m of content.matchAll(importRe)) {
      const resolved = path.resolve(dir, m[1]).replace(/\.(?:[cm]?js|[cm]?ts|tsx)$/, '');
      let list = reverse.get(resolved);
      if (!list) {
        list = [];
        reverse.set(resolved, list);
      }
      list.push(file.replace(/\.(?:[cm]?ts|tsx)$/, ''));
    }
  }
  const direct = reverse.get(stem) ?? [];
  for (const parent of direct) {
    importers.add(parent);
    if (importerCandidates.size < 20) importerCandidates.add(parent);
  }
  return importers;
}

function longestSharedHyphenPrefix(baseName) {
  const parts = baseName.split('-');
  if (parts.length < 2) return null;
  if (parts.length >= 3) return parts.slice(0, 2).join('-');
  return parts[0];
}

export function findCandidateTestsForFile(repoRoot, relFile) {
  const pkgMatch = /^(apps\/[^/]+|packages\/[^/]+)\/src\/(.+)\.ts$/.exec(relFile);
  if (!pkgMatch) return null;
  const pkgDir = pkgMatch[1];
  const relUnderSrc = pkgMatch[2];
  const baseName = path.basename(relUnderSrc);
  const pkgRoot = path.join(repoRoot, pkgDir);
  const testDir = path.join(pkgRoot, 'test');
  if (!fs.existsSync(testDir)) return null;

  const testFiles = listTestFiles(testDir, pkgRoot);
  const matches = [];
  const seen = new Set();
  const push = (rel) => {
    if (seen.has(rel)) return;
    seen.add(rel);
    matches.push(rel);
  };

  for (const t of testFiles) {
    if (t.name.includes(baseName)) push(t.rel);
  }

  if (matches.length === 0) {
    const parentDir = path.basename(path.dirname(relUnderSrc));
    if (parentDir !== '.' && parentDir !== '' && !GENERIC_PARENT_DIRS.has(parentDir)) {
      for (const t of testFiles) {
        if (t.name.includes(parentDir)) push(t.rel);
      }
    }
  }

  if (matches.length === 0) {
    const srcAbs = path.join(repoRoot, relFile);
    const srcDir = path.join(pkgRoot, 'src');
    if (fs.existsSync(srcAbs) && fs.existsSync(srcDir)) {
      const targetStems = resolveImporters(srcAbs, srcDir);
      const importRe = /(?:from|import)\s*['"](\.[^'"]+)['"]/g;
      for (const t of testFiles) {
        const content = fs.readFileSync(t.full, 'utf8');
        const dir = path.dirname(t.full);
        for (const m of content.matchAll(importRe)) {
          const resolved = path.resolve(dir, m[1]).replace(/\.(?:[cm]?js|[cm]?ts|tsx)$/, '');
          if (targetStems.has(resolved)) {
            push(t.rel);
            break;
          }
        }
      }
    }
  }

  if (matches.length === 0) {
    const srcAbs = path.join(repoRoot, relFile);
    const srcDir = path.join(pkgRoot, 'src');
    const prefix = longestSharedHyphenPrefix(baseName);
    if (prefix && prefix.length >= 5 && fs.existsSync(srcAbs) && fs.existsSync(srcDir)) {
      const targetStems = resolveImporters(srcAbs, srcDir);
      for (const stem of targetStems) {
        const stemBase = path.basename(stem);
        if (stemBase === baseName) continue;
        if (!stemBase.startsWith(prefix)) continue;
        for (const t of testFiles) {
          if (t.name.includes(stemBase)) push(t.rel);
        }
      }
    }
  }

  const escaped = baseName.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  const exactRe = new RegExp(`^${escaped}\\.(?:test|spec)\\.[cm]?[jt]sx?$`);
  matches.sort((a, b) => {
    const aExact = exactRe.test(path.basename(a)) ? 0 : 1;
    const bExact = exactRe.test(path.basename(b)) ? 0 : 1;
    if (aExact !== bExact) return aExact - bExact;
    return a.localeCompare(b);
  });
  return { pkgDir, tests: matches.slice(0, 3) };
}

const PGID_SUPERVISOR_SCRIPT = `
const { spawn } = require('node:child_process');
const cfg = JSON.parse(process.argv[1]);
const child = spawn(cfg.cmd, cfg.args, { cwd: cfg.cwd, stdio: 'ignore', detached: true });
let finished = false;
const killGroup = () => {
  if (child.pid > 0) {
    try { process.kill(-child.pid, 'SIGKILL'); } catch {}
  }
};
const timer = cfg.timeoutMs > 0
  ? setTimeout(() => {
      if (finished) return;
      finished = true;
      killGroup();
      process.exit(124);
    }, cfg.timeoutMs)
  : null;
child.on('error', () => {
  if (finished) return;
  finished = true;
  if (timer) clearTimeout(timer);
  killGroup();
  process.exit(127);
});
child.on('exit', (code) => {
  if (finished) return;
  finished = true;
  if (timer) clearTimeout(timer);
  killGroup();
  process.exit(code ?? 1);
});
`.trim();

export function appendMaxOldSpace(nodeOptions, limitMb = 2048) {
  const existing = String(nodeOptions ?? '').trim();
  if (/--max-old-space-size(?:=|\s+)\d+/.test(existing)) return existing;
  const flag = `--max-old-space-size=${limitMb}`;
  return existing ? `${flag} ${existing}` : flag;
}

export function runCommandInProcessGroupSync(
  cmd,
  args,
  { cwd, timeoutMs = 45_000, env = process.env } = {},
) {
  const mergedEnv = {
    ...env,
    NODE_OPTIONS: appendMaxOldSpace(env.NODE_OPTIONS, 2048),
  };
  const res = spawnSync(
    process.execPath,
    ['-e', PGID_SUPERVISOR_SCRIPT, JSON.stringify({ cmd, args, cwd, timeoutMs })],
    {
      cwd,
      encoding: 'utf8',
      env: mergedEnv,
      timeout: timeoutMs > 0 ? timeoutMs + 5000 : undefined,
    },
  );
  const timedOut = res.status === 124 || res.error?.code === 'ETIMEDOUT';
  return {
    status: res.status ?? (timedOut ? 124 : 1),
    timedOut,
    stdout: res.stdout ?? '',
    stderr: res.stderr ?? '',
    error: res.error,
  };
}

export function mutationFailureReasons(result) {
  return (result?.untestedSources ?? []).map(
    ({ file, baseName }) => `no test file name contains "${baseName}" (${file})`,
  );
}

export function runBuiltinDiffMutator(
  repoRoot,
  ranges,
  { minScore = 60, maxMutants = 15, testCmd = null, timeoutMs = 45_000 } = {},
) {
  const mutants = generateMutantsForRanges(repoRoot, ranges, { maxMutants });
  const filesReport = {};
  const untestedSources = new Map();

  for (const m of mutants) {
    if (!filesReport[m.file]) filesReport[m.file] = { mutants: [] };
    const origContent = fs.readFileSync(m.absPath, 'utf8');
    const lines = origContent.split('\n');
    lines[m.line - 1] = m.mutatedLine;
    const mutatedContent = lines.join('\n');

    let status = 'NoCoverage';
    try {
      fs.writeFileSync(m.absPath, mutatedContent, 'utf8');
      const runEnv = {
        ...process.env,
        TMPDIR: process.env.TMPDIR || path.join(os.homedir(), '.cache', 'ctl'),
      };
      if (testCmd) {
        const res = runCommandInProcessGroupSync('bash', ['-c', testCmd], {
          cwd: repoRoot,
          timeoutMs,
          env: runEnv,
        });
        if (res.timedOut) status = 'Timeout';
        else status = res.status === 0 ? 'Survived' : 'Killed';
      } else {
        const found = findCandidateTestsForFile(repoRoot, m.file);
        if (found === null || found.tests.length === 0) {
          untestedSources.set(m.file, path.basename(m.file).replace(/\.ts$/, ''));
        }
        if (found && found.tests.length > 0) {
          const res = runCommandInProcessGroupSync(
            'pnpm',
            ['--dir', found.pkgDir, 'exec', 'vitest', 'run', ...found.tests],
            {
              cwd: repoRoot,
              timeoutMs,
              env: runEnv,
            },
          );
          if (res.timedOut) status = 'Timeout';
          else status = res.status === 0 ? 'Survived' : 'Killed';
        } else {
          status = 'NoCoverage';
        }
      }
    } finally {
      fs.writeFileSync(m.absPath, origContent, 'utf8');
    }

    filesReport[m.file].mutants.push({
      status,
      mutatorName: m.mutatorName,
      replacement: m.replacement,
      location: { start: { line: m.line } },
    });
  }

  const report = { engine: 'builtin-diff-mutator', files: filesReport };
  const evaluation = evaluateMutationReport(report, { minScore });
  return {
    report,
    evaluation: {
      ...evaluation,
      engine: 'builtin-diff-mutator',
      untestedSources: [...untestedSources].map(([file, baseName]) => ({ file, baseName })),
    },
  };
}

export function calibrateFromRecentMerges(repoRoot, { limit = 30, base = 'HEAD' } = {}) {
  const raw = execFileSync(
    'git',
    ['log', base, '--no-merges', '-n', String(limit * 4), '--format=%H\t%s'],
    { cwd: repoRoot, encoding: 'utf8' },
  );
  const samples = [];
  for (const line of raw.split('\n')) {
    if (samples.length >= limit) break;
    const [sha, ...rest] = line.trim().split('\t');
    if (!sha) continue;
    const diff = execFileSync(
      'git',
      ['diff', '-U0', `${sha}~1`, sha, '--', ...MUTATABLE_DIFF_PATHS],
      {
        cwd: repoRoot,
        encoding: 'utf8',
        maxBuffer: GIT_DIFF_MAX_BUFFER,
      },
    );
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
      base: { type: 'string', default: 'origin/main' },
      'min-score': { type: 'string', default: '60' },
      'max-mutants': { type: 'string', default: '15' },
      'test-cmd': { type: 'string' },
      'mutation-report': { type: 'string' },
      'report-out': { type: 'string' },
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
  const maxMutants = Number.parseInt(values['max-mutants'], 10) || 15;

  if (values['mutation-report']) {
    const reportPath = path.resolve(cwd, values['mutation-report']);
    if (!fs.existsSync(reportPath)) {
      logger.error(`[mutation-gate] FAIL: report not found at ${reportPath}`);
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

  const diffText = execFileSync(
    'git',
    ['diff', '-U0', `${values.base}...HEAD`, '--', ...MUTATABLE_DIFF_PATHS],
    {
      cwd,
      encoding: 'utf8',
      maxBuffer: GIT_DIFF_MAX_BUFFER,
    },
  );
  const ranges = parseChangedLineRanges(diffText);

  if (ranges.length === 0) {
    const payload = {
      ok: true,
      skipped: true,
      score: 100,
      minScore,
      total: 0,
      killed: 0,
      survived: 0,
      reason: 'no server/daemon/shared TS lines changed',
    };
    logger.log(
      values.json ? JSON.stringify(payload, null, 2) : '[mutation-gate] SKIP (no TS diff)',
    );
    return 0;
  }

  const strykerArgs = buildStrykerArgs(ranges, { incremental: true });
  const hasStryker = fs.existsSync(path.join(cwd, 'node_modules/.bin/stryker'));

  if (values['dry-run']) {
    const payload = {
      ok: true,
      dryRun: true,
      strykerInstalled: hasStryker,
      ranges,
      command: hasStryker ? `pnpm exec ${strykerArgs.join(' ')}` : 'builtin-diff-mutator',
      minScore,
    };
    logger.log(
      values.json
        ? JSON.stringify(payload, null, 2)
        : `[mutation-gate] DRY-RUN: ${ranges.length} range(s) -> ${payload.command}`,
    );
    return 0;
  }

  let result;
  let reportToPersist;
  if (hasStryker) {
    try {
      execFileSync('pnpm', ['exec', ...strykerArgs], {
        cwd,
        stdio: 'inherit',
        env: { ...process.env, NODE_OPTIONS: appendMaxOldSpace(process.env.NODE_OPTIONS, 2048) },
      });
    } catch {
      void 0;
    }
    const reportPath = path.join(cwd, '.cache/stryker-report.json');
    if (!fs.existsSync(reportPath)) {
      logger.error('[mutation-gate] FAIL: Stryker report missing');
      return 1;
    }
    reportToPersist = JSON.parse(fs.readFileSync(reportPath, 'utf8'));
    result = { ...evaluateMutationReport(reportToPersist, { minScore }), engine: 'stryker' };
  } else {
    const builtin = runBuiltinDiffMutator(cwd, ranges, {
      minScore,
      maxMutants,
      testCmd: values['test-cmd'] ?? null,
    });
    reportToPersist = builtin.report;
    result = builtin.evaluation;
  }

  const outPath = path.resolve(cwd, values['report-out'] || '.cache/mutation-report.json');
  fs.mkdirSync(path.dirname(outPath), { recursive: true });
  fs.writeFileSync(
    outPath,
    `${JSON.stringify({ ...reportToPersist, summary: result }, null, 2)}\n`,
    'utf8',
  );

  if (values.json) {
    logger.log(JSON.stringify(result, null, 2));
  } else {
    logger.log(
      `[mutation-gate] ${result.ok ? 'PASS' : 'FAIL'} (${result.engine}) score=${result.score}% (min ${result.minScore}%, killed=${result.killed}, survived=${result.survived}, noCoverage=${result.noCoverage})`,
    );
    if (!result.ok) {
      for (const reason of mutationFailureReasons(result)) logger.log(`[mutation-gate] ${reason}`);
    }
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
