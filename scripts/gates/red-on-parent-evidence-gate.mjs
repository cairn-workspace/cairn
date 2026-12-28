#!/usr/bin/env node
import { realpathSync } from 'node:fs';
import { resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  fetchPullRequestTexts,
  listGitChangedFiles,
  loadPrTexts,
  parsePrGateArgs,
} from './pull-request-texts.mjs';

const REPO_ROOT = resolve(import.meta.dirname, '../..');
const DOC_POINTER = 'docs/ops/verification-3-layer.md';
const REMEDIATION_CMD = 'node scripts/testing/red-on-parent.mjs -- <test cmd>';
const FIX_TITLE_RE = /^fix(?:\([^)]+\))?!?\s*:/i;
const PRODUCTION_CODE_RE =
  /^(?:apps|packages)\/[^/]+\/src\/.+\.(?:ts|tsx|js|jsx|mjs|cjs|rs|swift)$/i;
const NON_PROD_RE =
  /(?:\.(?:test|spec)\.[^/]+|\.d\.ts|(?:^|\/)(?:__tests__|test|tests|fixtures|mocks)\/|(?:^|\/)types?\.ts|\/types\/[^/]+\.ts)$/i;
const NO_RED_REPRO_RE = /\[no-red-repro:\s*([^\]]+?)\s*\]/i;
const RED_ON_PARENT_EVIDENCE_PATTERNS = [
  /\bred-on-parent(?:\.mjs)?\b/i,
  /\[red-on-parent(?:-verified)?\]/i,
  /\b(?:red|fail(?:ed|ing|s)?)\s+(?:on|against)\s+(?:origin\/main|parent(?:\s+commit)?|base(?:\s+commit)?)\b/i,
  /\b(?:reproduc(?:ed|tion)|before)\b[\s\S]{0,160}\b(?:FAIL|AssertionError|Expected|exit\s+code\s+[1-9]|✗|✖|×)\b/i,
];

function normalizePath(rawPath) {
  return rawPath.replaceAll('\\', '/').replace(/^\.\//, '');
}

export function isFixPullRequestTitle(title = '') {
  return typeof title === 'string' && FIX_TITLE_RE.test(title.trim());
}

export function isProductionCodePath(rawPath) {
  const clean = normalizePath(rawPath);
  if (!PRODUCTION_CODE_RE.test(clean)) return false;
  return !NON_PROD_RE.test(clean);
}

export function listProductionCodeFiles(changedFiles = []) {
  return changedFiles.filter((item) => typeof item === 'string' && isProductionCodePath(item));
}

export function hasRedOnParentEvidence(texts = []) {
  return texts.some(
    (entry) =>
      typeof entry === 'string' &&
      RED_ON_PARENT_EVIDENCE_PATTERNS.some((pattern) => pattern.test(entry)),
  );
}

export function findNoRedReproReason(texts = []) {
  for (const entry of texts) {
    if (typeof entry !== 'string' || entry.length === 0) continue;
    const match = NO_RED_REPRO_RE.exec(entry);
    if (match && match[1].trim().length > 0) return match[1].trim();
  }
  return null;
}

export function evaluateRedOnParentEvidence({
  prTitle = '',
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
  if (!isFixPullRequestTitle(prTitle)) {
    return { ok: true, skipped: false, reason: 'pull request title is not a fix() PR' };
  }

  const prodFiles = listProductionCodeFiles(changedFiles);
  if (prodFiles.length === 0) {
    return { ok: true, skipped: false, prodFiles, reason: 'no production code files changed' };
  }

  const texts = [prBody, ...prComments];
  const optOutReason = findNoRedReproReason(texts);
  if (optOutReason) {
    return {
      ok: true,
      skipped: false,
      prodFiles,
      optOutReason,
      reason: `no-red-repro opt-out: ${optOutReason}`,
    };
  }

  if (hasRedOnParentEvidence(texts)) {
    return {
      ok: true,
      skipped: false,
      prodFiles,
      reason: 'red-on-parent reproduction evidence found',
    };
  }

  return {
    ok: false,
    skipped: false,
    prodFiles,
    reason: `fix() PR touches production code (${prodFiles.join(', ')}) without red-on-parent reproduction evidence or [no-red-repro: <reason>]. Read ${DOC_POINTER} and run \`${REMEDIATION_CMD}\`.`,
  };
}

export function parseArgs(argv, env = process.env) {
  return parsePrGateArgs(argv, REPO_ROOT, env);
}

export function runRedOnParentEvidenceGate({
  rootDir = REPO_ROOT,
  baseRef = null,
  eventName = '',
  isDraft = false,
  prTitle = '',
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
    log('[red-on-parent-evidence-gate] SKIP (merge_group event)');
    return { code: 0, ok: true, skipped: true };
  }
  if (isDraft) {
    log('[red-on-parent-evidence-gate] SKIP (draft pull request)');
    return { code: 0, ok: true, skipped: true };
  }
  if (!isFixPullRequestTitle(prTitle)) {
    log('[red-on-parent-evidence-gate] PASS (pull request title is not a fix() PR)');
    return { code: 0, ok: true, prodFiles: [] };
  }

  let changedFiles = [];
  try {
    changedFiles = listGitChangedFiles(rootDir, baseRef).files;
  } catch (err) {
    error(`[red-on-parent-evidence-gate] FAIL: unable to resolve git diff: ${err.message}`);
    return { code: 2, ok: false };
  }

  const prodFiles = listProductionCodeFiles(changedFiles);
  if (prodFiles.length === 0) {
    log(
      `[red-on-parent-evidence-gate] PASS (no production code files changed; files=${changedFiles.length})`,
    );
    return { code: 0, ok: true, prodFiles: [] };
  }

  const { bodyText, prComments, fetchErr } = loadPrTexts({
    prBody,
    prBodyFile,
    prCommentsFile,
    repo,
    prNumber,
    fetchTexts,
  });

  const result = evaluateRedOnParentEvidence({
    prTitle,
    changedFiles,
    prBody: bodyText,
    prComments,
    eventName,
    isDraft,
  });
  if (result.ok) {
    log(`[red-on-parent-evidence-gate] PASS (${result.reason}; prodFiles=${prodFiles.length})`);
    return { code: 0, ok: true, result };
  }
  if (fetchErr) {
    error(
      `[red-on-parent-evidence-gate] WARN: failed to read the pull request via gh api: ${fetchErr.message}`,
    );
  }
  error(`[red-on-parent-evidence-gate] FAIL: ${result.reason}`);
  return { code: 1, ok: false, result };
}

const isMain =
  process.argv[1] &&
  realpathSync(fileURLToPath(import.meta.url)) === realpathSync(resolve(process.argv[1]));

if (isMain) {
  try {
    const outcome = runRedOnParentEvidenceGate(parseArgs(process.argv.slice(2)));
    process.exit(outcome.code);
  } catch (err) {
    console.error(`[red-on-parent-evidence-gate] ERROR: ${err.message}`);
    process.exit(2);
  }
}
