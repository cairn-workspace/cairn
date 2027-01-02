#!/usr/bin/env node
import { execFileSync } from 'node:child_process';
import { realpathSync } from 'node:fs';
import { resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { isRelativeImportRelocationOnlyDiff } from '../lib/import-relocation-diff.mjs';

const DEFAULT_ROOT = resolve(import.meta.dirname, '../..');
const ZERO_SHA_RE = /^0+$/;
export const APPROVAL_LABEL = 'approved';
const PROTECTED_PREFIXES = [
  'packages/shared/src/prompts/',
  'apps/server/src/prompts/',
  '.github/workflows/',
  'eval/',
];
const PROTECTED_FILES = [
  'scripts/gates/prompt-approval-gate.mjs',
  'scripts/gates/regression-locks.json',
  'scripts/gates/prompt-injection-boundary-gate.mjs',
  'scripts/gates/prompt-injection-boundary-gate.test.mjs',
  'scripts/gates/nsh-composer-lock.test.mjs',
  'scripts/gates/nsh-trace-disclosure-lock.test.mjs',
  'apps/nsh/src/features/conversation/SharedComposerShell.tsx',
  'apps/nsh/src/features/conversation/InlineComposer.tsx',
  'apps/nsh/src/ui/composer-editor.tsx',
  'apps/nsh/src/ui/trace-disclosure.tsx',
  'apps/nsh/src/lib/composer-layout.ts',
  'apps/nsh/src/lib/platform/capabilities.ts',
  'apps/server/src/runtime/coordinator/oar-coordinator-supervisor/prompts.ts',
  'apps/server/src/runtime/coordinator/prompt-split.ts',
  'apps/server/src/runtime/coordinator/coordinator-inputs.ts',
  'apps/server/src/runtime/oar/oar-control-plane-hooks.ts',
  'apps/server/src/state/projects/project-instructions.ts',
  'packages/shared/src/protocol/tool-names.ts',
  'packages/shared/src/tools/tool-surface.ts',
  'packages/shared/src/contracts/mcp-tiering.ts',
  'packages/oar-runtime/src/mcp/no-action-tool.ts',
  'apps/server/src/runtime/coordinator/communication-tools.ts',
  'apps/server/src/runtime/coordinator/oar-coordinator-mcp.ts',
  'packages/oar-runtime/src/mcp/mcp-tool-economy.ts',
  'packages/oar-runtime/src/engine/role-profile.ts',
  'packages/oar-runtime/src/engine/worker-safety.ts',
  'apps/server/src/runtime/coordinator/merge-authority.ts',
  'apps/server/src/runtime/coordinator/holding-updates.ts',
  'apps/server/src/runtime/coordinator/turn-outcome.ts',
  'apps/server/src/memory/memory-conflict.ts',
  'apps/server/src/memory/memory-prefix-cache.ts',
  'apps/daemon/src/engine/oar/runner-accounts/login.ts',
  'apps/daemon/src/engine/oar/runner-accounts/probe.ts',
];

export function isPromptApprovalPath(filePath) {
  const normalized = filePath.replaceAll('\\', '/').replace(/^\.\//, '');
  return (
    PROTECTED_FILES.includes(normalized) ||
    PROTECTED_PREFIXES.some((prefix) => normalized.startsWith(prefix))
  );
}

const UI_COMPONENT_NAME_RE = /^[A-Z][A-Za-z0-9_]*[a-z][A-Za-z0-9_]*$/;
const ADDED_OR_REMOVED_FN_RE =
  /^[+-]\s*(?:export\s+)?(?:async\s+)?function\s+([A-Z][A-Za-z0-9_]*)\s*\(/;
const ADDED_OR_REMOVED_CONST_RE =
  /^[+-]\s*(?:export\s+)?const\s+([A-Z][A-Za-z0-9_]*)\s*(?::[^=]+)?=\s*(?:async\s+)?(?:\([^)]*\)|[A-Za-z0-9_]+)\s*=>/;

function isNonTestNshTsx(filePath) {
  const normalized = String(filePath ?? '')
    .replaceAll('\\', '/')
    .replace(/^\.\//, '');
  return (
    normalized.startsWith('apps/nsh/src/') &&
    normalized.endsWith('.tsx') &&
    !normalized.endsWith('.test.tsx')
  );
}

export function findNewUiComponentsInDiff({ addedFiles = [], fileDiffs = {} } = {}) {
  const findings = [];
  for (const rawFile of addedFiles) {
    const file = String(rawFile).replaceAll('\\', '/').replace(/^\.\//, '');
    if (isNonTestNshTsx(file)) {
      findings.push({ file, kind: 'new-file', name: file.split('/').pop() ?? file });
    }
  }
  const addedSet = new Set(
    addedFiles.map((f) => String(f).replaceAll('\\', '/').replace(/^\.\//, '')),
  );
  for (const [rawFile, diffText] of Object.entries(fileDiffs)) {
    const file = String(rawFile).replaceAll('\\', '/').replace(/^\.\//, '');
    if (!isNonTestNshTsx(file) || addedSet.has(file)) continue;
    const addedNames = new Set();
    const removedNames = new Set();
    for (const line of String(diffText ?? '').split(/\r?\n/)) {
      if (line.startsWith('+++') || line.startsWith('---')) continue;
      if (!line.startsWith('+') && !line.startsWith('-')) continue;
      const fnMatch = ADDED_OR_REMOVED_FN_RE.exec(line);
      const constMatch = fnMatch ? null : ADDED_OR_REMOVED_CONST_RE.exec(line);
      const name = fnMatch?.[1] ?? constMatch?.[1] ?? '';
      if (!name || !UI_COMPONENT_NAME_RE.test(name)) continue;
      if (line.startsWith('+')) addedNames.add(name);
      else removedNames.add(name);
    }
    for (const name of [...addedNames].sort()) {
      if (!removedNames.has(name)) {
        findings.push({ file, kind: 'new-component', name });
      }
    }
  }
  return findings;
}

function addedFilesOf(rootDir, baseRef) {
  const range = baseRef ? `${baseRef}...HEAD` : 'origin/main...HEAD';
  const raw = execFileSync('git', ['diff', '--name-status', '--no-renames', '-z', range], {
    cwd: rootDir,
    encoding: 'utf8',
    maxBuffer: 16 * 1024 * 1024,
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  const tokens = raw.split('\0').filter(Boolean);
  const added = [];
  for (let i = 0; i + 1 < tokens.length; i += 2) {
    if (tokens[i] === 'A') added.push(tokens[i + 1]);
  }
  return added;
}

function detectNewUiComponents({ rootDir, baseRef, changedFiles }) {
  const tsxChanged = changedFiles.filter(isNonTestNshTsx);
  if (tsxChanged.length === 0) return [];
  const addedFiles = addedFilesOf(rootDir, baseRef).filter(isNonTestNshTsx);
  const addedSet = new Set(addedFiles);
  const range = baseRef ? `${baseRef}...HEAD` : 'origin/main...HEAD';
  const fileDiffs = {};
  for (const file of tsxChanged) {
    if (addedSet.has(file)) continue;
    fileDiffs[file] = execFileSync('git', ['diff', '-U0', range, '--', file], {
      cwd: rootDir,
      encoding: 'utf8',
      maxBuffer: 16 * 1024 * 1024,
      stdio: ['ignore', 'pipe', 'pipe'],
    });
  }
  return findNewUiComponentsInDiff({ addedFiles, fileDiffs });
}

function formatNewUiComponentSummary(newUiComponents) {
  return newUiComponents.map((item) => `${item.name} (${item.file})`).join(', ');
}

const REGRESSION_LOCKS = 'scripts/gates/regression-locks.json';

function gitText(rootDir, args) {
  return execFileSync('git', args, {
    cwd: rootDir,
    encoding: 'utf8',
    maxBuffer: 16 * 1024 * 1024,
    stdio: ['ignore', 'pipe', 'pipe'],
  });
}

/** Tests of fixed bugs that lose lines or a named case in this range. The list is the one of the base. */
export function weakenedRegressionTests({ rootDir, baseRef, changedFiles }) {
  const base = gitText(rootDir, ['merge-base', baseRef ?? 'origin/main', 'HEAD']).trim();
  if (gitText(rootDir, ['ls-tree', '--name-only', base, '--', REGRESSION_LOCKS]) === '') return [];
  const locks = JSON.parse(gitText(rootDir, ['show', `${base}:${REGRESSION_LOCKS}`]));
  const weakened = new Set();
  for (const { tests, cases } of locks) {
    for (const file of tests.filter((name) => changedFiles.includes(name))) {
      if (cases === undefined) {
        const [, removed] = gitText(rootDir, [
          'diff',
          '--numstat',
          '--no-renames',
          `${base}..HEAD`,
          '--',
          file,
        ]).split('\t');
        if (removed !== '0') weakened.add(file);
      } else {
        const present = gitText(rootDir, ['ls-tree', '--name-only', 'HEAD', '--', file]) !== '';
        const text = present ? gitText(rootDir, ['show', `HEAD:${file}`]) : '';
        if (cases.some((name) => !text.includes(name))) weakened.add(file);
      }
    }
  }
  return [...weakened];
}

export function evaluatePromptApproval({
  changedFiles = [],
  labels = [],
  newUiComponents = [],
  regressionTests = [],
} = {}) {
  const protectedFiles = [
    ...new Set([
      ...changedFiles.filter(isPromptApprovalPath),
      ...newUiComponents.map((c) => c.file),
      ...regressionTests,
    ]),
  ];
  if (protectedFiles.length === 0) {
    return { ok: true, protectedFiles, reason: 'no owner-approved files changed' };
  }
  if (labels.includes(APPROVAL_LABEL)) {
    return { ok: true, protectedFiles, reason: `label "${APPROVAL_LABEL}" present` };
  }
  if (newUiComponents.length > 0) {
    return {
      ok: false,
      protectedFiles,
      reason: `new UI component(s) require owner visual approval: ${formatNewUiComponentSummary(newUiComponents)}; the owner must review screenshots and add the "${APPROVAL_LABEL}" label to the pull request, then re-run this check`,
    };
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

function fetchCommitPullsViaGh({ repo, sha }) {
  const raw = execFileSync(
    'gh',
    ['api', '--paginate', `repos/${repo}/commits/${sha}/pulls`, '--jq', '.[].number'],
    { encoding: 'utf8', maxBuffer: 16 * 1024 * 1024, stdio: ['ignore', 'pipe', 'pipe'] },
  );
  return [
    ...new Set(
      raw
        .split('\n')
        .map((n) => n.trim())
        .filter(Boolean),
    ),
  ];
}

const MERGE_PR_SUBJECT_RE = /^Merge pull request #(\d+)\b/;
const SQUASH_PR_SUBJECT_RE = /\(#(\d+)\)\s*$/;

export function parsePrNumbersFromSubject(subject) {
  const text = String(subject ?? '').trim();
  const mergeMatch = MERGE_PR_SUBJECT_RE.exec(text);
  if (mergeMatch?.[1]) return [mergeMatch[1]];
  const squashMatch = SQUASH_PR_SUBJECT_RE.exec(text);
  if (squashMatch?.[1]) return [squashMatch[1]];
  return [];
}

function protectedCommitsOf(rootDir, baseRef, protectedFiles) {
  const range = baseRef ? `${baseRef}..HEAD` : 'origin/main..HEAD';
  const raw = execFileSync(
    'git',
    ['log', '--format=%H%x00%P%x00%s', '-m', '--first-parent', range, '--', ...protectedFiles],
    {
      cwd: rootDir,
      encoding: 'utf8',
      maxBuffer: 16 * 1024 * 1024,
      stdio: ['ignore', 'pipe', 'pipe'],
    },
  );
  const seen = new Set();
  const commits = [];
  for (const line of raw.split('\n')) {
    if (!line) continue;
    const [sha = '', parentsRaw = '', ...rest] = line.split('\0');
    if (!sha || seen.has(sha)) continue;
    seen.add(sha);
    commits.push({
      sha,
      parents: parentsRaw.split(' ').filter(Boolean),
      subject: rest.join('\0'),
    });
  }
  return commits;
}

function resolvePrNumbersForCommit({ repo, commit, fetchCommitPulls }) {
  const direct = fetchCommitPulls({ repo, sha: commit.sha });
  if (Array.isArray(direct) && direct.length > 0) return direct.map(String);
  if (commit.parents.length >= 2) {
    const fromSecondParent = fetchCommitPulls({ repo, sha: commit.parents[1] });
    if (Array.isArray(fromSecondParent) && fromSecondParent.length > 0) {
      return fromSecondParent.map(String);
    }
  }
  return parsePrNumbersFromSubject(commit.subject);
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

const NEVER_EXEMPT_IMPORT_PREFIXES = [
  '.github/workflows/',
  'scripts/gates/',
  'packages/shared/src/prompts/',
  'apps/server/src/prompts/',
];
const NEVER_EXEMPT_IMPORT_FILES = new Set([
  'apps/nsh/src/features/conversation/SharedComposerShell.tsx',
  'apps/nsh/src/features/conversation/InlineComposer.tsx',
  'apps/nsh/src/ui/composer-editor.tsx',
  'apps/nsh/src/ui/trace-disclosure.tsx',
  'apps/nsh/src/lib/composer-layout.ts',
]);

export function canExemptRelativeImportRelocation(filePath) {
  const normalized = filePath.replaceAll('\\', '/').replace(/^\.\//, '');
  if (NEVER_EXEMPT_IMPORT_FILES.has(normalized)) return false;
  if (NEVER_EXEMPT_IMPORT_PREFIXES.some((prefix) => normalized.startsWith(prefix))) return false;
  return isPromptApprovalPath(normalized);
}

function diffForFile(rootDir, baseRef, filePath) {
  const range = baseRef ? `${baseRef}...HEAD` : 'origin/main...HEAD';
  return execFileSync('git', ['diff', '-U0', range, '--', filePath], {
    cwd: rootDir,
    encoding: 'utf8',
    maxBuffer: 16 * 1024 * 1024,
    stdio: ['ignore', 'pipe', 'pipe'],
  });
}

function diffForCiWorkflow(rootDir, baseRef) {
  return diffForFile(rootDir, baseRef, '.github/workflows/ci.yml');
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
  fetchCommitPulls = fetchCommitPullsViaGh,
  log = (msg) => console.log(msg),
  error = (msg) => console.error(msg),
} = {}) {
  let changedFiles;
  try {
    changedFiles = changedFilesOf(rootDir, baseRef);
  } catch (err) {
    error(`[prompt-approval-gate] FAIL: unable to list changed files: ${err.message}`);
    return { code: 2, ok: false };
  }
  let newUiComponents;
  try {
    newUiComponents = detectNewUiComponents({ rootDir, baseRef, changedFiles });
  } catch (err) {
    error(`[prompt-approval-gate] FAIL: unable to inspect new UI components: ${err.message}`);
    return { code: 2, ok: false };
  }
  let regressionTests;
  try {
    regressionTests = weakenedRegressionTests({ rootDir, baseRef, changedFiles });
  } catch (err) {
    error(`[prompt-approval-gate] FAIL: unable to inspect regression tests: ${err.message}`);
    return { code: 2, ok: false };
  }
  const newUiFileSet = new Set(newUiComponents.map((c) => c.file));
  const rawProtected = [
    ...new Set([...changedFiles.filter(isPromptApprovalPath), ...newUiFileSet, ...regressionTests]),
  ];
  const exemptedImports = [];
  const protectedChanged = [];
  for (const file of rawProtected) {
    if (!newUiFileSet.has(file) && canExemptRelativeImportRelocation(file)) {
      try {
        if (isRelativeImportRelocationOnlyDiff(diffForFile(rootDir, baseRef, file))) {
          exemptedImports.push(file);
          continue;
        }
      } catch {}
    }
    protectedChanged.push(file);
  }
  if (protectedChanged.length === 0) {
    const exemptNote =
      exemptedImports.length > 0
        ? `; relative-import-relocation exempt: ${exemptedImports.join(', ')}`
        : '';
    log(
      `[prompt-approval-gate] PASS (no owner-approved files changed; files=${changedFiles.length}${exemptNote})`,
    );
    return { code: 0, ok: true, exemptedImports };
  }
  const effectiveChangedFiles =
    exemptedImports.length > 0
      ? changedFiles.filter((file) => !exemptedImports.includes(file))
      : changedFiles;
  if (protectedChanged.length === 1 && protectedChanged[0] === '.github/workflows/ci.yml') {
    try {
      const ciDiff = diffForCiWorkflow(rootDir, baseRef);
      if (isSafeCiTuningOnlyDiff(ciDiff)) {
        log('[prompt-approval-gate] PASS (safe CI shard/cache tuning only)');
        return { code: 0, ok: true };
      }
    } catch {}
  }

  if (eventName === 'merge_group') {
    if (!repo) {
      error(
        '[prompt-approval-gate] FAIL: owner-approved files changed in merge_group but GITHUB_REPOSITORY is not set',
      );
      return { code: 2, ok: false };
    }
    let commits;
    try {
      commits = protectedCommitsOf(rootDir, baseRef, protectedChanged);
    } catch (err) {
      error(
        `[prompt-approval-gate] FAIL: unable to list merge_group commits touching owner-approved files: ${err.message}`,
      );
      return { code: 2, ok: false };
    }
    if (commits.length === 0) {
      error(
        `[prompt-approval-gate] FAIL: owner-approved files changed in merge_group (${protectedChanged.join(', ')}) but no commits could be attributed`,
      );
      return { code: 2, ok: false };
    }
    const prSet = new Set();
    for (const commit of commits) {
      let prs;
      try {
        prs = resolvePrNumbersForCommit({ repo, commit, fetchCommitPulls });
      } catch (err) {
        error(
          `[prompt-approval-gate] FAIL: unable to resolve PR for merge_group commit ${commit.sha.slice(0, 12)}: ${err.message}`,
        );
        return { code: 2, ok: false };
      }
      if (prs.length === 0) {
        error(
          `[prompt-approval-gate] FAIL: unable to attribute merge_group commit ${commit.sha.slice(0, 12)} touching owner-approved files to any pull request`,
        );
        return { code: 2, ok: false };
      }
      for (const n of prs) prSet.add(String(n));
    }
    const prNumbers = [...prSet];
    const unapproved = [];
    for (const num of prNumbers) {
      let labels;
      try {
        labels = fetchLabels({ repo, prNumber: num });
      } catch (err) {
        error(
          `[prompt-approval-gate] FAIL: unable to read labels of ${repo}#${num}: ${err.message}`,
        );
        return { code: 2, ok: false };
      }
      const res = evaluatePromptApproval({
        changedFiles: effectiveChangedFiles,
        labels,
        newUiComponents,
        regressionTests,
      });
      if (!res.ok) unapproved.push(num);
    }
    if (unapproved.length > 0) {
      const uiHint =
        newUiComponents.length > 0
          ? `; new UI component(s): ${formatNewUiComponentSummary(newUiComponents)}`
          : '';
      error(
        `[prompt-approval-gate] FAIL: merge_group PR(s) ${unapproved.map((n) => `#${n}`).join(', ')} modified owner-approved files (${protectedChanged.join(', ')})${uiHint} without the "${APPROVAL_LABEL}" label (see docs/ops/prompts.md; re-run \`node scripts/gates/prompt-approval-gate.mjs\`)`,
      );
      return { code: 1, ok: false };
    }
    log(
      `[prompt-approval-gate] PASS (merge_group: label "${APPROVAL_LABEL}" verified on PR(s) ${prNumbers.map((n) => `#${n}`).join(', ')}; files=${protectedChanged.length})`,
    );
    return { code: 0, ok: true };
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

  const result = evaluatePromptApproval({
    changedFiles: effectiveChangedFiles,
    labels,
    newUiComponents,
    regressionTests,
  });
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
