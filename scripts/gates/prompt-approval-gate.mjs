#!/usr/bin/env node
import { execFileSync } from 'node:child_process';
import { realpathSync } from 'node:fs';
import { resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const DEFAULT_ROOT = resolve(import.meta.dirname, '../..');
const ZERO_SHA_RE = /^0+$/;
export const APPROVAL_LABEL = 'approved';
const PROTECTED_PREFIXES = [
  'packages/shared/src/prompts/',
  'apps/server/src/prompts/',
  '.github/workflows/',
];
const PROTECTED_FILES = [
  'scripts/gates/prompt-approval-gate.mjs',
  'scripts/gates/prompt-injection-boundary-gate.mjs',
  'scripts/gates/prompt-injection-boundary-gate.test.mjs',
  'scripts/gates/nsh-composer-lock.test.mjs',
  'apps/nsh/src/components/SharedComposerShell.tsx',
  'apps/nsh/src/components/InlineComposer.tsx',
  'apps/nsh/src/ui/composer-editor.tsx',
  'apps/nsh/src/lib/composer-layout.ts',
  'apps/nsh/src/lib/platform/capabilities.ts',
  'apps/server/src/services/coordinator/oar-coordinator-supervisor/prompts.ts',
  'apps/server/src/services/coordinator/coordinator-inputs.ts',
  'apps/server/src/services/oar/oar-control-plane-hooks.ts',
  'apps/server/src/services/coordinator/oar-coordinator-mcp.ts',
  'packages/oar-runtime/src/mcp-tool-economy.ts',
  'apps/daemon/src/runtime/oar/runner-accounts/login.ts',
  'apps/daemon/src/runtime/oar/runner-accounts/probe.ts',
];

export function isPromptApprovalPath(filePath) {
  const normalized = filePath.replaceAll('\\', '/').replace(/^\.\//, '');
  return (
    PROTECTED_FILES.includes(normalized) ||
    PROTECTED_PREFIXES.some((prefix) => normalized.startsWith(prefix))
  );
}

export function evaluatePromptApproval({ changedFiles = [], labels = [] } = {}) {
  const protectedFiles = changedFiles.filter(isPromptApprovalPath);
  if (protectedFiles.length === 0) {
    return { ok: true, protectedFiles, reason: 'no owner-approved files changed' };
  }
  if (labels.includes(APPROVAL_LABEL)) {
    return { ok: true, protectedFiles, reason: `label "${APPROVAL_LABEL}" present` };
  }
  return {
    ok: false,
    protectedFiles,
    reason: `owner-approved files changed (${protectedFiles.join(', ')}); the owner must add the "${APPROVAL_LABEL}" label to the pull request, then re-run this check`,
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

const SAFE_CI_TUNING_LINE_RE = /^\s*(?:shard:\s*\[[0-9,\s]+\]|key:\s*nsh-|restore-keys:|-\s*nsh-)/;

export function isSafeCiTuningOnlyDiff(diffText) {
  const lines = String(diffText ?? '')
    .split(/\r?\n/)
    .filter(
      (line) =>
        (line.startsWith('+') || line.startsWith('-')) &&
        !line.startsWith('+++') &&
        !line.startsWith('---'),
    );
  if (lines.length === 0) return false;
  return lines.every((line) => SAFE_CI_TUNING_LINE_RE.test(line.slice(1)));
}

function diffForCiWorkflow(rootDir, baseRef) {
  const range = baseRef ? `${baseRef}...HEAD` : 'origin/main...HEAD';
  return execFileSync('git', ['diff', '-U0', range, '--', '.github/workflows/ci.yml'], {
    cwd: rootDir,
    encoding: 'utf8',
    maxBuffer: 16 * 1024 * 1024,
    stdio: ['ignore', 'pipe', 'pipe'],
  });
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

export function runPromptApprovalGate({
  rootDir = DEFAULT_ROOT,
  baseRef = null,
  eventName = '',
  repo = '',
  prNumber = '',
  fetchLabels = fetchLabelsViaGh,
  log = (msg) => console.log(msg),
  error = (msg) => console.error(msg),
} = {}) {
  if (eventName === 'merge_group') {
    log('[prompt-approval-gate] SKIP (merge_group: the pull request run enforced the label)');
    return { code: 0, ok: true, skipped: true };
  }

  let changedFiles;
  try {
    changedFiles = changedFilesOf(rootDir, baseRef);
  } catch (err) {
    error(`[prompt-approval-gate] FAIL: unable to list changed files: ${err.message}`);
    return { code: 2, ok: false };
  }
  const protectedChanged = changedFiles.filter(isPromptApprovalPath);
  if (protectedChanged.length === 0) {
    log(
      `[prompt-approval-gate] PASS (no owner-approved files changed; files=${changedFiles.length})`,
    );
    return { code: 0, ok: true };
  }
  if (protectedChanged.length === 1 && protectedChanged[0] === '.github/workflows/ci.yml') {
    try {
      const ciDiff = diffForCiWorkflow(rootDir, baseRef);
      if (isSafeCiTuningOnlyDiff(ciDiff)) {
        log('[prompt-approval-gate] PASS (safe CI shard/cache tuning only)');
        return { code: 0, ok: true };
      }
    } catch {}
  }

  if (!repo || !prNumber) {
    error(
      '[prompt-approval-gate] FAIL: owner-approved files changed but no pull request is known (set GITHUB_REPOSITORY and PR_NUMBER)',
    );
    return { code: 2, ok: false };
  }
  let labels;
  try {
    labels = fetchLabels({ repo, prNumber });
  } catch (err) {
    error(
      `[prompt-approval-gate] FAIL: unable to read labels of ${repo}#${prNumber}: ${err.message}`,
    );
    return { code: 2, ok: false };
  }

  const result = evaluatePromptApproval({ changedFiles, labels });
  if (result.ok) {
    log(`[prompt-approval-gate] PASS (${result.reason}; files=${result.protectedFiles.length})`);
    return { code: 0, ok: true, result };
  }
  error(
    `[prompt-approval-gate] FAIL: ${result.reason} (see docs/ops/prompts.md; re-run \`node scripts/gates/prompt-approval-gate.mjs\`)`,
  );
  return { code: 1, ok: false, result };
}

const isEntrypoint =
  process.argv[1] &&
  realpathSync(fileURLToPath(import.meta.url)) === realpathSync(resolve(process.argv[1]));

if (isEntrypoint) {
  const base = (process.env.PREPUSH_BASE_SHA ?? '').trim();
  const outcome = runPromptApprovalGate({
    baseRef: base.length > 0 && !ZERO_SHA_RE.test(base) ? base : null,
    eventName: (process.env.GITHUB_EVENT_NAME ?? '').trim(),
    repo: (process.env.GITHUB_REPOSITORY ?? '').trim(),
    prNumber: (process.env.PR_NUMBER ?? '').trim(),
  });
  process.exit(outcome.code);
}
