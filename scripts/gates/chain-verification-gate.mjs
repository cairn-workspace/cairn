#!/usr/bin/env node
import { execFileSync } from 'node:child_process';
import { readFileSync, realpathSync } from 'node:fs';
import { resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { fetchPullRequestTexts } from './pull-request-texts.mjs';

const REPO_ROOT = resolve(import.meta.dirname, '../..');
const DEFAULT_MATRIX_PATH = resolve(import.meta.dirname, 'chain-verification-matrix.json');
const ALL_ZEROS_RE = /^0+$/;
const NUL = String.fromCharCode(0);
const CORE_EVAL_MARKER_RE = /\[core-eval-3x3\]/i;
const EVAL_COVERED_BY_RE = /\[eval-covered-by:\s*([^\]]+?)\s*\]/i;
const REFACTOR_NON_REG_RE = /\[refactor-non-regression:\s*([^\]]+?)\s*\]/i;

function execGit(cwd, gitArgs) {
  return execFileSync('git', gitArgs, {
    cwd,
    encoding: 'utf8',
    maxBuffer: 16 * 1024 * 1024,
    stdio: ['ignore', 'pipe', 'pipe'],
  });
}

function normalizePath(rawPath) {
  return String(rawPath).replaceAll('\\', '/').replace(/^\.\//, '');
}

export function globToRegExp(glob) {
  let out = '^';
  for (let i = 0; i < glob.length; ) {
    const ch = glob[i];
    if (ch === '*') {
      if (glob[i + 1] === '*') {
        if (glob[i + 2] === '/') {
          out += '(?:.*/)?';
          i += 3;
        } else {
          out += '.*';
          i += 2;
        }
      } else {
        out += '[^/]*';
        i += 1;
      }
    } else if (ch === '?') {
      out += '[^/]';
      i += 1;
    } else {
      out += '\\^$.|+()[]{}'.includes(ch) ? `\\${ch}` : ch;
      i += 1;
    }
  }
  return new RegExp(`${out}$`);
}

export function loadChainMatrix(matrixPath = DEFAULT_MATRIX_PATH) {
  const raw = JSON.parse(readFileSync(matrixPath, 'utf8'));
  const defaultIgnore = (raw.defaultIgnorePaths ?? []).map(globToRegExp);
  const chains = (raw.chains ?? []).map((chain) => ({
    ...chain,
    pathRegexes: (chain.paths ?? []).map(globToRegExp),
    ignoreRegexes: [...defaultIgnore, ...(chain.ignorePaths ?? []).map(globToRegExp)],
  }));
  const policy = raw.coreEvalPolicy ?? {};
  return {
    schemaVersion: raw.schemaVersion ?? 1,
    docPointer: raw.docPointer ?? 'docs/ops/verification-3-layer.md',
    minRepeats: policy.minRepeats ?? 3,
    allowedModelRegexes: (policy.allowedModelPatterns ?? []).map((p) => new RegExp(p, 'i')),
    forbiddenModelRegexes: (policy.forbiddenModelPatterns ?? []).map((p) => new RegExp(p, 'i')),
    chains,
  };
}

export function matchChangedChains(changedFiles = [], matrix = loadChainMatrix()) {
  const normalized = changedFiles
    .filter((f) => typeof f === 'string' && f.length > 0)
    .map(normalizePath);
  const matched = [];
  for (const chain of matrix.chains) {
    const files = normalized.filter(
      (filePath) =>
        !chain.ignoreRegexes.some((re) => re.test(filePath)) &&
        chain.pathRegexes.some((re) => re.test(filePath)),
    );
    if (files.length > 0) matched.push({ chain, files });
  }
  return matched;
}

function extractBalancedJson(text, startIdx) {
  const braceStart = text.indexOf('{', startIdx);
  if (braceStart < 0) return null;
  let depth = 0;
  let inStr = false;
  let escaped = false;
  for (let i = braceStart; i < text.length; i += 1) {
    const ch = text[i];
    if (inStr) {
      if (escaped) escaped = false;
      else if (ch === '\\') escaped = true;
      else if (ch === '"') inStr = false;
      continue;
    }
    if (ch === '"') inStr = true;
    else if (ch === '{') depth += 1;
    else if (ch === '}') {
      depth -= 1;
      if (depth === 0) return text.slice(braceStart, i + 1);
    }
  }
  return null;
}

export function parseCoreEvalEvidence(texts = []) {
  for (const entry of texts) {
    if (typeof entry !== 'string' || entry.length === 0) continue;
    const match = CORE_EVAL_MARKER_RE.exec(entry);
    if (!match) continue;
    const jsonSlice = extractBalancedJson(entry, match.index + match[0].length);
    if (!jsonSlice) {
      return {
        ok: false,
        foundMarker: true,
        error: '[core-eval-3x3] marker found without JSON object',
      };
    }
    try {
      return { ok: true, foundMarker: true, data: JSON.parse(jsonSlice) };
    } catch (err) {
      return {
        ok: false,
        foundMarker: true,
        error: `[core-eval-3x3] invalid JSON: ${err.message}`,
      };
    }
  }
  return {
    ok: false,
    foundMarker: false,
    error: 'missing [core-eval-3x3] structured evidence block',
  };
}

function validateTrialStats(label, stats, minRepeats, problems) {
  if (!stats || typeof stats !== 'object') {
    problems.push(`${label} trial stats object is required`);
    return;
  }
  if (typeof stats.head !== 'string' || stats.head.trim().length === 0) {
    problems.push(`${label}.head must be a non-empty string`);
  }
  if (!Number.isInteger(stats.repeats) || stats.repeats < minRepeats) {
    problems.push(`${label}.repeats must satisfy repeats >= ${minRepeats}`);
  }
  if (!Number.isInteger(stats.total) || stats.total <= 0) {
    problems.push(`${label}.total must be a positive integer`);
  }
  if (
    !Number.isInteger(stats.pass) ||
    stats.pass < 0 ||
    (Number.isInteger(stats.total) && stats.pass > stats.total)
  ) {
    problems.push(`${label}.pass must be an integer between 0 and ${label}.total`);
  }
  if (stats.incomplete !== 0) problems.push(`${label}.incomplete must be 0`);
}

function isModelAllowed(model, matrix) {
  if (typeof model !== 'string' || model.trim().length === 0) return false;
  const trimmed = model.trim();
  if (matrix.forbiddenModelRegexes.some((re) => re.test(trimmed))) return false;
  return (
    matrix.allowedModelRegexes.length === 0 ||
    matrix.allowedModelRegexes.some((re) => re.test(trimmed))
  );
}

export function evaluateChainVerification({
  changedFiles = [],
  prBody = '',
  prComments = [],
  eventName = '',
  isDraft = false,
  matrix = loadChainMatrix(),
} = {}) {
  if (eventName === 'merge_group') {
    return { ok: true, skipped: true, matchedChains: [], reason: 'merge_group event is skipped' };
  }
  if (isDraft) {
    return { ok: true, skipped: true, matchedChains: [], reason: 'draft pull request is skipped' };
  }

  const matchedChains = matchChangedChains(changedFiles, matrix);
  const coreHit = matchedChains.find((entry) => entry.chain.requiresCoreEval3x3);
  if (!coreHit) {
    return {
      ok: true,
      skipped: false,
      matchedChains,
      reason:
        matchedChains.length > 0
          ? `matched non-core chains (${matchedChains.map((m) => m.chain.id).join(', ')})`
          : 'no matrix chains matched',
    };
  }

  const texts = [prBody, ...prComments];
  const parsed = parseCoreEvalEvidence(texts);
  if (!parsed.ok) {
    return {
      ok: false,
      skipped: false,
      matchedChains,
      reason: `chain "${coreHit.chain.id}" triggered by (${coreHit.files.join(', ')}): ${parsed.error}. Run \`${coreHit.chain.commandHint}\` (see ${matrix.docPointer} & scripts/gates/chain-verification-matrix.json).`,
    };
  }

  const data = parsed.data;
  const problems = [];
  if (typeof data.suite !== 'string' || data.suite.trim().length === 0) {
    problems.push('suite must be a non-empty string');
  }
  if (!isModelAllowed(data.model, matrix)) {
    problems.push(`model "${String(data.model ?? '')}" is not an allowlisted real CLI/free model`);
  }
  if (
    !Array.isArray(data.caseIds) ||
    data.caseIds.length === 0 ||
    !data.caseIds.every((id) => typeof id === 'string' && id.trim().length > 0)
  ) {
    problems.push('caseIds must be a non-empty array of case IDs');
  }
  const hasEvalFile = changedFiles.some((f) => normalizePath(f).startsWith('eval/'));
  const hasCoveredBy = texts.some((t) => typeof t === 'string' && EVAL_COVERED_BY_RE.test(t));
  if (!hasEvalFile && !hasCoveredBy) {
    problems.push('must add/update a case under eval/ or declare [eval-covered-by: <case-id>]');
  }
  validateTrialStats('before', data.before, matrix.minRepeats, problems);
  validateTrialStats('after', data.after, matrix.minRepeats, problems);

  const hasRefactorNonReg = texts.some((t) => typeof t === 'string' && REFACTOR_NON_REG_RE.test(t));
  if (Number.isInteger(data.before?.pass) && Number.isInteger(data.after?.pass)) {
    if (hasRefactorNonReg) {
      if (data.after.pass < data.before.pass) {
        problems.push('after.pass must be >= before.pass for [refactor-non-regression]');
      }
    } else if (data.after.pass <= data.before.pass) {
      problems.push(
        `expected measurable uplift (after.pass > before.pass), got before=${data.before.pass} after=${data.after.pass}; or document [refactor-non-regression: <reason>]`,
      );
    }
  }

  if (problems.length > 0) {
    return {
      ok: false,
      skipped: false,
      matchedChains,
      reason: `chain "${coreHit.chain.id}" triggered by (${coreHit.files.join(', ')}): ${problems.join('; ')}. Run \`${coreHit.chain.commandHint}\` (see ${matrix.docPointer} & scripts/gates/chain-verification-matrix.json).`,
    };
  }
  return {
    ok: true,
    skipped: false,
    matchedChains,
    reason: `core-eval-3x3 verified (${data.suite}, ${data.model}, ${data.before.pass}/${data.before.total} -> ${data.after.pass}/${data.after.total})`,
  };
}

function decodeComments(raw) {
  const trimmed = raw.trim();
  if (!trimmed) return [];
  if (trimmed.startsWith('[')) {
    try {
      const list = JSON.parse(trimmed);
      if (Array.isArray(list)) {
        return list
          .map((item) =>
            typeof item === 'string' ? item : typeof item?.body === 'string' ? item.body : '',
          )
          .filter(Boolean);
      }
    } catch {
      return [raw];
    }
  }
  return [raw];
}

function gitDiffRange(cwd, baseRef) {
  if (baseRef) return `${baseRef}...HEAD`;
  try {
    execGit(cwd, ['rev-parse', '--verify', 'origin/main']);
    return 'origin/main...HEAD';
  } catch {
    return 'HEAD~1...HEAD';
  }
}

export function parseArgs(argv, env = process.env) {
  const envBase = (env.PREPUSH_BASE_SHA ?? '').trim();
  const opts = {
    rootDir: REPO_ROOT,
    matrixPath: DEFAULT_MATRIX_PATH,
    baseRef: envBase && !ALL_ZEROS_RE.test(envBase) ? envBase : null,
    eventName: (env.GITHUB_EVENT_NAME ?? '').trim(),
    isDraft: (env.PR_DRAFT ?? '').trim().toLowerCase() === 'true',
    prBody: env.PR_BODY ?? '',
    prBodyFile: null,
    prCommentsFile: null,
    repo: (env.GITHUB_REPOSITORY ?? '').trim(),
    prNumber: (env.PR_NUMBER ?? '').trim(),
  };

  for (let i = 0; i < argv.length; i += 1) {
    const flag = argv[i];
    if (flag === '--root') opts.rootDir = resolve(argv[++i] ?? '');
    else if (flag === '--matrix') opts.matrixPath = resolve(argv[++i] ?? '');
    else if (flag === '--base') opts.baseRef = argv[++i] ?? null;
    else if (flag === '--event') opts.eventName = (argv[++i] ?? '').trim();
    else if (flag === '--draft') opts.isDraft = true;
    else if (flag === '--pr-body') opts.prBody = argv[++i] ?? '';
    else if (flag === '--pr-body-file') opts.prBodyFile = resolve(argv[++i] ?? '');
    else if (flag === '--pr-comments-file') opts.prCommentsFile = resolve(argv[++i] ?? '');
    else if (flag === '--repo') opts.repo = (argv[++i] ?? '').trim();
    else if (flag === '--pr-number') opts.prNumber = (argv[++i] ?? '').trim();
    else throw new Error(`Unknown argument: ${flag}`);
  }
  return opts;
}

export function runChainVerificationGate({
  rootDir = REPO_ROOT,
  matrixPath = DEFAULT_MATRIX_PATH,
  baseRef = null,
  eventName = '',
  isDraft = false,
  prBody = '',
  prBodyFile = null,
  prCommentsFile = null,
  repo = '',
  prNumber = '',
  fetchTexts = fetchPullRequestTexts,
  log = (msg) => console.log(msg),
  error = (msg) => console.error(msg),
} = {}) {
  if (eventName === 'merge_group') {
    log('[chain-verification-gate] SKIP (merge_group event)');
    return { code: 0, ok: true, skipped: true };
  }
  if (isDraft) {
    log('[chain-verification-gate] SKIP (draft pull request)');
    return { code: 0, ok: true, skipped: true };
  }

  const matrix = loadChainMatrix(matrixPath);
  const range = gitDiffRange(rootDir, baseRef);
  let changedFiles = [];
  try {
    changedFiles = execGit(rootDir, ['diff', '--name-only', '-z', range])
      .split(NUL)
      .filter(Boolean);
  } catch (err) {
    error(`[chain-verification-gate] FAIL: unable to resolve git range ${range}: ${err.message}`);
    return { code: 2, ok: false };
  }

  let bodyText = prBodyFile ? readFileSync(prBodyFile, 'utf8') : prBody;
  let prComments = [];
  let fetchErr = null;
  if (prCommentsFile) {
    prComments = decodeComments(readFileSync(prCommentsFile, 'utf8'));
  } else if (repo && prNumber) {
    try {
      const texts = fetchTexts({ repo, prNumber });
      bodyText = texts.body;
      prComments = texts.comments;
    } catch (err) {
      fetchErr = err;
    }
  }

  const result = evaluateChainVerification({
    changedFiles,
    prBody: bodyText,
    prComments,
    eventName,
    isDraft,
    matrix,
  });
  if (result.ok) {
    log(`[chain-verification-gate] PASS (${result.reason}; files=${changedFiles.length})`);
    return { code: 0, ok: true, result };
  }
  if (fetchErr) {
    error(`[chain-verification-gate] WARN: failed to read PR via gh api: ${fetchErr.message}`);
  }
  error(`[chain-verification-gate] FAIL: ${result.reason}`);
  return { code: 1, ok: false, result };
}

const isMain =
  process.argv[1] &&
  realpathSync(fileURLToPath(import.meta.url)) === realpathSync(resolve(process.argv[1]));

if (isMain) {
  try {
    const outcome = runChainVerificationGate(parseArgs(process.argv.slice(2)));
    process.exit(outcome.code);
  } catch (err) {
    console.error(`[chain-verification-gate] ERROR: ${err.message}`);
    process.exit(2);
  }
}
