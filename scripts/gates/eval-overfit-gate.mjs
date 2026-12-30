#!/usr/bin/env node
import { execFileSync } from 'node:child_process';
import { existsSync, readFileSync, realpathSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { isRelativeImportRelocationOnlyDiff } from '../lib/import-relocation-diff.mjs';

const DEFAULT_ROOT = resolve(import.meta.dirname, '../..');
const ZERO_SHA_RE = /^0+$/;
export const APPROVAL_LABEL = 'approved';

const PROD_CODE_RE = /^(?:apps|packages)\/[^/]+\/src\//;
const KEY_PROD_LEAK_RE =
  /^(?:apps\/server\/src\/(?:memory|services\/(?:memory|coordinator))\/|packages\/shared\/src\/prompts\/|apps\/server\/src\/prompts\/)/;
const TEST_FILE_RE = /\.test\.[cm]?[jt]sx?$/;

const BENCHMARK_DECOY_PATTERNS = [
  { label: 'qa mirror', re: /qa(?:\[\\s-\]\+|[\s-]+)mirror/i },
  { label: 'decoy', re: /\bdecoy\b/i },
  { label: 'shadow benchmark', re: /shadow(?:\[\\s-\]\+|[\s-]+)benchmark/i },
  { label: 'test fixture', re: /test(?:\[\\s-\]\+|[\s-]+)fixture/i },
  { label: 'using memory_search', re: /using(?:\\s\+|\s+)memory_search/i },
];

function normalizePath(filePath) {
  return filePath.replaceAll('\\', '/').replace(/^\.\//, '');
}

export function isProdCodePath(filePath) {
  return PROD_CODE_RE.test(normalizePath(filePath));
}

export function isEvalCodePath(filePath) {
  const norm = normalizePath(filePath);
  return norm.startsWith('eval/') && !norm.endsWith('.md');
}

export function isProtectedExamPath(filePath) {
  const norm = normalizePath(filePath);
  if (!norm.startsWith('eval/suites/') && !norm.startsWith('eval/harness/')) return false;
  if (norm.endsWith('.md') || TEST_FILE_RE.test(norm)) return false;
  return true;
}

export function isKeyProdLeakPath(filePath) {
  const norm = normalizePath(filePath);
  return KEY_PROD_LEAK_RE.test(norm) && !TEST_FILE_RE.test(norm);
}

export function scanTextForBenchmarkLeaks(filePath, content) {
  if (typeof content !== 'string' || content.length === 0) return [];
  const norm = normalizePath(filePath);
  const leaks = [];
  const lines = content.split(/\r?\n/);
  for (let i = 0; i < lines.length; i += 1) {
    const lineText = lines[i] ?? '';
    for (const { label, re } of BENCHMARK_DECOY_PATTERNS) {
      if (re.test(lineText)) {
        leaks.push({ filePath: norm, line: i + 1, match: label });
      }
    }
  }
  return leaks;
}

export function evaluateEvalOverfit({
  changedFiles = [],
  labels = [],
  eventName = 'pull_request',
  readText = () => null,
  diffForFile = () => null,
} = {}) {
  const normalized = changedFiles.map(normalizePath);
  const keyProdFiles = normalized.filter(isKeyProdLeakPath);
  const leaks = [];
  for (const file of keyProdFiles) {
    const content = readText(file);
    if (typeof content === 'string') {
      leaks.push(...scanTextForBenchmarkLeaks(file, content));
    }
  }
  if (leaks.length > 0) {
    const summary = leaks.map((l) => `${l.filePath}:${l.line} (${l.match})`).join(', ');
    return {
      ok: false,
      leaks,
      needsApproval: false,
      mixedProdAndEval: false,
      examFiles: [],
      reason: `benchmark decoy vocabulary found in production source: ${summary}`,
    };
  }

  if (eventName === 'merge_group') {
    return {
      ok: true,
      leaks: [],
      needsApproval: false,
      mixedProdAndEval: false,
      examFiles: [],
      reason: 'merge_group: no benchmark leaks; label check enforced on pull_request',
    };
  }

  const exemptedEvalImports = [];
  const evalCodeFiles = [];
  for (const file of normalized.filter(isEvalCodePath)) {
    let diff = null;
    try {
      diff = diffForFile(file);
    } catch {}
    if (typeof diff === 'string' && isRelativeImportRelocationOnlyDiff(diff)) {
      exemptedEvalImports.push(file);
      continue;
    }
    evalCodeFiles.push(file);
  }
  const exemptSet = new Set(exemptedEvalImports);
  const prodCodeFiles = normalized.filter(isProdCodePath);
  const examFiles = normalized.filter((f) => isProtectedExamPath(f) && !exemptSet.has(f));
  const mixedProdAndEval = prodCodeFiles.length > 0 && evalCodeFiles.length > 0;
  const touchesExam = examFiles.length > 0;

  if ((mixedProdAndEval || touchesExam) && !labels.includes(APPROVAL_LABEL)) {
    const parts = [];
    if (mixedProdAndEval) {
      parts.push(
        `mixes production code (${prodCodeFiles.length}) and eval/ (${evalCodeFiles.length})`,
      );
    }
    if (touchesExam) {
      parts.push(`modifies protected exam files (${examFiles.join(', ')})`);
    }
    return {
      ok: false,
      leaks: [],
      needsApproval: true,
      mixedProdAndEval,
      examFiles,
      exemptedEvalImports,
      reason: `PR ${parts.join(' and ')}; the owner must add the "${APPROVAL_LABEL}" label or separate production fixes from eval/ edits`,
    };
  }

  return {
    ok: true,
    leaks: [],
    needsApproval: false,
    mixedProdAndEval,
    examFiles,
    exemptedEvalImports,
    reason:
      mixedProdAndEval || touchesExam
        ? `label "${APPROVAL_LABEL}" present`
        : exemptedEvalImports.length > 0
          ? `relative-import-relocation exempt: ${exemptedEvalImports.join(', ')}`
          : 'no overfitting or mixed prod/eval changes detected',
  };
}

function fetchLabelsViaGh({ repo, prNumber }) {
  return execFileSync(
    'gh',
    ['api', '--paginate', `repos/${repo}/issues/${prNumber}/labels`, '--jq', '.[].name'],
    { encoding: 'utf8', maxBuffer: 16 * 1024 * 1024, stdio: ['ignore', 'pipe', 'pipe'] },
  )
    .split('\n')
    .filter(Boolean);
}

function changedFilesOf(rootDir, baseRef) {
  const range = baseRef ? `${baseRef}...HEAD` : 'origin/main...HEAD';
  return execFileSync('git', ['diff', '--name-only', '--no-renames', '-z', range], {
    cwd: rootDir,
    encoding: 'utf8',
    maxBuffer: 16 * 1024 * 1024,
    stdio: ['ignore', 'pipe', 'pipe'],
  })
    .split('\0')
    .filter(Boolean);
}

export function runEvalOverfitGate({
  rootDir = DEFAULT_ROOT,
  baseRef = null,
  eventName = '',
  repo = '',
  prNumber = '',
  fetchLabels = fetchLabelsViaGh,
  log = (msg) => console.log(msg),
  error = (msg) => console.error(msg),
} = {}) {
  let changedFiles;
  try {
    changedFiles = changedFilesOf(rootDir, baseRef);
  } catch (err) {
    error(`[eval-overfit-gate] FAIL: unable to list changed files: ${err.message}`);
    return { code: 2, ok: false };
  }

  const normalized = changedFiles.map(normalizePath);
  const relevant = normalized.some((f) => isEvalCodePath(f) || isKeyProdLeakPath(f));
  if (!relevant) {
    log(
      `[eval-overfit-gate] SKIP (no eval/ or key prod files changed; files=${changedFiles.length})`,
    );
    return { code: 0, ok: true };
  }

  const readText = (relPath) => {
    const abs = join(rootDir, relPath);
    if (!existsSync(abs)) return null;
    return readFileSync(abs, 'utf8');
  };
  const range = baseRef ? `${baseRef}...HEAD` : 'origin/main...HEAD';
  const diffForFile = (relPath) =>
    execFileSync('git', ['diff', '-U0', range, '--', relPath], {
      cwd: rootDir,
      encoding: 'utf8',
      maxBuffer: 16 * 1024 * 1024,
      stdio: ['ignore', 'pipe', 'pipe'],
    });

  const precheck = evaluateEvalOverfit({
    changedFiles: normalized,
    labels: [],
    eventName,
    readText,
    diffForFile,
  });
  if (precheck.leaks.length > 0) {
    error(`[eval-overfit-gate] FAIL: ${precheck.reason}`);
    return { code: 1, ok: false, result: precheck };
  }
  if (!precheck.needsApproval) {
    log(`[eval-overfit-gate] PASS (${precheck.reason}; files=${changedFiles.length})`);
    return { code: 0, ok: true, result: precheck };
  }

  if (!repo || !prNumber) {
    error(
      '[eval-overfit-gate] FAIL: eval/exam approval required but no pull request is known (set GITHUB_REPOSITORY and PR_NUMBER)',
    );
    return { code: 2, ok: false };
  }
  let labels;
  try {
    labels = fetchLabels({ repo, prNumber });
  } catch (err) {
    error(`[eval-overfit-gate] FAIL: unable to read labels of ${repo}#${prNumber}: ${err.message}`);
    return { code: 2, ok: false };
  }

  const result = evaluateEvalOverfit({
    changedFiles: normalized,
    labels,
    eventName,
    readText,
    diffForFile,
  });
  if (result.ok) {
    log(`[eval-overfit-gate] PASS (${result.reason}; files=${changedFiles.length})`);
    return { code: 0, ok: true, result };
  }
  error(
    `[eval-overfit-gate] FAIL: ${result.reason} (see docs/ops/eval-playbook.md; re-run \`node scripts/gates/eval-overfit-gate.mjs\`)`,
  );
  return { code: 1, ok: false, result };
}

const isEntrypoint =
  process.argv[1] &&
  realpathSync(fileURLToPath(import.meta.url)) === realpathSync(resolve(process.argv[1]));

if (isEntrypoint) {
  const base = (process.env.PREPUSH_BASE_SHA ?? '').trim();
  const outcome = runEvalOverfitGate({
    baseRef: base.length > 0 && !ZERO_SHA_RE.test(base) ? base : null,
    eventName: (process.env.GITHUB_EVENT_NAME ?? '').trim(),
    repo: (process.env.GITHUB_REPOSITORY ?? '').trim(),
    prNumber: (process.env.PR_NUMBER ?? '').trim(),
  });
  process.exit(outcome.code);
}
