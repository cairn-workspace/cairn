#!/usr/bin/env node
import { execFileSync } from 'node:child_process';
import { existsSync, realpathSync } from 'node:fs';
import { basename, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const DEFAULT_ROOT = resolve(import.meta.dirname, '../..');
const DEFAULT_MIN_ALLOWLISTS = 1;
const ALLOWLIST_SUFFIX = '-allowlist.json';
const ZERO_SHA_RE = /^0+$/;
const EXCEPTION_TRAILER_RE = /^[ \t]*allowlist-exception[ \t]*:[ \t]*\S+/im;
const SCRIPT_TEST_RE = /\.(?:test|spec)\.[cm]?[jt]sx?$/;

export function isAllowlistFile(filePath) {
  const normalized = filePath.replaceAll('\\', '/');
  const base = basename(normalized);
  return base.endsWith(ALLOWLIST_SUFFIX) && base.length > ALLOWLIST_SUFFIX.length;
}

export function isProtectedCodeFile(filePath) {
  const normalized = filePath.replaceAll('\\', '/');
  if (isAllowlistFile(normalized)) {
    return false;
  }
  if (normalized.startsWith('docs/') || normalized.toLowerCase().endsWith('.md')) {
    return false;
  }
  if (
    normalized.startsWith('apps/') ||
    normalized.startsWith('packages/') ||
    normalized.startsWith('eval/') ||
    normalized.startsWith('integration/')
  ) {
    return true;
  }
  if (normalized.startsWith('scripts/')) {
    return !SCRIPT_TEST_RE.test(normalized);
  }
  return false;
}

export function hasAllowlistException(commitMessage) {
  return EXCEPTION_TRAILER_RE.test(commitMessage);
}

function resolveDefaultBase(env = process.env) {
  const prepushBase = (env.PREPUSH_BASE_SHA ?? '').trim();
  if (prepushBase.length > 0 && !ZERO_SHA_RE.test(prepushBase)) {
    return { explicit: true, ref: prepushBase };
  }
  return { explicit: false, ref: 'origin/main' };
}

function runGit(rootDir, args) {
  return execFileSync('git', args, {
    cwd: rootDir,
    encoding: 'utf8',
    maxBuffer: 64 * 1024 * 1024,
    stdio: ['ignore', 'pipe', 'pipe'],
  });
}

function splitNullPaths(output) {
  return output
    .split('\0')
    .filter(Boolean)
    .map((entry) => entry.replaceAll('\\', '/'));
}

export function parseArgs(argv, env = process.env) {
  let rootDir = DEFAULT_ROOT;
  const defBase = resolveDefaultBase(env);
  let baseRef = defBase.ref;
  let explicitBase = defBase.explicit;
  let minAllowlists = DEFAULT_MIN_ALLOWLISTS;
  let staged = false;

  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === '--root') {
      const val = argv[i + 1];
      if (!val) {
        throw new Error('Missing value for --root');
      }
      rootDir = resolve(val);
      i += 1;
    } else if (arg === '--base') {
      const val = argv[i + 1];
      if (!val) {
        throw new Error('Missing value for --base');
      }
      baseRef = val;
      explicitBase = true;
      i += 1;
    } else if (arg === '--min-allowlists') {
      const val = argv[i + 1];
      const parsed = Number.parseInt(val ?? '', 10);
      if (!val || Number.isNaN(parsed) || parsed < 0) {
        throw new Error(`Invalid --min-allowlists value: ${val ?? ''}`);
      }
      minAllowlists = parsed;
      i += 1;
    } else if (arg === '--staged') {
      staged = true;
    } else {
      throw new Error(`Unknown argument: ${arg}`);
    }
  }

  return { baseRef, explicitBase, minAllowlists, rootDir, staged };
}

