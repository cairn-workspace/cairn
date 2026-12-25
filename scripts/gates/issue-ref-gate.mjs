#!/usr/bin/env node
import { execFileSync } from 'node:child_process';
import { realpathSync } from 'node:fs';
import { resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const DEFAULT_ROOT = resolve(import.meta.dirname, '../..');
const ZERO_SHA_RE = /^0+$/;
const ISSUE_REF_RE = /(?:^|[\s([/:]|[a-z0-9_.-])#[1-9]\d*\b/i;
const ISSUE_REF_GLOBAL_RE = /(?:^|[\s([/:]|[a-z0-9_.-])#([1-9]\d*)\b/gi;
const CLOSING_KEYWORD_RE =
  /\b(?:close[sd]?|fix(?:e[sd])?|resolve[sd]?)(?:\s*:\s*|\s+)(?:[a-z0-9_.-]+\/[a-z0-9_.-]+)?#([1-9]\d*)\b/gi;
const PARTIAL_ISSUE_TRAILER_RE = /^Partial-Issue:\s*#[1-9]\d*/im;
const REFS_ONLY_MARKER_RE = /\bRefs-Only\b/i;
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

export function extractIssueLinks(texts) {
  const closes = [];
  const closeSet = new Set();
  const refs = [];
  const refSet = new Set();

  for (const text of texts) {
    if (typeof text !== 'string' || text.length === 0) continue;
    for (const match of text.matchAll(CLOSING_KEYWORD_RE)) {
      const id = Number(match[1]);
      if (Number.isInteger(id) && id > 0 && !closeSet.has(id)) {
        closeSet.add(id);
        closes.push(id);
      }
    }
    for (const match of text.matchAll(ISSUE_REF_GLOBAL_RE)) {
      const id = Number(match[1]);
      if (Number.isInteger(id) && id > 0 && !refSet.has(id)) {
        refSet.add(id);
        refs.push(id);
      }
    }
  }

  return {
    closes,
    refsOnly: refs.filter((id) => !closeSet.has(id)),
  };
}

export function evaluateIssueClosingIntent({
  changedFiles = [],
  commitMessages = [],
  title = '',
  body = '',
  explicitCloses = [],
  allowRefsOnly = false,
} = {}) {
  const exemption = isExemptFromIssueRef({ changedFiles, commitMessages, title });
  if (exemption.exempt) {
    return { ok: true, status: 'exempt', closes: [], refsOnly: [], reason: exemption.reason };
  }

  const allTexts = [title, body, ...commitMessages];
  const extracted = extractIssueLinks(allTexts);
  const closeSet = new Set(extracted.closes);
  const closes = [...extracted.closes];
  for (const raw of explicitCloses) {
    const id = Number(raw);
    if (Number.isInteger(id) && id > 0 && !closeSet.has(id)) {
      closeSet.add(id);
      closes.push(id);
    }
  }
  const refsOnly = extracted.refsOnly.filter((id) => !closeSet.has(id));

  if (closes.length > 0) {
    return {
      ok: true,
      status: 'closes',
      closes,
      refsOnly,
      reason: 'closing issue reference found',
    };
  }

  if (refsOnly.length > 0) {
    const acknowledged =
      allowRefsOnly === true ||
      allTexts.some(
        (text) =>
          typeof text === 'string' &&
          (PARTIAL_ISSUE_TRAILER_RE.test(text) || REFS_ONLY_MARKER_RE.test(text)),
      );
    if (acknowledged) {
      return {
        ok: true,
        status: 'refs-only-acknowledged',
        closes: [],
        refsOnly,
        reason: 'refs-only change explicitly acknowledged',
      };
    }
    const list = refsOnly.map((id) => `#${id}`).join(', ');
    return {
      ok: false,
      status: 'refs-without-close',
      closes: [],
      refsOnly,
      reason: `commits only reference ${list} (Refs) and close no issue. Pass --closes <n> (or put "Closes #<n>" in a commit) if this finishes the issue, or pass --refs-only (or add a "Partial-Issue: #<n>" trailer) if intentionally keeping it open.`,
    };
  }

  return { ok: true, status: 'no-ref', closes: [], refsOnly: [], reason: 'no issue references' };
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
    if (!result.exempt) {
      const closingCheck = evaluateIssueClosingIntent({
        changedFiles,
        commitMessages,
        title,
        body,
      });
      if (closingCheck.status === 'refs-without-close') {
        warn(`[issue-ref-gate] WARN: ${closingCheck.reason}`);
      }
    }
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
