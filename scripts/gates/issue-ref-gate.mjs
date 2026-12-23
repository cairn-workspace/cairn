#!/usr/bin/env node
import { execFileSync } from 'node:child_process';
import { realpathSync } from 'node:fs';
import { resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const DEFAULT_ROOT = resolve(import.meta.dirname, '../..');
const ZERO_SHA_RE = /^0+$/;
const ISSUE_REF_RE = /(?:^|[\s([/:]|[a-z0-9_.-])#[1-9]\d*\b/i;
const RELEASE_OR_DEPS_SUBJECT_RE =
  /^(?:chore|build)\((?:release|deps|deps-dev)\):|^docs(?:\([^)]+\))?:/i;
const DOCS_PATH_RE = /(?:^|\/)(?:docs|site)\/|\.mdx?$|^CHANGELOG/i;
const TEST_PATH_RE = /(?:^|\/)(?:test|tests|__tests__)\/|\.(?:test|spec)\.[cm]?[jt]sx?$/i;

function runGit(rootDir, args) {
  return execFileSync('git', args, {
    cwd: rootDir,
    encoding: 'utf8',
    maxBuffer: 16 * 1024 * 1024,
    stdio: ['ignore', 'pipe', 'pipe'],
  });
}

export function hasIssueReference(texts) {
  return texts.some((text) => typeof text === 'string' && ISSUE_REF_RE.test(text));
}

export function isExemptPath(filePath) {
  const normalized = filePath.replaceAll('\\', '/');
  return DOCS_PATH_RE.test(normalized) || TEST_PATH_RE.test(normalized);
}

export function isExemptFromIssueRef({ changedFiles = [], commitMessages = [], title = '' } = {}) {
  const subjects = [title, ...commitMessages.map((msg) => msg.split('\n')[0] ?? '')]
    .map((s) => s.trim())
    .filter(Boolean);
  if (subjects.length > 0 && subjects.every((s) => RELEASE_OR_DEPS_SUBJECT_RE.test(s))) {
    return { exempt: true, reason: 'release/deps/docs commit prefix' };
  }
  if (changedFiles.length === 0) {
    return { exempt: true, reason: 'no changed files' };
  }
  if (changedFiles.every((filePath) => isExemptPath(filePath))) {
    return { exempt: true, reason: 'docs-only or test-only changes' };
  }
  return { exempt: false, reason: null };
}

export function evaluateIssueReference({
  changedFiles = [],
  commitMessages = [],
  title = '',
  body = '',
} = {}) {
  const exemption = isExemptFromIssueRef({ changedFiles, commitMessages, title });
  if (exemption.exempt) {
    return { ok: true, exempt: true, reason: exemption.reason };
  }
  if (hasIssueReference([title, body, ...commitMessages])) {
    return { ok: true, exempt: false, reason: 'issue reference found' };
  }
  return {
    ok: false,
    exempt: false,
    reason:
      'missing GitHub issue reference (#<number>) in PR title, PR body, or commit messages for non-exempt changes',
  };
}

export function parseArgs(argv, env = process.env) {
  let rootDir = DEFAULT_ROOT;
  const prepushBase = (env.PREPUSH_BASE_SHA ?? '').trim();
  let baseRef = prepushBase.length > 0 && !ZERO_SHA_RE.test(prepushBase) ? prepushBase : null;
  let mode = (env.ISSUE_REF_GATE_MODE ?? 'warn').trim().toLowerCase();
  let title = env.PR_TITLE ?? '';
  let body = env.PR_BODY ?? '';

  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === '--root') {
      rootDir = resolve(argv[++i] ?? '');
    } else if (arg === '--base') {
      baseRef = argv[++i] ?? null;
    } else if (arg === '--mode') {
      mode = (argv[++i] ?? '').trim().toLowerCase();
    } else if (arg === '--title') {
      title = argv[++i] ?? '';
    } else if (arg === '--body') {
      body = argv[++i] ?? '';
    } else {
      throw new Error(`Unknown argument: ${arg}`);
    }
  }

  if (mode !== 'warn' && mode !== 'enforce') {
    throw new Error(`Invalid --mode value: ${mode} (expected warn or enforce)`);
  }

  return { rootDir, baseRef, mode, title, body };
}

function resolveDiffRange(rootDir, baseRef) {
  if (baseRef) return `${baseRef}..HEAD`;
  try {
    runGit(rootDir, ['rev-parse', '--verify', 'origin/main']);
    return 'origin/main..HEAD';
  } catch {
    return 'HEAD~1..HEAD';
  }
}

export function runIssueRefGate({
  rootDir = DEFAULT_ROOT,
  baseRef = null,
  mode = 'warn',
  title = '',
  body = '',
  log = (msg) => console.log(msg),
  warn = (msg) => console.warn(msg),
  error = (msg) => console.error(msg),
} = {}) {
  const range = resolveDiffRange(rootDir, baseRef);
  let changedFiles = [];
  let commitMessages = [];
  try {
    changedFiles = runGit(rootDir, ['diff', '--name-only', '-z', range])
      .split('\0')
      .filter(Boolean);
    commitMessages = runGit(rootDir, ['log', '--format=%B%x1e', range])
      .split('\x1e')
      .map((entry) => entry.trim())
      .filter(Boolean);
  } catch {
    log(`[issue-ref-gate] skipped: unable to resolve git range ${range}`);
    return { code: 0, ok: true, mode };
  }

  const result = evaluateIssueReference({ changedFiles, commitMessages, title, body });
  if (result.ok) {
    log(
      `[issue-ref-gate] PASS (${result.exempt ? `exempt: ${result.reason}` : result.reason}; files=${changedFiles.length}, commits=${commitMessages.length})`,
    );
    return { code: 0, ok: true, mode, result };
  }

  const message = `[issue-ref-gate] ${mode === 'enforce' ? 'FAIL' : 'WARN'}: ${result.reason}`;
  if (mode === 'enforce') {
    error(message);
    return { code: 1, ok: false, mode, result };
  }
  warn(message);
  return { code: 0, ok: false, mode, result };
}

const isEntrypoint =
  process.argv[1] &&
  realpathSync(fileURLToPath(import.meta.url)) === realpathSync(resolve(process.argv[1]));

if (isEntrypoint) {
  const opts = parseArgs(process.argv.slice(2));
  const outcome = runIssueRefGate(opts);
  process.exit(outcome.code);
}