export function runAllowlistCommitGate({
  rootDir = DEFAULT_ROOT,
  baseRef = 'origin/main',
  explicitBase = false,
  minAllowlists = DEFAULT_MIN_ALLOWLISTS,
  staged = false,
  env = process.env,
  log = (msg) => console.log(msg),
  error = (msg) => console.error(msg),
} = {}) {
  const trackedFiles = splitNullPaths(runGit(rootDir, ['ls-files', '-z']));
  const trackedAllowlists = trackedFiles.filter(isAllowlistFile);
  const allowlistCount = trackedAllowlists.length;

  if (allowlistCount < minAllowlists) {
    log(
      `[allowlist-commit-gate] scanned 0 commit(s) across ${allowlistCount} tracked allowlist file(s) (min ${minAllowlists})`,
    );
    error(
      `[allowlist-commit-gate] FAIL: only found ${allowlistCount} tracked allowlist file(s) (expected >= ${minAllowlists})`,
    );
    return { allowlistCount, exitCode: 2, scannedCommits: 0 };
  }

  if (staged) {
    const stagedFiles = splitNullPaths(runGit(rootDir, ['diff', '--cached', '--name-only', '-z']));
    log(
      `[allowlist-commit-gate] scanned 1 commit(s) across ${allowlistCount} tracked allowlist file(s) (min ${minAllowlists})`,
    );

    const allowlists = stagedFiles.filter(isAllowlistFile);
    const codeFiles = stagedFiles.filter(isProtectedCodeFile);
    const envException = (env.ALLOWLIST_EXCEPTION ?? '').trim();

    if (allowlists.length > 0 && codeFiles.length > 0 && envException.length === 0) {
      error(
        [
          '[allowlist-commit-gate] FAIL: staged changes mix *-allowlist.json with source/code files:',
          `  allowlist files: ${allowlists.join(', ')}`,
          `  code files: ${codeFiles.join(', ')}`,
          '  Split allowlist edits into a separate commit or set ALLOWLIST_EXCEPTION="<reason>".',
        ].join('\n'),
      );
      return { allowlistCount, exitCode: 1, scannedCommits: 1 };
    }

    return { allowlistCount, exitCode: 0, scannedCommits: 1 };
  }

  let ancestor;
  try {
    ancestor = runGit(rootDir, ['merge-base', baseRef, 'HEAD']).trim();
  } catch (err) {
    if (!explicitBase) {
      try {
        ancestor = runGit(rootDir, ['rev-parse', 'HEAD^']).trim();
      } catch {
        ancestor = runGit(rootDir, ['rev-parse', 'HEAD']).trim();
      }
    } else {
      const message = err instanceof Error ? err.message : String(err);
      log(
        `[allowlist-commit-gate] scanned 0 commit(s) across ${allowlistCount} tracked allowlist file(s) (min ${minAllowlists})`,
      );
      error(
        `[allowlist-commit-gate] FAIL: unable to resolve merge-base with "${baseRef}": ${message}`,
      );
      return { allowlistCount, exitCode: 2, scannedCommits: 0 };
    }
  }

  const revListRaw = runGit(rootDir, ['rev-list', '--reverse', `${ancestor}..HEAD`]).trim();
  const commits = revListRaw.length > 0 ? revListRaw.split('\n') : [];

  log(
    `[allowlist-commit-gate] scanned ${commits.length} commit(s) across ${allowlistCount} tracked allowlist file(s) (min ${minAllowlists})`,
  );

  const violations = [];
  for (const sha of commits) {
    const changedFiles = splitNullPaths(
      runGit(rootDir, ['diff-tree', '--root', '--no-commit-id', '--name-only', '-r', '-z', sha]),
    );
    const allowlists = changedFiles.filter(isAllowlistFile);
    const codeFiles = changedFiles.filter(isProtectedCodeFile);

    if (allowlists.length > 0 && codeFiles.length > 0) {
      const message = runGit(rootDir, ['log', '-1', '--format=%B', sha]);
      if (!hasAllowlistException(message)) {
        const subject = message.split('\n')[0]?.trim() ?? '';
        violations.push({ allowlists, codeFiles, sha, subject });
      }
    }
  }

  if (violations.length > 0) {
    const lines = [
      '[allowlist-commit-gate] FAIL: *-allowlist.json modified in the same commit as source/code files without Allowlist-Exception:',
    ];
    for (const v of violations) {
      lines.push(`  - commit ${v.sha.slice(0, 12)} (${v.subject}):`);
      lines.push(`      allowlist files: ${v.allowlists.join(', ')}`);
      lines.push(`      code files: ${v.codeFiles.join(', ')}`);
    }
    lines.push(
      '  Split allowlist changes into a dedicated commit, or document an explicit trailer: "Allowlist-Exception: <explanation>".',
    );
    error(lines.join('\n'));
    return {
      allowlistCount,
      exitCode: 1,
      scannedCommits: commits.length,
      violations,
    };
  }

  return { allowlistCount, exitCode: 0, scannedCommits: commits.length };
}

function cli(argv) {
  try {
    const options = parseArgs(argv);
    return runAllowlistCommitGate(options).exitCode;
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    console.error(`[allowlist-commit-gate] FAIL: ${message}`);
    return 2;
  }
}

function isExecutedDirectly() {
  const entry = process.argv[1];
  if (!entry || !existsSync(entry)) {
    return false;
  }
  return realpathSync(resolve(entry)) === realpathSync(fileURLToPath(import.meta.url));
}

if (isExecutedDirectly()) {
  process.exitCode = cli(process.argv.slice(2));
}
