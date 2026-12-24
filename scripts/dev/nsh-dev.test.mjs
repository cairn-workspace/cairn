import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import {
  assertIsolatedFromRelease,
  NSH_DEV_APP_ID,
  NSH_DEV_APP_NAME,
  NSH_DEV_DEFAULT_PORT,
  readDevPidState,
  resolveNshDevConfig,
  stopDevProcesses,
  writeDevPidState,
} from './nsh-dev.mjs';

test('resolves isolated Cairn Dev config with dev.cairn.nsh.dev, ~/.cairn-dev, hot reload, and dedicated port', () => {
  const cfg = resolveNshDevConfig({
    homeDir: '/Users/example',
    repoRoot: '/tmp/worktree',
  });
  assert.equal(cfg.appId, NSH_DEV_APP_ID);
  assert.equal(cfg.appName, NSH_DEV_APP_NAME);
  assert.equal(cfg.port, NSH_DEV_DEFAULT_PORT);
  assert.equal(cfg.devHome, '/Users/example/.cairn-dev');
  assert.equal(cfg.serverEnv.CAIRN_HOME, '/Users/example/.cairn-dev');
  assert.equal(cfg.clientEnv.NSH_APP_ID, 'dev.cairn.nsh.dev');
  assert.equal(cfg.clientEnv.NSH_HOT_RELOAD, '1');
  assert.doesNotThrow(() => assertIsolatedFromRelease(cfg, '/Users/example'));
});

test('refuses any config that collides with released app id, ~/.cairn, or prod port 8785', () => {
  const base = resolveNshDevConfig({ homeDir: '/Users/example', repoRoot: '/tmp/wt' });
  assert.throws(() =>
    assertIsolatedFromRelease({ ...base, appId: 'dev.cairn.nsh' }, '/Users/example'),
  );
  assert.throws(() =>
    assertIsolatedFromRelease({ ...base, devHome: '/Users/example/.cairn' }, '/Users/example'),
  );
  assert.throws(() => assertIsolatedFromRelease({ ...base, port: 8785 }, '/Users/example'));
});

test('persists server and client PIDs and stops both cleanly without leaving stale state', () => {
  const dir = mkdtempSync(join(tmpdir(), 'cairn-nsh-dev-'));
  try {
    const pidFile = join(dir, 'nsh-dev.pids.json');
    writeDevPidState(pidFile, { serverPid: 41001, clientPid: 41002, port: 8791 });
    assert.deepEqual(readDevPidState(pidFile), { serverPid: 41001, clientPid: 41002, port: 8791 });

    const killed = [];
    const result = stopDevProcesses(pidFile, (pid, signal) => {
      killed.push([pid, signal]);
    });
    assert.equal(result.stopped, true);
    assert.deepEqual(killed, [
      [41002, 'SIGTERM'],
      [41001, 'SIGTERM'],
    ]);
    assert.equal(readDevPidState(pidFile), null);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
