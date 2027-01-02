import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import test from 'node:test';
import {
  APPROVAL_LABEL,
  evaluatePromptApproval,
  findNewUiComponentsInDiff,
  isPromptApprovalPath,
  isSafeCiTuningOnlyDiff,
  runPromptApprovalGate,
} from './prompt-approval-gate.mjs';

const REPO_ROOT = resolve(import.meta.dirname, '../..');

function git(cwd, args) {
  return execFileSync('git', args, {
    cwd,
    encoding: 'utf8',
    env: {
      ...process.env,
      GIT_AUTHOR_NAME: 'test',
      GIT_AUTHOR_EMAIL: 'test@example.com',
      GIT_COMMITTER_NAME: 'test',
      GIT_COMMITTER_EMAIL: 'test@example.com',
    },
  }).trim();
}

function write(dir, rel, text) {
  mkdirSync(dirname(join(dir, rel)), { recursive: true });
  writeFileSync(join(dir, rel), text);
}

function repoWithChange(t, change) {
  const dir = mkdtempSync(join(tmpdir(), 'cairn-prompt-approval-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  git(dir, ['init', '-b', 'main']);
  write(dir, 'packages/shared/src/prompts/task.ts', "export const A = 'a';\n");
  write(dir, 'apps/server/src/prompts/worker.ts', "export const B = 'b';\n");
  write(dir, 'README.md', 'readme\n');
  git(dir, ['add', '.']);
  git(dir, ['commit', '-m', 'base']);
  const base = git(dir, ['rev-parse', 'HEAD']);
  change(dir);
  git(dir, ['add', '-A']);
  git(dir, ['commit', '-m', 'change']);
  return { dir, base };
}

function quietRun(options) {
  const lines = [];
  const outcome = runPromptApprovalGate({
    log: (msg) => lines.push(msg),
    error: (msg) => lines.push(msg),
    ...options,
  });
  return { ...outcome, output: lines.join('\n') };
}

test('a modified prompt registry file without the approved label fails', () => {
  const result = evaluatePromptApproval({
    changedFiles: ['packages/shared/src/prompts/task.ts', 'apps/server/src/app.ts'],
    labels: ['size:S'],
  });
  assert.equal(result.ok, false);
  assert.deepEqual(result.protectedFiles, ['packages/shared/src/prompts/task.ts']);
  assert.match(result.reason, /approved/);
});

test('coordinator wake prompt templates stay free of DB imports while data assembly stays unprotected', () => {
  const templateRel = 'apps/server/src/prompts/coordinator-wakes.ts';
  const assemblyRel = 'apps/server/src/runtime/coordinator/prompts.ts';
  assert.equal(isPromptApprovalPath(templateRel), true);
  assert.equal(isPromptApprovalPath(assemblyRel), false);
  const templateSrc = readFileSync(join(REPO_ROOT, templateRel), 'utf8');
  assert.doesNotMatch(templateSrc, /drizzle-orm|db\/client|db\/schema|\.\.\/services\//);
  const assemblySrc = readFileSync(join(REPO_ROOT, assemblyRel), 'utf8');
  assert.match(assemblySrc, /\.\.\/\.\.\/prompts\/coordinator-wakes\.js/);
});

test('a modified prompt registry file with the approved label passes', () => {
  const result = evaluatePromptApproval({
    changedFiles: ['apps/server/src/prompts/coordinator.ts'],
    labels: ['size:S', APPROVAL_LABEL],
  });
  assert.equal(result.ok, true);
  assert.deepEqual(result.protectedFiles, ['apps/server/src/prompts/coordinator.ts']);
});

test('an unrelated change without any label passes', () => {
  const result = evaluatePromptApproval({
    changedFiles: ['apps/server/src/app.ts', 'README.md'],
    labels: [],
  });
  assert.equal(result.ok, true);
  assert.deepEqual(result.protectedFiles, []);
});

test('the gate script itself is protected by the same label', () => {
  assert.equal(
    evaluatePromptApproval({ changedFiles: ['scripts/gates/prompt-approval-gate.mjs'], labels: [] })
      .ok,
    false,
  );
});

test('workflow files under .github/workflows/ require the approved label', () => {
  assert.equal(
    evaluatePromptApproval({ changedFiles: ['.github/workflows/ci.yml'], labels: [] }).ok,
    false,
  );
  assert.equal(
    evaluatePromptApproval({
      changedFiles: ['.github/workflows/ci.yml'],
      labels: [APPROVAL_LABEL],
    }).ok,
    true,
  );
});

test('evaluation suite files under eval/ require the approved label (#8639)', () => {
  for (const path of ['eval/suites/coordinator/cases.json', 'eval/baselines/coordinator.json']) {
    assert.equal(isPromptApprovalPath(path), true, path);
    assert.equal(evaluatePromptApproval({ changedFiles: [path], labels: [] }).ok, false, path);
    assert.equal(
      evaluatePromptApproval({ changedFiles: [path], labels: [APPROVAL_LABEL] }).ok,
      true,
      path,
    );
  }
  for (const path of ['eval-notes.md', 'apps/server/src/eval/helper.ts']) {
    assert.equal(isPromptApprovalPath(path), false, path);
  }
});

test('only the registry directories and the gate script are protected, matched by exact prefix', () => {
  for (const path of [
    'packages/shared/src/prompts/index.ts',
    'packages/shared/src/prompts/nested/deep.ts',
    'apps/server/src/prompts/worker.ts',
    './apps/server/src/prompts/worker.ts',
    'scripts/gates/prompt-approval-gate.mjs',
    'scripts/gates/prompt-injection-boundary-gate.mjs',
    'scripts/gates/prompt-injection-boundary-gate.test.mjs',
    'apps/server/src/runtime/coordinator/oar-coordinator-supervisor/prompts.ts',
    'apps/server/src/prompts/coordinator-wakes.ts',
    'apps/server/src/runtime/coordinator/coordinator-inputs.ts',
    'apps/server/src/runtime/oar/oar-control-plane-hooks.ts',
    'apps/server/src/runtime/coordinator/oar-coordinator-mcp.ts',
    'packages/oar-runtime/src/mcp/mcp-tool-economy.ts',
    'apps/daemon/src/engine/oar/runner-accounts/login.ts',
    'apps/daemon/src/engine/oar/runner-accounts/probe.ts',
  ]) {
    assert.equal(isPromptApprovalPath(path), true, path);
  }
  for (const path of [
    'packages/shared/src/prompts.ts',
    'packages/shared/src/prompts-legacy/a.ts',
    'packages/shared/test/prompts/a.test.ts',
    'apps/server/src/runtime/coordinator/prompts.ts',
    'apps/server/src/runtime/coordinator/service.ts',
    'apps/daemon/src/prompts/a.ts',
    'scripts/gates/prompt-approval-gate.test.mjs',
  ]) {
    assert.equal(isPromptApprovalPath(path), false, path);
  }
});

test('architecture contract SSOT files require the approved label while docs/tla/ and routine implementation files stay open', () => {
  const lockedPaths = [
    'apps/server/src/runtime/coordinator/prompt-split.ts',
    'apps/server/src/state/projects/project-instructions.ts',
    'packages/shared/src/protocol/tool-names.ts',
    'packages/shared/src/tools/tool-surface.ts',
    'packages/shared/src/contracts/mcp-tiering.ts',
    'packages/oar-runtime/src/mcp/no-action-tool.ts',
    'apps/server/src/runtime/coordinator/communication-tools.ts',
    'packages/oar-runtime/src/engine/role-profile.ts',
    'packages/oar-runtime/src/engine/worker-safety.ts',
    'apps/server/src/runtime/coordinator/merge-authority.ts',
    'apps/server/src/runtime/coordinator/holding-updates.ts',
    'apps/server/src/runtime/coordinator/turn-outcome.ts',
    'apps/server/src/memory/memory-conflict.ts',
    'apps/server/src/memory/memory-prefix-cache.ts',
  ];
  for (const path of lockedPaths) {
    assert.equal(isPromptApprovalPath(path), true, path);
    assert.equal(evaluatePromptApproval({ changedFiles: [path], labels: [] }).ok, false, path);
    assert.equal(
      evaluatePromptApproval({ changedFiles: [path], labels: [APPROVAL_LABEL] }).ok,
      true,
      path,
    );
  }
  for (const path of [
    'docs/tla/runtime/Task.tla',
    'docs/tla/runtime/Task.cfg',
    'docs/tla/README.md',
    'apps/server/src/services/oar/worker-dispatch-core.ts',
    'apps/server/src/memory/memory-files.ts',
    'apps/server/src/app.ts',
  ]) {
    assert.equal(isPromptApprovalPath(path), false, path);
    assert.equal(evaluatePromptApproval({ changedFiles: [path], labels: [] }).ok, true, path);
  }
});

test('a label that only resembles approved does not count', () => {
  for (const label of ['Approved', 'approved ', 'not-approved', 'approved-by-bot']) {
    assert.equal(
      evaluatePromptApproval({ changedFiles: ['apps/server/src/prompts/a.ts'], labels: [label] })
        .ok,
      false,
      label,
    );
  }
});

test('the gate reads the pull request diff and fails without the label', (t) => {
  const { dir, base } = repoWithChange(t, (d) =>
    write(d, 'packages/shared/src/prompts/task.ts', "export const A = 'changed';\n"),
  );
  const asked = [];
  const outcome = quietRun({
    rootDir: dir,
    baseRef: base,
    eventName: 'pull_request',
    repo: 'o/r',
    prNumber: '7',
    fetchLabels: (args) => {
      asked.push(args);
      return ['size:S'];
    },
  });
  assert.equal(outcome.code, 1);
  assert.deepEqual(asked, [{ repo: 'o/r', prNumber: '7' }]);
  assert.match(outcome.output, /packages\/shared\/src\/prompts\/task\.ts/);
});

test('the gate passes the same diff once the approved label is on the pull request', (t) => {
  const { dir, base } = repoWithChange(t, (d) =>
    write(d, 'apps/server/src/prompts/worker.ts', "export const B = 'changed';\n"),
  );
  const outcome = quietRun({
    rootDir: dir,
    baseRef: base,
    eventName: 'pull_request',
    repo: 'o/r',
    prNumber: '7',
    fetchLabels: () => [APPROVAL_LABEL],
  });
  assert.equal(outcome.code, 0, outcome.output);
});

test('moving a prompt file out of the registry still needs the label', (t) => {
  const { dir, base } = repoWithChange(t, (d) => {
    git(d, ['mv', 'packages/shared/src/prompts/task.ts', 'packages/shared/src/task-prompts.ts']);
  });
  const outcome = quietRun({
    rootDir: dir,
    baseRef: base,
    eventName: 'pull_request',
    repo: 'o/r',
    prNumber: '7',
    fetchLabels: () => [],
  });
  assert.equal(outcome.code, 1);
  assert.match(outcome.output, /packages\/shared\/src\/prompts\/task\.ts/);
});

test('an unrelated diff passes without reading labels', (t) => {
  const { dir, base } = repoWithChange(t, (d) => write(d, 'README.md', 'changed\n'));
  const outcome = quietRun({
    rootDir: dir,
    baseRef: base,
    eventName: 'pull_request',
    repo: 'o/r',
    prNumber: '7',
    fetchLabels: () => {
      throw new Error('labels must not be read');
    },
  });
  assert.equal(outcome.code, 0, outcome.output);
});

test('the gate fails closed when the labels cannot be read or the pull request is unknown', (t) => {
  const { dir, base } = repoWithChange(t, (d) =>
    write(d, 'apps/server/src/prompts/worker.ts', "export const B = 'changed';\n"),
  );
  const unreadable = quietRun({
    rootDir: dir,
    baseRef: base,
    eventName: 'pull_request',
    repo: 'o/r',
    prNumber: '7',
    fetchLabels: () => {
      throw new Error('HTTP 502');
    },
  });
  assert.equal(unreadable.code, 2);
  assert.match(unreadable.output, /HTTP 502/);

  const unknown = quietRun({
    rootDir: dir,
    baseRef: base,
    eventName: 'pull_request',
    repo: '',
    prNumber: '',
    fetchLabels: () => [APPROVAL_LABEL],
  });
  assert.equal(unknown.code, 2);
});

test('merge_group passes without API calls when no protected files changed', (t) => {
  const { dir, base } = repoWithChange(t, (d) => write(d, 'README.md', 'updated\n'));
  const outcome = quietRun({
    rootDir: dir,
    baseRef: base,
    eventName: 'merge_group',
    repo: 'o/r',
    fetchCommitPulls: () => {
      throw new Error('commits API must not be called');
    },
    fetchLabels: () => {
      throw new Error('labels must not be read');
    },
  });
  assert.equal(outcome.code, 0, outcome.output);
});

test('merge_group fails when a PR touching protected files lost its approved label', (t) => {
  const { dir, base } = repoWithChange(t, (d) =>
    write(d, 'packages/shared/src/prompts/task.ts', "export const A = 'unapproved';\n"),
  );
  const headSha = git(dir, ['rev-parse', 'HEAD']);
  const askedCommits = [];
  const askedLabels = [];
  const outcome = quietRun({
    rootDir: dir,
    baseRef: base,
    eventName: 'merge_group',
    repo: 'o/r',
    fetchCommitPulls: (args) => {
      askedCommits.push(args);
      return ['8294'];
    },
    fetchLabels: (args) => {
      askedLabels.push(args);
      return ['agent:gemini-web'];
    },
  });
  assert.equal(outcome.code, 1, outcome.output);
  assert.deepEqual(askedCommits, [{ repo: 'o/r', sha: headSha }]);
  assert.deepEqual(askedLabels, [{ repo: 'o/r', prNumber: '8294' }]);
  assert.match(outcome.output, /#8294/);
  assert.match(outcome.output, /packages\/shared\/src\/prompts\/task\.ts/);
});

test('merge_group passes when every PR touching protected files holds approved and ignores unrelated PRs in the batch', (t) => {
  const { dir, base } = repoWithChange(t, (d) =>
    write(d, 'apps/server/src/prompts/worker.ts', "export const B = 'approved';\n"),
  );
  const protectedSha = git(dir, ['rev-parse', 'HEAD']);
  write(dir, 'README.md', 'unrelated batch PR\n');
  git(dir, ['add', '-A']);
  git(dir, ['commit', '-m', 'docs: unrelated (#9002)']);
  const askedLabels = [];
  const outcome = quietRun({
    rootDir: dir,
    baseRef: base,
    eventName: 'merge_group',
    repo: 'o/r',
    fetchCommitPulls: ({ sha }) => (sha === protectedSha ? ['9001'] : ['9002']),
    fetchLabels: ({ prNumber }) => {
      askedLabels.push(prNumber);
      return prNumber === '9001' ? [APPROVAL_LABEL] : [];
    },
  });
  assert.equal(outcome.code, 0, outcome.output);
  assert.deepEqual(askedLabels, ['9001']);
});

test('merge_group resolves synthetic squash commit subject (#N) when commits API returns empty and still enforces live labels', (t) => {
  const { dir, base } = repoWithChange(t, (d) => {
    write(d, 'apps/server/src/prompts/worker.ts', "export const B = 'squash';\n");
  });
  git(dir, ['commit', '--amend', '-m', 'fix(prompts): update worker prompt (#8331)']);
  const blocked = quietRun({
    rootDir: dir,
    baseRef: base,
    eventName: 'merge_group',
    repo: 'o/r',
    fetchCommitPulls: () => [],
    fetchLabels: () => [],
  });
  assert.equal(blocked.code, 1, blocked.output);
  assert.match(blocked.output, /#8331/);

  const allowed = quietRun({
    rootDir: dir,
    baseRef: base,
    eventName: 'merge_group',
    repo: 'o/r',
    fetchCommitPulls: () => [],
    fetchLabels: ({ prNumber }) => (prNumber === '8331' ? [APPROVAL_LABEL] : []),
  });
  assert.equal(allowed.code, 0, allowed.output);
});

test('merge_group fails closed when commit PR cannot be resolved or repo is missing', (t) => {
  const { dir, base } = repoWithChange(t, (d) =>
    write(d, 'apps/server/src/prompts/worker.ts', "export const B = 'orphan';\n"),
  );
  const unresolvable = quietRun({
    rootDir: dir,
    baseRef: base,
    eventName: 'merge_group',
    repo: 'o/r',
    fetchCommitPulls: () => [],
    fetchLabels: () => [APPROVAL_LABEL],
  });
  assert.equal(unresolvable.code, 2, unresolvable.output);

  const missingRepo = quietRun({
    rootDir: dir,
    baseRef: base,
    eventName: 'merge_group',
    repo: '',
    fetchCommitPulls: () => ['8331'],
    fetchLabels: () => [APPROVAL_LABEL],
  });
  assert.equal(missingRepo.code, 2, missingRepo.output);
});

test('ci runs the gate on every pull request in verify-core and runs this test in ops-tests', () => {
  const ci = readFileSync(join(REPO_ROOT, '.github/workflows/ci.yml'), 'utf8');
  const verifyCore = ci.split('\n  verify-core:\n')[1]?.split(/\n {2}[a-z][\w-]*:\n/)[0] ?? '';
  const step = verifyCore
    .split('\n      - name: ')
    .find((s) => s.startsWith('Prompt approval gate'));
  assert.ok(step, 'verify-core has a Prompt approval gate step');
  assert.match(
    step,
    /if: github\.event_name == 'pull_request' \|\| github\.event_name == 'merge_group'\n/,
  );
  assert.match(step, /PREPUSH_BASE_SHA: \$\{\{ needs\.changes\.outputs\.base-sha \}\}/);
  assert.match(step, /PR_NUMBER: \$\{\{ github\.event\.pull_request\.number \}\}/);
  assert.match(step, /GH_TOKEN: \$\{\{ github\.token \}\}/);
  assert.match(step, /run: node scripts\/gates\/prompt-approval-gate\.mjs$/m);
  assert.match(verifyCore, /pull-requests: read/);
  const opsTests = ci.split('\n  ops-tests:\n')[1]?.split(/\n {2}[a-z][\w-]*:\n/)[0] ?? '';
  assert.match(opsTests, /scripts\/gates\/prompt-approval-gate\.test\.mjs/);
});

test('isSafeCiTuningOnlyDiff allows strictly shard/cache key edits and rejects logic/permission edits', () => {
  const shardOnlyDiff = [
    'diff --git a/.github/workflows/ci.yml b/.github/workflows/ci.yml',
    '--- a/.github/workflows/ci.yml',
    '+++ b/.github/workflows/ci.yml',
    '@@ -590 +590 @@',
    '-        shard: [1, 2, 3, 4]',
    '+        shard: [1, 2, 3, 4, 5, 6]',
  ].join('\n');
  assert.equal(isSafeCiTuningOnlyDiff(shardOnlyDiff), true);

  const cacheOnlyDiff = [
    '--- a/.github/workflows/ci.yml',
    '+++ b/.github/workflows/ci.yml',
    '-          key: nsh-release-old',
    '+          key: nsh-release-new',
    '+          restore-keys: |',
    '+            - nsh-release-linux',
  ].join('\n');
  assert.equal(isSafeCiTuningOnlyDiff(cacheOnlyDiff), true);

  const dangerousDiff = [
    '--- a/.github/workflows/ci.yml',
    '+++ b/.github/workflows/ci.yml',
    '-        shard: [1, 2, 3, 4]',
    '+        shard: [1, 2, 3, 4, 5, 6]',
    '+      permissions: write-all',
  ].join('\n');
  assert.equal(isSafeCiTuningOnlyDiff(dangerousDiff), false);

  assert.equal(isSafeCiTuningOnlyDiff(''), false);
});

test('protects apps/nsh/src/ui/trace-disclosure.tsx and its lock test via owner approved label', () => {
  for (const path of [
    'apps/nsh/src/ui/trace-disclosure.tsx',
    'scripts/gates/nsh-trace-disclosure-lock.test.mjs',
  ]) {
    assert.equal(isPromptApprovalPath(path), true, path);
    const blocked = evaluatePromptApproval({ changedFiles: [path], labels: [] });
    assert.equal(blocked.ok, false, path);
    const allowed = evaluatePromptApproval({ changedFiles: [path], labels: [APPROVAL_LABEL] });
    assert.equal(allowed.ok, true, path);
  }
});

test('protects apps/nsh/src/lib/platform/capabilities.ts via owner approved label', () => {
  assert.equal(isPromptApprovalPath('apps/nsh/src/lib/platform/capabilities.ts'), true);
  const blocked = evaluatePromptApproval({
    changedFiles: ['apps/nsh/src/lib/platform/capabilities.ts'],
    labels: [],
  });
  assert.equal(blocked.ok, false);
  const allowed = evaluatePromptApproval({
    changedFiles: ['apps/nsh/src/lib/platform/capabilities.ts'],
    labels: [APPROVAL_LABEL],
  });
  assert.equal(allowed.ok, true);
});

test('negative control: PR #8104 replay blocks new exported SettledQuestionReceiptRow without approved label', (t) => {
  const { dir, base } = repoWithChange(t, (d) => {
    write(
      d,
      'apps/nsh/src/features/conversation/QuestionPanel.tsx',
      'export function QuestionInConversation() { return null; }\n',
    );
  });
  const baseWithPanel = git(dir, ['rev-parse', 'HEAD']);
  write(
    dir,
    'apps/nsh/src/features/conversation/QuestionPanel.tsx',
    [
      'export function QuestionInConversation() { return null; }',
      'export function SettledQuestionReceiptRow() { return null; }',
      '',
    ].join('\n'),
  );
  git(dir, ['add', '.']);
  git(dir, ['commit', '-m', 'add receipt row']);
  assert.ok(base !== baseWithPanel);

  const blocked = quietRun({
    rootDir: dir,
    baseRef: baseWithPanel,
    eventName: 'pull_request',
    repo: 'o/r',
    prNumber: '8104',
    fetchLabels: () => [],
  });
  assert.equal(blocked.code, 1, blocked.output);
  assert.match(blocked.output, /SettledQuestionReceiptRow/);
  assert.match(blocked.output, /visual approval/);

  const allowed = quietRun({
    rootDir: dir,
    baseRef: baseWithPanel,
    eventName: 'pull_request',
    repo: 'o/r',
    prNumber: '8104',
    fetchLabels: () => [APPROVAL_LABEL],
  });
  assert.equal(allowed.code, 0, allowed.output);
});

test('negative control: blocks new local PascalCase component and new .tsx file under apps/nsh/src/', (t) => {
  const { dir } = repoWithChange(t, (d) => {
    write(
      d,
      'apps/nsh/src/features/conversation/ConversationChiefTranscript.tsx',
      'export function ConversationChiefTranscript() { return null; }\n',
    );
  });
  const baseWithTranscript = git(dir, ['rev-parse', 'HEAD']);
  write(
    dir,
    'apps/nsh/src/features/conversation/ConversationChiefTranscript.tsx',
    [
      'export function ConversationChiefTranscript() { return null; }',
      'function SneakyBottomCard() { return null; }',
      '',
    ].join('\n'),
  );
  write(
    dir,
    'apps/nsh/src/features/conversation/NewWidget.tsx',
    'export const NewWidget = () => null;\n',
  );
  git(dir, ['add', '.']);
  git(dir, ['commit', '-m', 'add local card and new widget']);

  const blocked = quietRun({
    rootDir: dir,
    baseRef: baseWithTranscript,
    eventName: 'pull_request',
    repo: 'o/r',
    prNumber: '9001',
    fetchLabels: () => [],
  });
  assert.equal(blocked.code, 1, blocked.output);
  assert.match(blocked.output, /SneakyBottomCard/);
  assert.match(blocked.output, /NewWidget\.tsx/);

  const mqBlocked = quietRun({
    rootDir: dir,
    baseRef: baseWithTranscript,
    eventName: 'merge_group',
    repo: 'o/r',
    fetchCommitPulls: () => ['9001'],
    fetchLabels: () => [],
  });
  assert.equal(mqBlocked.code, 1, mqBlocked.output);
  assert.match(mqBlocked.output, /SneakyBottomCard/);

  const mqAllowed = quietRun({
    rootDir: dir,
    baseRef: baseWithTranscript,
    eventName: 'merge_group',
    repo: 'o/r',
    fetchCommitPulls: () => ['9001'],
    fetchLabels: () => [APPROVAL_LABEL],
  });
  assert.equal(mqAllowed.code, 0, mqAllowed.output);
});

test('positive control: allows editing existing component, deleting a component, or adding *.test.tsx', () => {
  const findings = findNewUiComponentsInDiff({
    addedFiles: ['apps/nsh/src/features/conversation/Widget.test.tsx'],
    fileDiffs: {
      'apps/nsh/src/features/conversation/QuestionPanel.tsx': [
        '-export function QuestionInConversation(props: { a: number }) {',
        '+export function QuestionInConversation(props: { a: number; b?: string }) {',
        '-export function SettledQuestionReceiptRow() {',
        '-  return null;',
        '-}',
        '+const MAX_HEIGHT = 40;',
      ].join('\n'),
    },
  });
  assert.deepEqual(findings, []);
});

test('exempts pure relative import-path relocations on non-prompt protected files (#8440)', (t) => {
  const { dir, base } = repoWithChange(t, (root) => {
    write(
      root,
      'apps/server/src/runtime/coordinator/coordinator-inputs.ts',
      "import type { StepRow } from '../machines/step-row.js';\nexport const x = 1;\n",
    );
    write(
      root,
      'apps/server/src/runtime/coordinator/oar-coordinator-supervisor/prompts.ts',
      [
        "import { foo } from '../../conversations/compaction-state.js';",
        "import { formatMachinesRoutingPromptSection } from '../../machines/machine-health.js';",
        'export const P = foo;',
      ].join('\n'),
    );
  });

  // Relocation only (with biome-style alphabetical import reordering across hunks)
  write(
    dir,
    'apps/server/src/runtime/coordinator/coordinator-inputs.ts',
    "import type { StepRow } from '../../machines/step-row.js';\nexport const x = 1;\n",
  );
  write(
    dir,
    'apps/server/src/runtime/coordinator/oar-coordinator-supervisor/prompts.ts',
    [
      "import { formatMachinesRoutingPromptSection } from '../../../machines/machine-health.js';",
      "import { foo } from '../../conversations/compaction-state.js';",
      'export const P = foo;',
    ].join('\n'),
  );
  const baseReloc = git(dir, ['rev-parse', 'HEAD']);
  git(dir, ['add', '-A']);
  git(dir, ['commit', '-m', 'relocate machine imports']);

  const ok = quietRun({ rootDir: dir, baseRef: baseReloc, eventName: 'pull_request' });
  assert.equal(ok.code, 0, ok.output);
  assert.match(ok.output, /relative-import-relocation exempt/);

  // Negative control 1: changing a prompt/logic line alongside an import relocation MUST still fail
  write(
    dir,
    'apps/server/src/runtime/coordinator/oar-coordinator-supervisor/prompts.ts',
    [
      "import { formatMachinesRoutingPromptSection } from '../../../machines/machine-health.js';",
      "import { foo } from '../../conversations/compaction-state.js';",
      'export const P = "changed";',
    ].join('\n'),
  );
  git(dir, ['add', '-A']);
  git(dir, ['commit', '-m', 'also edit logic']);

  const blockedLogic = quietRun({
    rootDir: dir,
    baseRef: baseReloc,
    eventName: 'pull_request',
    repo: 'o/r',
    prNumber: '8440',
    fetchLabels: () => [],
  });
  assert.equal(blockedLogic.code, 1, blockedLogic.output);

  // Negative control 2: never exempt files under apps/server/src/prompts/ even for import-only edits
  write(
    dir,
    'apps/server/src/prompts/worker.ts',
    "import { x } from './helper.js';\nexport const B = x;\n",
  );
  git(dir, ['add', '-A']);
  git(dir, ['commit', '-m', 'add prompt import']);
  const basePrompt = git(dir, ['rev-parse', 'HEAD']);
  write(
    dir,
    'apps/server/src/prompts/worker.ts',
    "import { x } from '../prompts/helper.js';\nexport const B = x;\n",
  );
  git(dir, ['add', '-A']);
  git(dir, ['commit', '-m', 'relocate prompt dir import']);

  const blockedPrompt = quietRun({
    rootDir: dir,
    baseRef: basePrompt,
    eventName: 'pull_request',
    repo: 'o/r',
    prNumber: '8441',
    fetchLabels: () => [],
  });
  assert.equal(blockedPrompt.code, 1, blockedPrompt.output);
  assert.ok(base.length > 0);
});

const LOCKS = 'scripts/gates/regression-locks.json';

function lockedRepo(t, change) {
  const dir = mkdtempSync(join(tmpdir(), 'cairn-regression-locks-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  git(dir, ['init', '-b', 'main']);
  write(
    dir,
    LOCKS,
    JSON.stringify([
      { issue: '#1', keeps: 'a', tests: ['test/whole.test.ts'] },
      { issue: '#2', keeps: 'b', tests: ['test/shared.test.ts'], cases: ['stays fixed'] },
    ]),
  );
  write(dir, 'test/whole.test.ts', "test('one', () => {\n  expect(1).toBe(1);\n});\n");
  write(dir, 'test/shared.test.ts', "test('stays fixed', () => {});\ntest('other', () => {});\n");
  git(dir, ['add', '.']);
  git(dir, ['commit', '-m', 'base']);
  const base = git(dir, ['rev-parse', 'HEAD']);
  change(dir);
  git(dir, ['add', '-A']);
  git(dir, ['commit', '-m', 'change']);
  const run = (labels) =>
    quietRun({
      rootDir: dir,
      baseRef: base,
      eventName: 'pull_request',
      repo: 'o/r',
      prNumber: '1',
      fetchLabels: () => labels,
    });
  return run;
}

for (const [name, change, file] of [
  ['deletes', (dir) => rmSync(join(dir, 'test/whole.test.ts')), 'whole'],
  ['weakens', (dir) => write(dir, 'test/whole.test.ts', "test('one', () => {});\n"), 'whole'],
  [
    'drops a named case of',
    (dir) => write(dir, 'test/shared.test.ts', "test('other', () => {});\n"),
    'shared',
  ],
  [
    'takes the lock off and deletes',
    (dir) => {
      write(dir, LOCKS, '[]');
      rmSync(join(dir, 'test/whole.test.ts'));
    },
    'whole',
  ],
]) {
  test(`a pull request that ${name} the test of a fixed bug needs the owner`, (t) => {
    const run = lockedRepo(t, change);
    const refused = run([]);
    assert.equal(refused.code, 1);
    assert.match(refused.output, new RegExp(`test/${file}\\.test\\.ts`));
    assert.equal(run([APPROVAL_LABEL]).code, 0);
  });
}

test('the tests of fixed bugs can grow, and the rest of a shared file is free', (t) => {
  const run = lockedRepo(t, (dir) => {
    write(
      dir,
      'test/whole.test.ts',
      "test('one', () => {\n  expect(1).toBe(1);\n});\ntest('two', () => {});\n",
    );
    write(dir, 'test/shared.test.ts', "test('stays fixed', () => {});\n");
  });
  assert.equal(run([]).code, 0);
});

test('every locked test exists', () => {
  const locks = JSON.parse(readFileSync(join(REPO_ROOT, LOCKS), 'utf8'));
  assert.ok(locks.length > 0);
  for (const { issue, tests, cases = [] } of locks) {
    for (const file of tests) {
      const text = readFileSync(join(REPO_ROOT, file), 'utf8');
      for (const name of cases)
        assert.ok(text.includes(name), `${issue}: ${file} has no "${name}"`);
    }
  }
});
