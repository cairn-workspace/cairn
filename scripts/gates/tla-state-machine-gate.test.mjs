import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import {
  evaluateTlaStateMachineGate,
  findNoTlaChangeReason,
  isStatefulRuntimePath,
  isTlaSpecPath,
  runTlaStateMachineGate,
} from './tla-state-machine-gate.mjs';

function git(cwd, args) {
  execFileSync('git', args, { cwd, stdio: 'ignore' });
}

function makeTempRepo() {
  const dir = mkdtempSync(join(tmpdir(), 'tla-state-machine-gate-'));
  git(dir, ['init', '-b', 'main']);
  git(dir, ['config', 'user.email', 'test@cairn.local']);
  git(dir, ['config', 'user.name', 'Cairn Test']);
  mkdirSync(join(dir, 'apps/server/src/services/coordinator'), { recursive: true });
  mkdirSync(join(dir, 'docs/tla/runtime'), { recursive: true });
  writeFileSync(join(dir, 'apps/server/src/services/coordinator/loop.ts'), 'export const v = 1;\n');
  git(dir, ['add', '.']);
  git(dir, ['commit', '-m', 'base']);
  return dir;
}

test('isStatefulRuntimePath matches coordinator, oar, and nsh app-store runtime files only', () => {
  assert.equal(isStatefulRuntimePath('apps/server/src/services/coordinator/dispatch.ts'), true);
  assert.equal(isStatefulRuntimePath('apps/server/src/services/oar/session.ts'), true);
  assert.equal(isStatefulRuntimePath('apps/nsh/src/store/app-store/sync.ts'), true);
  assert.equal(
    isStatefulRuntimePath('apps/server/src/services/coordinator/dispatch.test.ts'),
    false,
  );
  assert.equal(isStatefulRuntimePath('apps/server/src/services/oar/types.ts'), false);
  assert.equal(isStatefulRuntimePath('apps/server/src/services/schedules/runner.ts'), false);
  assert.equal(isTlaSpecPath('docs/tla/runtime/CoordinatorLoop.tla'), true);
  assert.equal(isTlaSpecPath('docs/ops/verification-3-layer.md'), false);
});

test('negative control: fails with doc pointer and remediation when stateful path changed without TLA+ or opt-out', () => {
  const res = evaluateTlaStateMachineGate({
    changedFiles: ['apps/server/src/services/coordinator/dispatch.ts'],
    prBody: 'Refactored coordinator dispatch loop.',
  });
  assert.equal(res.ok, false);
  assert.match(res.reason, /docs\/ops\/verification-3-layer\.md/);
  assert.match(res.reason, /tla-inventory-gate\.test\.mjs/);
  assert.match(res.reason, /\[no-tla-change:/);
});

test('passes when docs/tla/ is updated alongside stateful runtime path', () => {
  const res = evaluateTlaStateMachineGate({
    changedFiles: [
      'apps/nsh/src/store/app-store/sync.ts',
      'docs/tla/runtime/BootstrapSnapshotRefresh.tla',
    ],
    prBody: 'Updated store sync and TLA+ model.',
  });
  assert.equal(res.ok, true);
  assert.deepEqual(res.tlaFiles, ['docs/tla/runtime/BootstrapSnapshotRefresh.tla']);
});

test('passes when explicit [no-tla-change: <reason>] justification is provided in PR body or comment', () => {
  assert.equal(
    findNoTlaChangeReason(['[no-tla-change: logging wording only]']),
    'logging wording only',
  );
  assert.equal(findNoTlaChangeReason(['[no-tla-change:   ]']), null);

  const fromBody = evaluateTlaStateMachineGate({
    changedFiles: ['apps/server/src/services/oar/session.ts'],
    prBody:
      'Adjusted log line. [no-tla-change: log message format only, no state transition change]',
  });
  assert.equal(fromBody.ok, true);

  const fromComment = evaluateTlaStateMachineGate({
    changedFiles: ['apps/server/src/services/oar/session.ts'],
    prBody: 'Small cleanup',
    prComments: ['[no-tla-change: pure helper extraction, transitions unchanged]'],
  });
  assert.equal(fromComment.ok, true);
});

test('passes for non-stateful paths and skips draft or merge_group events', () => {
  assert.equal(
    evaluateTlaStateMachineGate({ changedFiles: ['apps/server/src/routes/health.ts'] }).ok,
    true,
  );
  assert.equal(
    evaluateTlaStateMachineGate({
      changedFiles: ['apps/server/src/services/coordinator/dispatch.ts'],
      isDraft: true,
    }).skipped,
    true,
  );
  assert.equal(
    evaluateTlaStateMachineGate({
      changedFiles: ['apps/server/src/services/coordinator/dispatch.ts'],
      eventName: 'merge_group',
    }).skipped,
    true,
  );
});

test('end-to-end git repo run fails without evidence and passes with docs/tla/ change or opt-out', () => {
  const dir = makeTempRepo();
  try {
    writeFileSync(
      join(dir, 'apps/server/src/services/coordinator/loop.ts'),
      'export const v = 2;\n',
    );
    git(dir, ['add', '.']);
    git(dir, ['commit', '-m', 'change coordinator']);

    const errors = [];
    const failRun = runTlaStateMachineGate({
      rootDir: dir,
      baseRef: 'HEAD~1',
      prBody: 'No TLA note',
      log: () => {},
      error: (msg) => errors.push(msg),
    });
    assert.equal(failRun.code, 1);
    assert.match(errors.join('\n'), /docs\/ops\/verification-3-layer\.md/);

    const optOutRun = runTlaStateMachineGate({
      rootDir: dir,
      baseRef: 'HEAD~1',
      prBody: '[no-tla-change: constant rename only]',
      log: () => {},
      error: () => {},
    });
    assert.equal(optOutRun.code, 0);

    writeFileSync(join(dir, 'docs/tla/runtime/Loop.tla'), '---- MODULE Loop ----\n====\n');
    git(dir, ['add', '.']);
    git(dir, ['commit', '-m', 'add tla']);

    const tlaRun = runTlaStateMachineGate({
      rootDir: dir,
      baseRef: 'HEAD~2',
      prBody: 'Updated model',
      log: () => {},
      error: () => {},
    });
    assert.equal(tlaRun.code, 0);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
