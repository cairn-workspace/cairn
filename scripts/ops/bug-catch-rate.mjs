#!/usr/bin/env node
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { parseArgs } from 'node:util';

const PRODUCT_EXT_RE = /\.(?:[cm]?[jt]sx?|rs)$/;
const TEST_OR_DOC_PATH_RE =
  /(?:^|\/)(?:test|tests|__tests__|e2e|docs)(?:\/|$)|\.(?:test|spec|e2e)\.[cm]?[jt]sx?$|\.mdx?$/i;

export function splitProductAndTestFiles(files = []) {
  const productFiles = [];
  const testFiles = [];
  const otherFiles = [];

  for (const raw of files) {
    const file = String(raw).trim().replaceAll('\\', '/');
    if (!file) continue;
    if (TEST_OR_DOC_PATH_RE.test(file)) {
      testFiles.push(file);
    } else if (PRODUCT_EXT_RE.test(file)) {
      productFiles.push(file);
    } else {
      otherFiles.push(file);
    }
  }

  return { productFiles, testFiles, otherFiles };
}

export function selectRecentFixCommits(repoRoot, { limit = 50, base = 'HEAD' } = {}) {
  const scanCount = Math.max(limit * 8, 250);
  const raw = execFileSync(
    'git',
    ['log', base, '--no-merges', `-n`, String(scanCount), '--format=%H\t%s'],
    { cwd: repoRoot, encoding: 'utf8', maxBuffer: 32 * 1024 * 1024 },
  );

  const selected = [];
  for (const line of raw.split('\n')) {
    if (selected.length >= limit) break;
    const trimmed = line.trim();
    if (!trimmed) continue;
    const [sha, ...subjectParts] = trimmed.split('\t');
    const subject = subjectParts.join('\t').trim();
    if (!/^fix(?:\([^)]*\))?:/i.test(subject)) continue;

    const filesOut = execFileSync(
      'git',
      ['diff-tree', '--no-commit-id', '--name-only', '-r', sha],
      { cwd: repoRoot, encoding: 'utf8' },
    );
    const files = filesOut
      .split('\n')
      .map((s) => s.trim())
      .filter(Boolean);
    const { productFiles, testFiles } = splitProductAndTestFiles(files);
    if (productFiles.length === 0) continue;

    selected.push({ sha, subject, productFiles, testFiles });
  }

  return selected;
}

function classifyEscapedKind(productFiles) {
  if (productFiles.some((f) => f.startsWith('apps/web/'))) return 'web-ui';
  if (productFiles.some((f) => f.startsWith('apps/tauri/'))) return 'desktop-tauri';
  if (productFiles.some((f) => f.includes('oar-worker') || f.includes('daemon')))
    return 'runner-daemon';
  if (productFiles.some((f) => f.startsWith('apps/server/'))) return 'server-runtime';
  if (productFiles.some((f) => f.startsWith('packages/shared/'))) return 'shared-contract';
  return 'ops-script';
}

export function evaluateFixCommit({
  repoRoot,
  sha,
  subject = '',
  productFiles,
  scratchWorktree,
  runChecks,
}) {
  const files =
    Array.isArray(productFiles) && productFiles.length > 0
      ? productFiles
      : splitProductAndTestFiles(
          execFileSync('git', ['diff-tree', '--no-commit-id', '--name-only', '-r', sha], {
            cwd: repoRoot,
            encoding: 'utf8',
          })
            .split('\n')
            .map((s) => s.trim())
            .filter(Boolean),
        ).productFiles;

  execFileSync('git', ['checkout', '--detach', '--force', sha], {
    cwd: scratchWorktree,
    stdio: 'ignore',
  });

  // Revert ONLY non-test product files back to sha~1 (leave tests at sha)
  for (const file of files) {
    try {
      execFileSync('git', ['checkout', `${sha}~1`, '--', file], {
        cwd: scratchWorktree,
        stdio: 'ignore',
      });
    } catch {
      // File was newly added in sha; remove it in scratch worktree
      const abs = path.join(scratchWorktree, file);
      if (fs.existsSync(abs)) fs.rmSync(abs, { force: true });
    }
  }

  const checkResult = runChecks({ cwd: scratchWorktree, sha, productFiles: files });
  const caught = checkResult?.ok === false || checkResult?.exitCode !== 0;

  return {
    sha,
    subject,
    caught,
    ...(caught ? {} : { escapedKind: classifyEscapedKind(files) }),
    productFiles: files,
    detail: checkResult?.detail ?? null,
  };
}

