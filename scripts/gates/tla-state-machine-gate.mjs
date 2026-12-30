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
const REMEDIATION_CMD =
  'node --test scripts/gates/tla-inventory-gate.test.mjs scripts/gates/tla-tlc-check.test.mjs';
const STATEFUL_RUNTIME_RE =
  /^(?:apps\/server\/src\/(?:services\/coordinator|runtime\/oar)|apps\/nsh\/src\/store\/app-store)\/.+\.(?:ts|tsx|js|jsx|mjs|cjs)$/;
const IGNORED_PATH_RE =
  /(?:\.(?:test|spec)\.[^/]+|\.d\.ts|(?:^|\/)types?\.ts|\/types\/[^/]+\.ts)$/i;
const TLA_SPEC_RE = /^docs\/tla\/.+/;
const NO_TLA_CHANGE_RE = /\[no-tla-change:\s*([^\]]+?)\s*\]/i;

function normalizePath(rawPath) {
  return rawPath.replaceAll('\\', '/').replace(/^\.\//, '');
}

export function isStatefulRuntimePath(rawPath) {
  const clean = normalizePath(rawPath);
  if (!STATEFUL_RUNTIME_RE.test(clean)) return false;
  return !IGNORED_PATH_RE.test(clean);
}

export function isTlaSpecPath(rawPath) {
  return TLA_SPEC_RE.test(normalizePath(rawPath));
}

export function listStatefulRuntimeFiles(changedFiles = []) {
  return changedFiles.filter((item) => typeof item === 'string' && isStatefulRuntimePath(item));
}

export function listTlaSpecFiles(changedFiles = []) {
  return changedFiles.filter((item) => typeof item === 'string' && isTlaSpecPath(item));
}

export function findNoTlaChangeReason(texts = []) {
  for (const entry of texts) {
    if (typeof entry !== 'string' || entry.length === 0) continue;
    const match = NO_TLA_CHANGE_RE.exec(entry);
    if (match && match[1].trim().length > 0) return match[1].trim();
  }
  return null;
}

export function evaluateTlaStateMachineGate({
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

  const statefulFiles = listStatefulRuntimeFiles(changedFiles);
  if (statefulFiles.length === 0) {
    return { ok: true, skipped: false, statefulFiles, reason: 'no stateful runtime paths changed' };
  }

  const tlaFiles = listTlaSpecFiles(changedFiles);
  if (tlaFiles.length > 0) {
    return {
      ok: true,
      skipped: false,
      statefulFiles,
      tlaFiles,
      reason: `docs/tla/ updated (${tlaFiles.join(', ')})`,
    };
  }

  const optOutReason = findNoTlaChangeReason([prBody, ...prComments]);
  if (optOutReason) {
    return {
      ok: true,
      skipped: false,
      statefulFiles,
      optOutReason,
      reason: `no-tla-change opt-out: ${optOutReason}`,
    };
  }

  return {
    ok: false,
    skipped: false,
    statefulFiles,
    reason: `stateful runtime files changed (${statefulFiles.join(', ')}) without a docs/tla/ update or [no-tla-change: <reason>] justification. Read ${DOC_POINTER} and run \`${REMEDIATION_CMD}\`.`,
  };
}

export function parseArgs(argv, env = process.env) {
  return parsePrGateArgs(argv, REPO_ROOT, env);
}

export function runTlaStateMachineGate({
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
    log('[tla-state-machine-gate] SKIP (merge_group event)');
    return { code: 0, ok: true, skipped: true };
  }
  if (isDraft) {
    log('[tla-state-machine-gate] SKIP (draft pull request)');
    return { code: 0, ok: true, skipped: true };
  }

  let changedFiles = [];
  try {
    changedFiles = listGitChangedFiles(rootDir, baseRef).files;
  } catch (err) {
    error(`[tla-state-machine-gate] FAIL: unable to resolve git diff: ${err.message}`);
    return { code: 2, ok: false };
  }

  const statefulFiles = listStatefulRuntimeFiles(changedFiles);
  if (statefulFiles.length === 0) {
    log(
      `[tla-state-machine-gate] PASS (no stateful runtime paths changed; files=${changedFiles.length})`,
    );
    return { code: 0, ok: true, statefulFiles: [] };
  }

  const { bodyText, prComments, fetchErr } = loadPrTexts({
    prBody,
    prBodyFile,
    prCommentsFile,
    repo,
    prNumber,
    fetchTexts,
  });

  const result = evaluateTlaStateMachineGate({
    changedFiles,
    prBody: bodyText,
    prComments,
    eventName,
    isDraft,
  });
  if (result.ok) {
    log(`[tla-state-machine-gate] PASS (${result.reason}; statefulFiles=${statefulFiles.length})`);
    return { code: 0, ok: true, result };
  }
  if (fetchErr) {
    error(
      `[tla-state-machine-gate] WARN: failed to read the pull request via gh api: ${fetchErr.message}`,
    );
  }
  error(`[tla-state-machine-gate] FAIL: ${result.reason}`);
  return { code: 1, ok: false, result };
}

const isMain =
  process.argv[1] &&
  realpathSync(fileURLToPath(import.meta.url)) === realpathSync(resolve(process.argv[1]));

if (isMain) {
  try {
    const outcome = runTlaStateMachineGate(parseArgs(process.argv.slice(2)));
    process.exit(outcome.code);
  } catch (err) {
    console.error(`[tla-state-machine-gate] ERROR: ${err.message}`);
    process.exit(2);
  }
}
