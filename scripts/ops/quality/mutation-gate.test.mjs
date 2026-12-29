import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { describe, it } from 'node:test';

import {
  appendMaxOldSpace,
  findCandidateTestsForFile,
  findTypeOnlyLineNumbers,
  mutationFailureReasons,
  runBuiltinDiffMutator,
  runCommandInProcessGroupSync,
} from './mutation-gate.mjs';

function isPidAlive(pid) {
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    return err?.code !== 'ESRCH';
  }
}

describe('mutation-gate process-group lifetime & heap bounds', () => {
  it('appendMaxOldSpace prepends --max-old-space-size=2048 once when absent', () => {
    assert.equal(appendMaxOldSpace('', 2048), '--max-old-space-size=2048');
    assert.equal(
      appendMaxOldSpace('--enable-source-maps', 2048),
      '--max-old-space-size=2048 --enable-source-maps',
    );
    assert.equal(appendMaxOldSpace('--max-old-space-size=1024', 2048), '--max-old-space-size=1024');
  });

  it('runCommandInProcessGroupSync kills background grandchildren on timeout', async () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'mutation-pgid-'));
    const pidFile = path.join(tmp, 'grandchild.pid');
    let recordedPid = 0;
    try {
      const res = runCommandInProcessGroupSync(
        'bash',
        ['-c', `sleep 60 & echo $! > "${pidFile}"; while true; do sleep 0.05; done`],
        { cwd: tmp, timeoutMs: 350, env: process.env },
      );
      assert.equal(res.timedOut, true, `expected timedOut=true, got ${JSON.stringify(res)}`);
      assert.equal(fs.existsSync(pidFile), true, 'expected grandchild pid file');
      recordedPid = Number.parseInt(fs.readFileSync(pidFile, 'utf8').trim(), 10);
      assert.ok(Number.isInteger(recordedPid) && recordedPid > 0);
      await new Promise((r) => setTimeout(r, 150));
      assert.equal(
        isPidAlive(recordedPid),
        false,
        `expected grandchild pid ${recordedPid} to be dead after process-group kill`,
      );
    } finally {
      if (recordedPid > 0) {
        try {
          process.kill(recordedPid, 'SIGKILL');
        } catch {}
      }
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });

  it('runBuiltinDiffMutator marks timed-out mutant and sweeps its grandchildren', async () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'mutation-builtin-pgid-'));
    const pidFile = path.join(tmp, 'mutant-grandchild.pid');
    const srcRel = 'apps/server/src/sample.ts';
    const srcAbs = path.join(tmp, srcRel);
    let recordedPid = 0;
    try {
      fs.mkdirSync(path.dirname(srcAbs), { recursive: true });
      fs.writeFileSync(srcAbs, 'export const flag = true;\n', 'utf8');
      const result = runBuiltinDiffMutator(tmp, [{ file: srcRel, start: 1, end: 1 }], {
        minScore: 60,
        maxMutants: 1,
        timeoutMs: 350,
        testCmd: `sleep 60 & echo $! > "${pidFile}"; while true; do sleep 0.05; done`,
      });
      assert.equal(result.report.files[srcRel].mutants[0]?.status, 'Timeout');
      assert.equal(fs.readFileSync(srcAbs, 'utf8'), 'export const flag = true;\n');
      recordedPid = Number.parseInt(fs.readFileSync(pidFile, 'utf8').trim(), 10);
      await new Promise((r) => setTimeout(r, 150));
      assert.equal(isPidAlive(recordedPid), false);
    } finally {
      if (recordedPid > 0) {
        try {
          process.kill(recordedPid, 'SIGKILL');
        } catch {}
      }
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });
});

