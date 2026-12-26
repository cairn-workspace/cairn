#!/usr/bin/env node
import { execFileSync } from 'node:child_process';
import { readFileSync, realpathSync } from 'node:fs';
import { resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const DEFAULT_ROOT = resolve(import.meta.dirname, '../..');
const ZERO_SHA_RE = /^0+$/;
const UI_PATH_RE =
  /^apps\/nsh\/(?:src\/(?:components|ui|mobile|store|hooks)\/.+|src\/App\.tsx|App\.tsx)$/;
const TEST_FILE_RE = /\.(?:test|spec)\.[^/]+$/i;
const EVIDENCE_URL_RE =
  /https?:\/\/[^\s)>"'\]]*(?:(?:cairn-evidence|user-attachments\/assets)[^\s)>"'\]]*|\.(?:png|jpe?g|webp|mp4|webm)(?:[?#][^\s)>"'\]]*)?(?=$|[\s)>"'\]]))/gi;
const VERIFICATION_MARKER_RE = /\[(?:nsh-screenshot-verified|video-self-verified)\]/i;
const NO_VISUAL_CHANGE_RE = /\[no-visual-change:\s*([^\]]*?)\s*\]/i;

function runGit(rootDir, args) {
  return execFileSync('git', args, {
    cwd: rootDir,
    encoding: 'utf8',
    maxBuffer: 16 * 1024 * 1024,
    stdio: ['ignore', 'pipe', 'pipe'],
  });
}

export function isNshUiPath(filePath) {
  const normalized = filePath.replaceAll('\\', '/').replace(/^\.\//, '');
  if (TEST_FILE_RE.test(normalized)) {
    return false;
  }
  return UI_PATH_RE.test(normalized);
}

export function listChangedUiFiles(changedFiles = []) {
  return changedFiles.filter((filePath) => typeof filePath === 'string' && isNshUiPath(filePath));
}

export function findEvidenceUrls(texts = []) {
  const found = [];
  for (const text of texts) {
    if (typeof text !== 'string' || text.length === 0) continue;
    const matches = text.match(EVIDENCE_URL_RE);
    if (matches) found.push(...matches);
  }
  return found;
}

export function hasVerificationMarker(texts = []) {
  return texts.some((text) => typeof text === 'string' && VERIFICATION_MARKER_RE.test(text));
}

export function findNoVisualChangeReason(texts = []) {
  for (const text of texts) {
    if (typeof text !== 'string' || text.length === 0) continue;
    const match = NO_VISUAL_CHANGE_RE.exec(text);
    if (match && match[1].trim().length > 0) {
      return match[1].trim();
    }
  }
  return null;
}

export function parseCommentsContent(raw) {
  const trimmed = raw.trim();
  if (trimmed.length === 0) return [];
  if (trimmed.startsWith('[')) {
    try {
      const parsed = JSON.parse(trimmed);
      if (Array.isArray(parsed)) {
        return parsed
          .map((item) => {
            if (typeof item === 'string') return item;
            if (item && typeof item === 'object' && typeof item.body === 'string') {
              return item.body;
            }
            return '';
          })
          .filter((entry) => entry.length > 0);
      }
    } catch {
      return [raw];
    }
  }
  return [raw];
}

export function evaluateVisualEvidence({
  changedFiles = [],
  prBody = '',
  prComments = [],
  eventName = '',
  isDraft = false,
} = {}) {
  if (eventName === 'merge_group') {
    return { ok: true, skipped: true, reason: 'merge_group event is skipped' };
  }
  if (isDraft) {
    return { ok: true, skipped: true, reason: 'draft pull request is skipped' };
  }

  const uiFiles = listChangedUiFiles(changedFiles);
  if (uiFiles.length === 0) {
    return { ok: true, skipped: false, uiFiles, reason: 'no apps/nsh UI files changed' };
  }

  const texts = [prBody, ...prComments];
  const optOutReason = findNoVisualChangeReason(texts);
  if (optOutReason) {
    return {
      ok: true,
      skipped: false,
      uiFiles,
      optOutReason,
      reason: `no-visual-change opt-out: ${optOutReason}`,
    };
  }

  const evidenceUrls = findEvidenceUrls(texts);
  const hasMarker = hasVerificationMarker(texts);
  const missing = [];
  if (evidenceUrls.length === 0) {
    missing.push(
      'at least one visual evidence URL (cairn-evidence, user-attachments/assets, or .png/.jpg/.webp/.mp4/.webm)',
    );
  }
  if (!hasMarker) {
    missing.push('a verification marker ([nsh-screenshot-verified] or [video-self-verified])');
  }

  if (missing.length === 0) {
    return {
      ok: true,
      skipped: false,
      uiFiles,
      evidenceUrls,
      hasMarker: true,
      reason: 'visual evidence URL and verification marker found',
    };
  }

  return {
    ok: false,
    skipped: false,
    uiFiles,
    evidenceUrls,
    hasMarker,
    reason: `apps/nsh UI files changed (${uiFiles.join(', ')}), missing ${missing.join(' and ')}. Add screenshot/video evidence plus marker, or document [no-visual-change: <reason>].`,
  };
}

function fetchPrCommentsViaGh({ repo, prNumber }) {
  const output = execFileSync(
    'gh',
    ['api', '--paginate', `repos/${repo}/issues/${prNumber}/comments`, '--jq', '.[].body'],
    {
      encoding: 'utf8',
      maxBuffer: 16 * 1024 * 1024,
      stdio: ['ignore', 'pipe', 'pipe'],
    },
  );
  return output.length > 0 ? [output] : [];
}

function resolveDiffRange(rootDir, baseRef) {
  if (baseRef) return `${baseRef}...HEAD`;
  try {
    runGit(rootDir, ['rev-parse', '--verify', 'origin/main']);
    return 'origin/main...HEAD';
  } catch {
    return 'HEAD~1...HEAD';
  }
}

export function parseArgs(argv, env = process.env) {
  const prepushBase = (env.PREPUSH_BASE_SHA ?? '').trim();
  let rootDir = DEFAULT_ROOT;
  let baseRef = prepushBase.length > 0 && !ZERO_SHA_RE.test(prepushBase) ? prepushBase : null;
  let eventName = (env.GITHUB_EVENT_NAME ?? '').trim();
  let isDraft = (env.PR_DRAFT ?? '').trim().toLowerCase() === 'true';
  let prBody = env.PR_BODY ?? '';
  let prBodyFile = null;
  let prCommentsFile = null;
  let repo = (env.GITHUB_REPOSITORY ?? '').trim();
  let prNumber = (env.PR_NUMBER ?? '').trim();

  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === '--root') {
      rootDir = resolve(argv[++i] ?? '');
    } else if (arg === '--base') {
      baseRef = argv[++i] ?? null;
    } else if (arg === '--event') {
      eventName = (argv[++i] ?? '').trim();
    } else if (arg === '--draft') {
      isDraft = true;
    } else if (arg === '--pr-body') {
      prBody = argv[++i] ?? '';
    } else if (arg === '--pr-body-file') {
      prBodyFile = resolve(argv[++i] ?? '');
    } else if (arg === '--pr-comments-file') {
      prCommentsFile = resolve(argv[++i] ?? '');
    } else if (arg === '--repo') {
      repo = (argv[++i] ?? '').trim();
    } else if (arg === '--pr-number') {
      prNumber = (argv[++i] ?? '').trim();
    } else {
      throw new Error(`Unknown argument: ${arg}`);
    }
  }

  return {
    rootDir,
    baseRef,
    eventName,
    isDraft,
    prBody,
    prBodyFile,
    prCommentsFile,
    repo,
    prNumber,
  };
}

