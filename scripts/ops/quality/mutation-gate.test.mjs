import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { describe, it } from 'node:test';

import {
  appendMaxOldSpace,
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
});
