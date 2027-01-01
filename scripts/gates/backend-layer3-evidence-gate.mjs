#!/usr/bin/env node
import { execFileSync } from 'node:child_process';
import { readFileSync, realpathSync } from 'node:fs';
import { resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { fetchPullRequestTexts } from './pull-request-texts.mjs';

const REPO_ROOT = resolve(import.meta.dirname, '../..');
const ALL_ZEROS_RE = /^0+$/;
const BACKEND_RUNTIME_RE = /^apps\/(?:server|daemon)\/src\/.+\.(?:ts|tsx|js|jsx|mjs|cjs)$/;
const IGNORED_PATH_RE =
  /(?:\.(?:test|spec)\.[^/]+|\.d\.ts|(?:^|\/)types?\.ts|\/types\/[^/]+\.ts)$/i;
const CLI_VERIFIED_MARKER_RE = /\[backend-cli-verified\]/i;
const NO_RUNTIME_CHANGE_RE = /\[no-runtime-behavior-change:\s*([^\]]+?)\s*\]/i;
const CAIRN_CLI_FLAG_VALUE_SRC = `(?:"[^"\\r\\n]+"|'[^'\\r\\n]+'|[^\\s"'\`-][^\\s"'\`]*)`;
const CAIRN_CLI_CMD_RE = new RegExp(
  `(?:^|[\\s\`$>])cairn(?:[ \\t]+--(?:home|host)(?:[ \\t]+|=)${CAIRN_CLI_FLAG_VALUE_SRC})*[ \\t]+[a-z][a-z0-9-]*`,
  'im',
);
const FORBIDDEN_RAW_API_RE =
  /\bcurl\s+[^\n]*\/api\/|\bcurl\s+-[a-zA-Z]|\bfetch\s*\(\s*['"`][^'"`]*\/api\//i;
const NUL = String.fromCharCode(0);

function execGit(cwd, gitArgs) {
  return execFileSync('git', gitArgs, {
    cwd,
    encoding: 'utf8',
    maxBuffer: 16 * 1024 * 1024,
    stdio: ['ignore', 'pipe', 'pipe'],
  });
}

export function isBackendRuntimePath(rawPath) {
  const clean = rawPath.replaceAll('\\', '/').replace(/^\.\//, '');
  if (!BACKEND_RUNTIME_RE.test(clean)) return false;
  return !IGNORED_PATH_RE.test(clean);
}

export function listChangedBackendRuntimeFiles(changedFiles = []) {
  return changedFiles.filter((item) => typeof item === 'string' && isBackendRuntimePath(item));
}

export function hasBackendCliMarker(texts = []) {
  return texts.some((entry) => typeof entry === 'string' && CLI_VERIFIED_MARKER_RE.test(entry));
}

export function hasCairnCliSnippet(texts = []) {
  return texts.some((entry) => typeof entry === 'string' && CAIRN_CLI_CMD_RE.test(entry));
}

export function hasForbiddenRawApiProof(texts = []) {
  return texts.some((entry) => typeof entry === 'string' && FORBIDDEN_RAW_API_RE.test(entry));
}

export function findNoRuntimeChangeReason(texts = []) {
  for (const entry of texts) {
    if (typeof entry !== 'string' || entry.length === 0) continue;
    const match = NO_RUNTIME_CHANGE_RE.exec(entry);
    if (match && match[1].trim().length > 0) return match[1].trim();
  }
  return null;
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

export function evaluateBackendLayer3Evidence({
  changedFiles = [],
  prBody = '',
  prComments = [],
  eventName = '',
  isDraft = false,
} = {}) {
  if (eventName === 'merge_group')
    return { ok: true, skipped: true, reason: 'merge_group event is skipped' };
  if (isDraft) return { ok: true, skipped: true, reason: 'draft pull request is skipped' };

  const runtimeFiles = listChangedBackendRuntimeFiles(changedFiles);
  if (runtimeFiles.length === 0) {
    return { ok: true, skipped: false, runtimeFiles, reason: 'no backend runtime files changed' };
  }

  const texts = [prBody, ...prComments];
  const optOutReason = findNoRuntimeChangeReason(texts);
  if (optOutReason) {
    return {
      ok: true,
      skipped: false,
      runtimeFiles,
      optOutReason,
      reason: `no-runtime-behavior-change opt-out: ${optOutReason}`,
    };
  }

  const markerPresent = hasBackendCliMarker(texts);
  const cliSnippetPresent = hasCairnCliSnippet(texts);
  const rawApiProofPresent = hasForbiddenRawApiProof(texts);

  if (rawApiProofPresent && !cliSnippetPresent) {
    return {
      ok: false,
      skipped: false,
      runtimeFiles,
      reason: `backend runtime files changed (${runtimeFiles.join(', ')}), raw curl or fetch('/api/') is forbidden as Layer 3 proof. Provide [backend-cli-verified] with a real \`cairn <command>\` execution snippet.`,
    };
  }

  const problems = [];
  if (!markerPresent) problems.push('[backend-cli-verified] marker');
  if (!cliSnippetPresent) problems.push('at least one real `cairn <command>` execution snippet');
  if (rawApiProofPresent) problems.push('removal of raw curl / fetch("/api/") proof');

  if (problems.length === 0) {
    return {
      ok: true,
      skipped: false,
      runtimeFiles,
      reason: 'backend CLI verification marker and cairn command snippet found',
    };
  }

  return {
    ok: false,
    skipped: false,
    runtimeFiles,
    reason: `backend runtime files changed (${runtimeFiles.join(', ')}), missing ${problems.join(' and ')}. Document [backend-cli-verified] with a real \`cairn <command>\` snippet, or [no-runtime-behavior-change: <reason>].`,
  };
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

export function runBackendLayer3EvidenceGate({
  rootDir = REPO_ROOT,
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
    log('[backend-layer3-evidence-gate] SKIP (merge_group event)');
    return { code: 0, ok: true, skipped: true };
  }
  if (isDraft) {
    log('[backend-layer3-evidence-gate] SKIP (draft pull request)');
    return { code: 0, ok: true, skipped: true };
  }

  const range = gitDiffRange(rootDir, baseRef);
  let changedFiles = [];
  try {
    changedFiles = execGit(rootDir, ['diff', '--name-only', '-z', range])
      .split(NUL)
      .filter(Boolean);
  } catch (err) {
    error(
      `[backend-layer3-evidence-gate] FAIL: unable to resolve git range ${range}: ${err.message}`,
    );
    return { code: 2, ok: false };
  }

  const runtimeFiles = listChangedBackendRuntimeFiles(changedFiles);
  if (runtimeFiles.length === 0) {
    log(
      `[backend-layer3-evidence-gate] PASS (no backend runtime files changed; files=${changedFiles.length})`,
    );
    return { code: 0, ok: true, runtimeFiles: [] };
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

  const result = evaluateBackendLayer3Evidence({
    changedFiles,
    prBody: bodyText,
    prComments,
    eventName,
    isDraft,
  });
  if (result.ok) {
    log(
      `[backend-layer3-evidence-gate] PASS (${result.reason}; runtimeFiles=${runtimeFiles.length})`,
    );
    return { code: 0, ok: true, result };
  }
  if (fetchErr) {
    error(
      `[backend-layer3-evidence-gate] WARN: failed to read the pull request via gh api: ${fetchErr.message}`,
    );
  }
  error(
    `[backend-layer3-evidence-gate] FAIL: ${result.reason} (see docs/ops/verification-3-layer.md; re-run \`node scripts/gates/backend-layer3-evidence-gate.mjs\`)`,
  );
  return { code: 1, ok: false, result };
}

const isMain =
  process.argv[1] &&
  realpathSync(fileURLToPath(import.meta.url)) === realpathSync(resolve(process.argv[1]));

if (isMain) {
  try {
    const outcome = runBackendLayer3EvidenceGate(parseArgs(process.argv.slice(2)));
    process.exit(outcome.code);
  } catch (err) {
    console.error(`[backend-layer3-evidence-gate] ERROR: ${err.message}`);
    process.exit(2);
  }
}