export function runNshVisualEvidenceGate({
  rootDir = DEFAULT_ROOT,
  baseRef = null,
  eventName = '',
  isDraft = false,
  prBody = '',
  prBodyFile = null,
  prCommentsFile = null,
  repo = '',
  prNumber = '',
  fetchComments = fetchPrCommentsViaGh,
  log = (msg) => console.log(msg),
  error = (msg) => console.error(msg),
} = {}) {
  if (eventName === 'merge_group') {
    log('[nsh-visual-evidence-gate] SKIP (merge_group event)');
    return { code: 0, ok: true, skipped: true };
  }
  if (isDraft) {
    log('[nsh-visual-evidence-gate] SKIP (draft pull request)');
    return { code: 0, ok: true, skipped: true };
  }

  const range = resolveDiffRange(rootDir, baseRef);
  let changedFiles = [];
  try {
    changedFiles = runGit(rootDir, ['diff', '--name-only', '-z', range])
      .split('\0')
      .filter(Boolean);
  } catch (err) {
    error(`[nsh-visual-evidence-gate] FAIL: unable to resolve git range ${range}: ${err.message}`);
    return { code: 2, ok: false };
  }

  const uiFiles = listChangedUiFiles(changedFiles);
  if (uiFiles.length === 0) {
    log(
      `[nsh-visual-evidence-gate] PASS (no apps/nsh UI files changed; files=${changedFiles.length})`,
    );
    return { code: 0, ok: true, uiFiles: [] };
  }

  const bodyText = prBodyFile ? readFileSync(prBodyFile, 'utf8') : prBody;
  let prComments = [];
  let commentsFetchError = null;
  if (prCommentsFile) {
    prComments = parseCommentsContent(readFileSync(prCommentsFile, 'utf8'));
  } else if (repo && prNumber) {
    try {
      prComments = fetchComments({ repo, prNumber });
    } catch (err) {
      commentsFetchError = err;
    }
  }

  const result = evaluateVisualEvidence({
    changedFiles,
    prBody: bodyText,
    prComments,
    eventName,
    isDraft,
  });

  if (result.ok) {
    log(`[nsh-visual-evidence-gate] PASS (${result.reason}; uiFiles=${uiFiles.length})`);
    return { code: 0, ok: true, result };
  }

  if (commentsFetchError) {
    error(
      `[nsh-visual-evidence-gate] WARN: failed to fetch PR comments via gh api: ${commentsFetchError.message}`,
    );
  }
  error(`[nsh-visual-evidence-gate] FAIL: ${result.reason}`);
  return { code: 1, ok: false, result };
}

const isEntrypoint =
  process.argv[1] &&
  realpathSync(fileURLToPath(import.meta.url)) === realpathSync(resolve(process.argv[1]));

if (isEntrypoint) {
  try {
    const opts = parseArgs(process.argv.slice(2));
    const outcome = runNshVisualEvidenceGate(opts);
    process.exit(outcome.code);
  } catch (err) {
    console.error(`[nsh-visual-evidence-gate] ERROR: ${err.message}`);
    process.exit(2);
  }
}