describe('mutation-gate failure names the source no test file is paired with', () => {
  it('says no test file name contains the source base name', () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'mutation-unpaired-'));
    const srcRel = 'apps/server/src/services/handoff-sample.ts';
    try {
      fs.mkdirSync(path.join(tmp, 'apps/server/src/services'), { recursive: true });
      fs.mkdirSync(path.join(tmp, 'apps/server/test'), { recursive: true });
      fs.writeFileSync(path.join(tmp, srcRel), 'export const ready = true;\n', 'utf8');
      fs.writeFileSync(path.join(tmp, 'apps/server/test/other-machine.test.ts'), '', 'utf8');

      const { evaluation } = runBuiltinDiffMutator(tmp, [{ file: srcRel, start: 1, end: 1 }], {
        minScore: 60,
        maxMutants: 1,
      });

      assert.equal(evaluation.ok, false);
      assert.equal(evaluation.noCoverage, 1);
      assert.deepEqual(mutationFailureReasons(evaluation), [
        `no test file name contains "handoff-sample" (${srcRel})`,
      ]);
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });

  it('pairs refactored sub-modules via parent directory name or direct importer test', () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'mutation-submodule-'));
    try {
      const daemonSub = 'apps/daemon/src/oar-git-receipt/remote-landing.ts';
      fs.mkdirSync(path.dirname(path.join(tmp, daemonSub)), { recursive: true });
      fs.mkdirSync(path.join(tmp, 'apps/daemon/test'), { recursive: true });
      fs.writeFileSync(path.join(tmp, daemonSub), 'export const ok = true;\n', 'utf8');
      fs.writeFileSync(path.join(tmp, 'apps/daemon/test/oar-git-receipt.test.ts'), '', 'utf8');

      assert.deepEqual(findCandidateTestsForFile(tmp, daemonSub), {
        pkgDir: 'apps/daemon',
        tests: ['test/oar-git-receipt.test.ts'],
      });

      const serverSub = 'apps/server/src/services/oar/oar-stream-file-io.ts';
      const serverBarrel = 'apps/server/src/services/oar/oar-stream-store.ts';
      fs.mkdirSync(path.dirname(path.join(tmp, serverSub)), { recursive: true });
      fs.mkdirSync(path.join(tmp, 'apps/server/test'), { recursive: true });
      fs.writeFileSync(path.join(tmp, serverSub), 'export const read = true;\n', 'utf8');
      fs.writeFileSync(
        path.join(tmp, serverBarrel),
        "export { read } from './oar-stream-file-io.js';\n",
        'utf8',
      );
      fs.writeFileSync(
        path.join(tmp, 'apps/server/test/oar-store-behavior.test.ts'),
        "import { read } from '../src/services/oar/oar-stream-store.js';\n",
        'utf8',
      );

      assert.deepEqual(findCandidateTestsForFile(tmp, serverSub), {
        pkgDir: 'apps/server',
        tests: ['test/oar-store-behavior.test.ts'],
      });
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });
});

it('findCandidateTestsForFile prioritizes exact basename test match deterministically', () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'mutation-gate-exact-'));
  try {
    const testDir = path.join(tmp, 'packages/shared/test');
    fs.mkdirSync(testDir, { recursive: true });
    for (const name of [
      'agent-todo-stream.test.ts',
      'alpha-stream.test.ts',
      'beta-stream.test.ts',
      'stream-retry.test.ts',
      'stream.test.ts',
    ]) {
      fs.writeFileSync(path.join(testDir, name), '// test\n');
    }
    const found = findCandidateTestsForFile(tmp, 'packages/shared/src/protocol/stream.ts');
    assert.ok(found);
    assert.equal(found.tests[0], 'test/stream.test.ts');
    assert.deepEqual(found.tests, [
      'test/stream.test.ts',
      'test/agent-todo-stream.test.ts',
      'test/alpha-stream.test.ts',
    ]);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

it('findTypeOnlyLineNumbers includes continuation lines after type equals', () => {
  const lines = [
    'export type Outcome =',
    '  { ok: true; id?: string } | { ok: false; reason: string };',
    'export const active = true;',
  ];
  const typeLines = findTypeOnlyLineNumbers(lines);
  assert.equal(typeLines.has(1), true);
  assert.equal(typeLines.has(2), true);
  assert.equal(typeLines.has(3), false);
});

it('findCandidateTestsForFile prioritizes exact parent-dir test match ahead of hyphenated siblings', () => {
  const repoRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'mutation-gate-parent-exact-'));
  try {
    fs.mkdirSync(path.join(repoRoot, 'packages/shared/src/node/task-cli'), { recursive: true });
    fs.mkdirSync(path.join(repoRoot, 'packages/shared/test'), { recursive: true });
    fs.writeFileSync(
      path.join(repoRoot, 'packages/shared/src/node/task-cli/commands.ts'),
      'export const x = 1;\n',
    );
    for (const name of [
      'task-cli-args.test.ts',
      'task-cli-controls.test.ts',
      'task-cli-parity.test.ts',
      'task-cli.test.ts',
    ]) {
      fs.writeFileSync(path.join(repoRoot, 'packages/shared/test', name), 'export {};\n');
    }
    const found = findCandidateTestsForFile(
      repoRoot,
      'packages/shared/src/node/task-cli/commands.ts',
    );
    assert.deepEqual(found, {
      pkgDir: 'packages/shared',
      tests: [
        'test/task-cli.test.ts',
        'test/task-cli-args.test.ts',
        'test/task-cli-controls.test.ts',
      ],
    });
  } finally {
    fs.rmSync(repoRoot, { recursive: true, force: true });
  }
});