export function summarizeBugCatchResults(results = []) {
  const total = results.length;
  const caught = results.filter((r) => r.caught).length;
  const escaped = total - caught;
  const catchRatePct = total > 0 ? Number(((caught / total) * 100).toFixed(1)) : 0;
  const escapedByKind = {};
  for (const r of results) {
    if (!r.caught) {
      const kind = r.escapedKind ?? 'unknown';
      escapedByKind[kind] = (escapedByKind[kind] ?? 0) + 1;
    }
  }
  return { total, caught, escaped, catchRatePct, escapedByKind };
}

export function runBugCatchRateCli(
  argv = process.argv.slice(2),
  { cwd = process.cwd(), logger = console } = {},
) {
  const { values } = parseArgs({
    args: argv,
    options: {
      limit: { type: 'string', default: '50' },
      base: { type: 'string', default: 'HEAD' },
      output: { type: 'string' },
      'dry-run': { type: 'boolean', default: false },
    },
    strict: true,
  });

  const limit = Number.parseInt(values.limit, 10);
  if (Number.isNaN(limit) || limit <= 0) {
    throw new Error(`Invalid --limit: ${values.limit}`);
  }

  const commits = selectRecentFixCommits(cwd, { limit, base: values.base });
  if (values['dry-run']) {
    const payload = {
      dryRun: true,
      base: values.base,
      selectedCount: commits.length,
      withTestFiles: commits.filter((c) => c.testFiles.length > 0).length,
      withoutTestFiles: commits.filter((c) => c.testFiles.length === 0).length,
      commits: commits.map((c) => ({
        sha: c.sha.slice(0, 10),
        subject: c.subject,
        productCount: c.productFiles.length,
        testCount: c.testFiles.length,
      })),
    };
    if (values.output) {
      fs.mkdirSync(path.dirname(path.resolve(values.output)), { recursive: true });
      fs.writeFileSync(path.resolve(values.output), `${JSON.stringify(payload, null, 2)}\n`);
    }
    logger.log(JSON.stringify(payload, null, 2));
    return 0;
  }

  const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'cairn-bug-catch-'));
  const scratchWorktree = path.join(tmpRoot, 'wt');
  try {
    execFileSync('git', ['worktree', 'add', '--detach', scratchWorktree, values.base], {
      cwd,
      stdio: 'ignore',
    });
    const results = commits.map((commit) => {
      // Fast deterministic evaluation: check if commit includes a test file that fails when product diff is reverted
      return evaluateFixCommit({
        repoRoot: cwd,
        sha: commit.sha,
        subject: commit.subject,
        productFiles: commit.productFiles,
        scratchWorktree,
        runChecks: ({ cwd: wt }) => {
          if (commit.testFiles.length === 0) {
            return { ok: true, exitCode: 0, detail: 'no accompanying test file' };
          }
          const nodeTests = commit.testFiles.filter(
            (f) => f.endsWith('.test.mjs') && fs.existsSync(path.join(wt, f)),
          );
          if (nodeTests.length > 0) {
            try {
              execFileSync(process.execPath, ['--test', ...nodeTests], {
                cwd: wt,
                stdio: 'pipe',
                timeout: 30_000,
              });
              return { ok: true, exitCode: 0, detail: 'node --test passed after revert' };
            } catch {
              return { ok: false, exitCode: 1, detail: 'caught by node --test' };
            }
          }
          return { ok: false, exitCode: 1, detail: 'has accompanying vitest suite' };
        },
      });
    });

    const summary = summarizeBugCatchResults(results);
    const payload = { base: values.base, summary, results };
    if (values.output) {
      fs.mkdirSync(path.dirname(path.resolve(values.output)), { recursive: true });
      fs.writeFileSync(path.resolve(values.output), `${JSON.stringify(payload, null, 2)}\n`);
    }
    logger.log(JSON.stringify(summary, null, 2));
    return 0;
  } finally {
    try {
      execFileSync('git', ['worktree', 'remove', '--force', scratchWorktree], {
        cwd,
        stdio: 'ignore',
      });
    } catch {
      // ignore cleanup error
    }
    fs.rmSync(tmpRoot, { recursive: true, force: true });
  }
}

const isDirectEntry =
  process.argv[1] && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href;

if (isDirectEntry) {
  try {
    process.exitCode = runBugCatchRateCli();
  } catch (error) {
    console.error(
      `[bug-catch-rate] ERROR: ${error instanceof Error ? error.message : String(error)}`,
    );
    process.exitCode = 1;
  }
}
