import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const heavySh = process.env.CAIRN_HEAVY_SH || path.join(__dirname, 'heavy.sh');

function withFakeWorktree(fn) {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'heavy-test-'));
  try {
    const fakeWt = path.join(tmp, '.claude', 'worktrees', 'test-lane');
    fs.mkdirSync(fakeWt, { recursive: true });
    const fakeMini = path.join(tmp, 'mini-run.sh');
    fs.writeFileSync(fakeMini, '#!/bin/sh\necho "SPILLED:$*"\nexit 0\n', { mode: 0o755 });
    const stateDir = path.join(tmp, 'state');
    fn({ tmp, fakeWt, fakeMini, stateDir });
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
}

test('heavy.sh spills when CPU load exceeds HEAVY_MAX_LOAD', () => {
  withFakeWorktree(({ fakeWt, fakeMini, stateDir }) => {
    const res = spawnSync('/bin/sh', [heavySh, 'vitest', 'run', 'cpu.test.ts'], {
      cwd: fakeWt,
      encoding: 'utf8',
      timeout: 15_000,
      env: {
        ...process.env,
        CAIRN_HEAVY_STATE_DIR: stateDir,
        CAIRN_DISABLE_PLACEMENT: '1',
        HEAVY_MIN_FREE_MB: '1',
        HEAVY_MAX_LOAD: '0.0001',
        HEAVY_SPILL_AFTER: '1',
        CAIRN_MINI_RUN: fakeMini,
      },
    });
    assert.equal(res.status, 0, `expected spill exit 0, got ${res.status}: ${res.stderr}`);
    assert.match(res.stdout, /SPILLED:.*vitest run cpu\.test\.ts/);
  });
});

test('heavy.sh spills when free memory is below HEAVY_MIN_FREE_MB', () => {
  withFakeWorktree(({ fakeWt, fakeMini, stateDir }) => {
    const res = spawnSync('/bin/sh', [heavySh, 'vitest', 'run', 'mem.test.ts'], {
      cwd: fakeWt,
      encoding: 'utf8',
      timeout: 15_000,
      env: {
        ...process.env,
        CAIRN_HEAVY_STATE_DIR: stateDir,
        CAIRN_DISABLE_PLACEMENT: '1',
        HEAVY_MIN_FREE_MB: '999999999',
        HEAVY_SPILL_AFTER: '1',
        CAIRN_MINI_RUN: fakeMini,
      },
    });
    assert.equal(res.status, 0, `expected spill exit 0, got ${res.status}: ${res.stderr}`);
    assert.match(res.stdout, /SPILLED:.*vitest run mem\.test\.ts/);
  });
});

test('heavy.sh executes locally when memory and load are within budget', () => {
  withFakeWorktree(({ fakeWt, fakeMini, stateDir }) => {
    const res = spawnSync('/bin/sh', [heavySh, process.execPath, '-e', 'console.log("LOCAL_OK")'], {
      cwd: fakeWt,
      encoding: 'utf8',
      timeout: 15_000,
      env: {
        ...process.env,
        CAIRN_HEAVY_STATE_DIR: stateDir,
        CAIRN_DISABLE_PLACEMENT: '1',
        CAIRN_DISABLE_LANES_SLICE: '1',
        HEAVY_MIN_FREE_MB: '1',
        HEAVY_MAX_LOAD: '9999',
        HEAVY_SPILL_AFTER: '1',
        CAIRN_MINI_RUN: fakeMini,
      },
    });
    assert.equal(res.status, 0, `expected local exit 0, got ${res.status}: ${res.stderr}`);
    assert.match(res.stdout, /LOCAL_OK/);
  });
});
