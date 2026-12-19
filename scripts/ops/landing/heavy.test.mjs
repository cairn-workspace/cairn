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

test('heavy.sh spills after HEAVY_SPILL_AFTER even when placement returns wait and classifies vitest as vitest', () => {
  withFakeWorktree(({ tmp, fakeWt, fakeMini, stateDir }) => {
    const opsDir = path.join(tmp, 'ops');
    fs.mkdirSync(opsDir, { recursive: true });
    const copiedHeavy = path.join(opsDir, 'heavy.sh');
    fs.copyFileSync(heavySh, copiedHeavy);
    fs.chmodSync(copiedHeavy, 0o755);
    const kindLog = path.join(tmp, 'placement-args.log');
    fs.writeFileSync(
      path.join(opsDir, 'placement.mjs'),
      `import fs from 'node:fs';\nfs.appendFileSync(${JSON.stringify(kindLog)}, process.argv.slice(2).join(' ') + '\\n');\nconsole.log('wait');\n`,
    );
    const res = spawnSync('/bin/sh', [copiedHeavy, 'vitest', 'run', 'wait-spill.test.ts'], {
      cwd: fakeWt,
      encoding: 'utf8',
      timeout: 8_000,
      env: {
        ...process.env,
        CAIRN_HEAVY_STATE_DIR: stateDir,
        HEAVY_MIN_FREE_MB: '1',
        HEAVY_SPILL_AFTER: '1',
        CAIRN_MINI_RUN: fakeMini,
      },
    });
    assert.equal(
      res.status,
      0,
      `expected wait-spill exit 0, got ${res.status} (signal=${res.signal}): ${res.stderr}`,
    );
    assert.match(res.stdout, /SPILLED:.*vitest run wait-spill\.test\.ts/);
    const loggedArgs = fs.readFileSync(kindLog, 'utf8');
    assert.match(loggedArgs, /--kind vitest\b/, `expected vitest job kind, got: ${loggedArgs}`);
  });
});

test('heavy.sh broadens spillable() to pnpm/vite build, node --test, slice-check, and single-spec playwright', () => {
  withFakeWorktree(({ fakeWt, fakeMini, stateDir }) => {
    const baseEnv = {
      ...process.env,
      CAIRN_HEAVY_STATE_DIR: stateDir,
      CAIRN_DISABLE_PLACEMENT: '1',
      HEAVY_MIN_FREE_MB: '1',
      HEAVY_MAX_LOAD: '0.0001',
      HEAVY_SPILL_AFTER: '1',
      CAIRN_MINI_RUN: fakeMini,
    };

    for (const args of [
      ['pnpm', 'build'],
      ['vite', 'build'],
      ['node', '--test', 'scripts/ops/deploy/placement.test.mjs'],
      ['node', 'scripts/ops/slice-check.mjs', '--slice', 's191'],
      ['playwright', 'test', 'apps/web/e2e/threads.spec.ts'],
    ]) {
      const res = spawnSync('/bin/sh', [heavySh, ...args], {
        cwd: fakeWt,
        encoding: 'utf8',
        timeout: 15_000,
        env: baseEnv,
      });
      assert.equal(
        res.status,
        0,
        `expected spill for ${args.join(' ')}, got ${res.status}: ${res.stderr}`,
      );
      assert.match(res.stdout, /SPILLED:/, `expected SPILLED for ${args.join(' ')}`);
    }
  });
});

test('heavy.sh enforces HEAVY_JOB_TIMEOUT_SEC on runaway local commands', () => {
  withFakeWorktree(({ fakeWt, fakeMini, stateDir }) => {
    const res = spawnSync(
      '/bin/sh',
      [heavySh, process.execPath, '-e', 'setTimeout(() => {}, 10000)'],
      {
        cwd: fakeWt,
        encoding: 'utf8',
        timeout: 10_000,
        env: {
          ...process.env,
          CAIRN_HEAVY_STATE_DIR: stateDir,
          CAIRN_DISABLE_PLACEMENT: '1',
          CAIRN_DISABLE_LANES_SLICE: '1',
          HEAVY_MIN_FREE_MB: '1',
          HEAVY_MAX_LOAD: '9999',
          HEAVY_SPILL_AFTER: '1',
          HEAVY_JOB_TIMEOUT_SEC: '1',
          CAIRN_MINI_RUN: fakeMini,
        },
      },
    );
    assert.notEqual(
      res.status,
      0,
      'expected timeout to terminate runaway command with non-zero exit',
    );
  });
});

test('heavy.sh uses mkdir lockdir fallback cleanly when flock is missing from PATH', () => {
  withFakeWorktree(({ tmp, fakeWt, fakeMini, stateDir }) => {
    const binDir = path.join(tmp, 'no-flock-bin');
    fs.mkdirSync(binDir, { recursive: true });
    for (const cmd of [
      'sh',
      'uname',
      'awk',
      'mkdir',
      'cat',
      'kill',
      'rm',
      'printf',
      'sleep',
      'sysctl',
      'vm_stat',
      'nproc',
      'getconf',
      'perl',
    ]) {
      for (const dir of (process.env.PATH || '').split(path.delimiter)) {
        const candidate = path.join(dir, cmd);
        if (fs.existsSync(candidate)) {
          const target = path.join(binDir, cmd);
          if (!fs.existsSync(target)) {
            fs.symlinkSync(candidate, target);
          }
          break;
        }
      }
    }
    const res = spawnSync(
      '/bin/sh',
      [heavySh, process.execPath, '-e', 'console.log("NO_FLOCK_OK")'],
      {
        cwd: fakeWt,
        encoding: 'utf8',
        timeout: 15_000,
        env: {
          ...process.env,
          PATH: `${binDir}:${path.dirname(process.execPath)}`,
          CAIRN_HEAVY_STATE_DIR: stateDir,
          CAIRN_DISABLE_PLACEMENT: '1',
          CAIRN_DISABLE_LANES_SLICE: '1',
          HEAVY_SLOTS: '2',
          HEAVY_MIN_FREE_MB: '1',
          HEAVY_MAX_LOAD: '9999',
          HEAVY_SPILL_AFTER: '1',
          CAIRN_MINI_RUN: fakeMini,
        },
      },
    );
    assert.equal(res.status, 0, `expected exit 0, got ${res.status}: ${res.stderr}`);
    assert.match(res.stdout, /NO_FLOCK_OK/);
    assert.equal(fs.existsSync(path.join(stateDir, 'heavy-1.lockdir')), false);
  });
});
