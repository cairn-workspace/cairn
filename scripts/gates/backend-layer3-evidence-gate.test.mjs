import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import {
  evaluateBackendLayer3Evidence,
  hasBackendCliMarker,
  hasCairnCliSnippet,
  hasForbiddenRawApiProof,
  isBackendRuntimePath,
  parseArgs,
  runBackendLayer3EvidenceGate,
} from './backend-layer3-evidence-gate.mjs';

function makeTempGitRepo(t) {
  const repoDir = mkdtempSync(join(tmpdir(), 'cairn-backend-l3-gate-'));
  t.after(() => rmSync(repoDir, { recursive: true, force: true }));
  const git = (args) =>
    execFileSync('git', args, {
      cwd: repoDir,
      encoding: 'utf8',
      env: {
        ...process.env,
        GIT_AUTHOR_NAME: 'Test',
        GIT_AUTHOR_EMAIL: 'test@example.com',
        GIT_COMMITTER_NAME: 'Test',
        GIT_COMMITTER_EMAIL: 'test@example.com',
      },
    }).trim();
  git(['init', '-b', 'main']);
  writeFileSync(join(repoDir, 'README.md'), 'base\n');
  git(['add', 'README.md']);
  git(['commit', '-m', 'init']);
  const baseSha = git(['rev-parse', 'HEAD']);
  return { repoDir, git, baseSha };
}

test('isBackendRuntimePath matches server and daemon runtime source files and excludes tests and types-only files', () => {
  assert.equal(isBackendRuntimePath('apps/server/src/routes/foo.ts'), true);
  assert.equal(isBackendRuntimePath('apps/daemon/src/runner/main.ts'), true);
  assert.equal(isBackendRuntimePath('apps/server/src/runtime/tasks/todos.mjs'), true);

  assert.equal(isBackendRuntimePath('apps/server/src/routes/foo.test.ts'), false);
  assert.equal(isBackendRuntimePath('apps/daemon/src/runner/main.spec.ts'), false);
  assert.equal(isBackendRuntimePath('apps/server/src/types.ts'), false);
  assert.equal(isBackendRuntimePath('apps/server/src/types/api.ts'), false);
  assert.equal(isBackendRuntimePath('apps/server/src/env.d.ts'), false);
  assert.equal(isBackendRuntimePath('apps/server/test/foo.test.ts'), false);
  assert.equal(isBackendRuntimePath('apps/nsh/src/components/Sidebar.tsx'), false);
  assert.equal(isBackendRuntimePath('scripts/gates/backend-layer3-evidence-gate.mjs'), false);
});

test('negative controls: missing marker fails, raw curl or fetch /api/ fails, real cairn CLI passes', () => {
  const noMarker = evaluateBackendLayer3Evidence({
    changedFiles: ['apps/server/src/routes/foo.ts'],
    prBody: 'Updated foo route with unit tests.',
  });
  assert.equal(noMarker.ok, false);
  assert.match(noMarker.reason, /backend-cli-verified/);

  const curlProof = evaluateBackendLayer3Evidence({
    changedFiles: ['apps/server/src/routes/foo.ts'],
    prBody: '[backend-cli-verified]\nRan `curl -s http://127.0.0.1:4100/api/health`',
  });
  assert.equal(curlProof.ok, false);
  assert.match(curlProof.reason, /curl|fetch/i);

  const fetchProof = evaluateBackendLayer3Evidence({
    changedFiles: ['apps/daemon/src/runner/loop.ts'],
    prBody: "[backend-cli-verified]\nVerified via `fetch('/api/health')`",
  });
  assert.equal(fetchProof.ok, false);
  assert.match(fetchProof.reason, /curl|fetch/i);

  const validCli = evaluateBackendLayer3Evidence({
    changedFiles: ['apps/server/src/routes/foo.ts'],
    prBody: '[backend-cli-verified]\n```bash\ncairn status\n```',
  });
  assert.equal(validCli.ok, true);
  assert.equal(hasBackendCliMarker([validCli.reason ? '[backend-cli-verified]' : '']), true);
  assert.equal(hasCairnCliSnippet(['`cairn status`']), true);
  assert.equal(hasForbiddenRawApiProof(['`cairn status`']), false);
});

test('honors no-runtime-behavior-change opt-out and skips draft or merge_group events', () => {
  const optOut = evaluateBackendLayer3Evidence({
    changedFiles: ['apps/server/src/runtime/tasks/todos.ts'],
    prBody: '[no-runtime-behavior-change: internal type extraction only]',
  });
  assert.equal(optOut.ok, true);
  assert.match(optOut.reason, /no-runtime-behavior-change/);

  const emptyOptOut = evaluateBackendLayer3Evidence({
    changedFiles: ['apps/server/src/runtime/tasks/todos.ts'],
    prBody: '[no-runtime-behavior-change:   ]',
  });
  assert.equal(emptyOptOut.ok, false);

  const draft = evaluateBackendLayer3Evidence({
    changedFiles: ['apps/server/src/routes/foo.ts'],
    prBody: '',
    isDraft: true,
  });
  assert.equal(draft.ok, true);
  assert.equal(draft.skipped, true);

  const mergeGroup = evaluateBackendLayer3Evidence({
    changedFiles: ['apps/server/src/routes/foo.ts'],
    prBody: '',
    eventName: 'merge_group',
  });
  assert.equal(mergeGroup.ok, true);
  assert.equal(mergeGroup.skipped, true);
});

test('parseArgs reads env defaults and CLI flags', () => {
  const opts = parseArgs(['--draft', '--event', 'pull_request'], {
    PREPUSH_BASE_SHA: 'abc1234',
    PR_BODY: '[backend-cli-verified] cairn status',
    GITHUB_REPOSITORY: 'cairn-workspace/cairn',
    PR_NUMBER: '7325',
  });
  assert.equal(opts.baseRef, 'abc1234');
  assert.equal(opts.isDraft, true);
  assert.equal(opts.eventName, 'pull_request');
  assert.equal(opts.repo, 'cairn-workspace/cairn');
  assert.equal(opts.prNumber, '7325');
});

test('runBackendLayer3EvidenceGate evaluates a real git diff end to end', (t) => {
  const { repoDir, git, baseSha } = makeTempGitRepo(t);
  mkdirSync(join(repoDir, 'apps/server/src/routes'), { recursive: true });
  writeFileSync(join(repoDir, 'apps/server/src/routes/foo.ts'), 'export const foo = 1;\n');
  git(['add', '.']);
  git(['commit', '-m', 'feat: add foo route']);

  const failLogs = [];
  const failed = runBackendLayer3EvidenceGate({
    rootDir: repoDir,
    baseRef: baseSha,
    eventName: 'pull_request',
    prBody: 'No verification marker here.',
    log: () => {},
    error: (msg) => failLogs.push(msg),
  });
  assert.equal(failed.code, 1);
  assert.equal(failed.ok, false);
  assert.ok(failLogs.some((line) => line.includes('[backend-layer3-evidence-gate] FAIL')));

  const passLogs = [];
  const passed = runBackendLayer3EvidenceGate({
    rootDir: repoDir,
    baseRef: baseSha,
    eventName: 'pull_request',
    prBody: '[backend-cli-verified]\nRan `cairn status` against isolated server.',
    log: (msg) => passLogs.push(msg),
    error: () => {},
  });
  assert.equal(passed.code, 0);
  assert.equal(passed.ok, true);
  assert.ok(passLogs.some((line) => line.includes('[backend-layer3-evidence-gate] PASS')));

  const rerun = runBackendLayer3EvidenceGate({
    rootDir: repoDir,
    baseRef: baseSha,
    eventName: 'pull_request',
    prBody: 'No verification marker here.',
    repo: 'cairn-workspace/cairn',
    prNumber: '123',
    fetchTexts: () => ({
      body: '[backend-cli-verified]\nRan `cairn status` against isolated server.',
      comments: [],
    }),
    log: () => {},
    error: () => {},
  });
  assert.equal(rerun.code, 0);
});

test('hasCairnCliSnippet accepts leading --home and --host target flags before a command and rejects flag-only invocations', () => {
  assert.equal(hasCairnCliSnippet(['$ cairn --host http://127.0.0.1:<port> ls --all']), true);
  assert.equal(hasCairnCliSnippet(['`cairn --host http://127.0.0.1:4100 ls --all`']), true);
  assert.equal(hasCairnCliSnippet(['`cairn --home /tmp/cairn-home status`']), true);
  assert.equal(hasCairnCliSnippet(['`cairn --home "/tmp/my home" status`']), true);
  assert.equal(hasCairnCliSnippet(["`cairn --home '/tmp/my home' status`"]), true);
  assert.equal(hasCairnCliSnippet(['`cairn --host=http://127.0.0.1:4100 ls --all`']), true);
  assert.equal(hasCairnCliSnippet(['`cairn --home=/tmp/cairn-home status`']), true);
  assert.equal(
    hasCairnCliSnippet(['$ cairn --home /tmp/cairn-home --host http://127.0.0.1:4100 ls --all']),
    true,
  );
  assert.equal(
    hasCairnCliSnippet(['$ cairn --host http://127.0.0.1:4100 --home /tmp/cairn-home status']),
    true,
  );

  assert.equal(hasCairnCliSnippet(['`cairn --host`']), false);
  assert.equal(hasCairnCliSnippet(['$ cairn --host']), false);
  assert.equal(hasCairnCliSnippet(['`cairn --home`']), false);
  assert.equal(hasCairnCliSnippet(['`cairn --host http://127.0.0.1:4100`']), false);
  assert.equal(hasCairnCliSnippet(['`cairn --host=http://127.0.0.1:4100`']), false);
  assert.equal(hasCairnCliSnippet(['`cairn --home /tmp/cairn-home`']), false);
  assert.equal(hasCairnCliSnippet(['`cairn --host --all`']), false);
  assert.equal(hasCairnCliSnippet(['cairn --host http://127.0.0.1:4100\nstatus']), false);
  assert.equal(hasCairnCliSnippet(['`cairn --unknown foo status`']), false);

  const validWithHost = evaluateBackendLayer3Evidence({
    changedFiles: ['apps/server/src/routes/foo.ts'],
    prBody: '[backend-cli-verified]\n```bash\n$ cairn --host http://127.0.0.1:<port> ls --all\n```',
  });
  assert.equal(validWithHost.ok, true);

  const flagOnly = evaluateBackendLayer3Evidence({
    changedFiles: ['apps/server/src/routes/foo.ts'],
    prBody: '[backend-cli-verified]\n```bash\n$ cairn --host\n```',
  });
  assert.equal(flagOnly.ok, false);
});
