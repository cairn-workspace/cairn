import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { runnerUnitName, type ServiceHost } from '../src/machine/runner-service.js';
import { statePaths, writeDaemonJson } from '../src/machine/state.js';
import { startRunner, stopRunner } from '../src/machine/supervisor.js';
import {
  CAIRN_RUNNER_PID_ENV,
  collectAncestorPids,
  defaultParentPidLookup,
  detectSelfUpgradeEscape,
  readDeferredSwapRequest,
  writeDeferredSwapRequest,
} from '../src/updater/escape-guard.js';
import { createRunnerSelfUpdater, SELF_UPDATE_EXIT_CODE } from '../src/updater/index.js';

const tempDirs: string[] = [];

function makeTempHome(): string {
  const dir = mkdtempSync(join(tmpdir(), 'cairn-escape-guard-'));
  tempDirs.push(dir);
  return dir;
}

function makeFakeHost(
  userHome: string,
  servicePid: number,
  onExec?: (cmd: string, args: readonly string[]) => void,
): ServiceHost {
  const unitDir = join(userHome, '.config', 'systemd', 'user');
  mkdirSync(unitDir, { recursive: true });
  writeFileSync(
    join(unitDir, `${runnerUnitName(userHome, userHome)}`),
    '# Managed by cairn start; cairn stop removes it.\n',
  );
  return {
    platform: 'linux',
    userHome,
    user: 'tester',
    uid: 1000,
    runtimeDir: join(userHome, 'run'),
    env: {},
    run: (cmd, args) => {
      onExec?.(cmd, args);
      if (cmd === 'systemctl' && args.includes('--property=MainPID')) {
        return { status: 0, stdout: `${servicePid}\n`, stderr: '' };
      }
      return { status: 0, stdout: '', stderr: '' };
    },
  };
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir) rmSync(dir, { recursive: true, force: true });
  }
});

describe('self-upgrade ancestor-PID escape guard', () => {
  it('detects direct and deep descendants on synthetic process trees without looping on cycles', () => {
    const parents = new Map<number, number | null>([
      [500, 400],
      [400, 300],
      [300, 200],
      [200, 1],
      [900, 901],
      [901, 900],
    ]);
    const lookup = (pid: number) => parents.get(pid) ?? null;

    expect(collectAncestorPids(500, lookup)).toEqual([400, 300, 200]);
    expect(collectAncestorPids(900, lookup)).toEqual([901]);

    const deepHit = detectSelfUpgradeEscape({
      targetPids: [200],
      callerPid: 500,
      env: {},
      readParentPid: lookup,
    });
    expect(deepHit).toEqual({
      insideRunner: true,
      matchedPid: 200,
      via: 'ancestor',
      targetPids: [200],
    });

    const envHit = detectSelfUpgradeEscape({
      targetPids: [200],
      callerPid: 888,
      env: { [CAIRN_RUNNER_PID_ENV]: '200' },
      readParentPid: lookup,
    });
    expect(envHit).toEqual({
      insideRunner: true,
      matchedPid: 200,
      via: 'env',
      targetPids: [200],
    });

    const external = detectSelfUpgradeEscape({
      targetPids: [200],
      callerPid: 900,
      env: {},
      readParentPid: lookup,
    });
    expect(external).toEqual({
      insideRunner: false,
      targetPids: [200],
    });
  });

  it('defers startRunner restart instead of killing active parent when invoked inside Runner', async () => {
    const home = makeTempHome();
    const runnerPid = 42420;
    const execCalls: Array<{ cmd: string; args: readonly string[] }> = [];
    const host = makeFakeHost(home, runnerPid, (cmd, args) => {
      execCalls.push({ cmd, args });
    });
    const parents = new Map<number, number | null>([
      [42425, 42422],
      [42422, runnerPid],
      [runnerPid, 1],
    ]);

    const result = await startRunner({
      home,
      runnerArgv: ['run'],
      cliPath: '/tmp/fake-cli.js',
      restart: true,
      host,
      callerPid: 42425,
      readParentPid: (pid) => parents.get(pid) ?? null,
    });

    expect(result.kind).toBe('deferred-swap');
    if (result.kind === 'deferred-swap') {
      expect(result.matchedRunnerPid).toBe(runnerPid);
      expect(result.via).toBe('ancestor');
      expect(existsSync(result.markerPath)).toBe(true);
      expect(result.message).toContain('deferred');
    }
    expect(execCalls.some((c) => c.args.includes('restart'))).toBe(false);
    const marker = readDeferredSwapRequest(home);
    expect(marker?.matchedRunnerPid).toBe(runnerPid);
    expect(marker?.via).toBe('ancestor');
  });

  it('still performs immediate restart for external CLI invocations outside Runner tree', async () => {
    const home = makeTempHome();
    const runnerPid = 42420;
    const execCalls: Array<{ cmd: string; args: readonly string[] }> = [];
    const host = makeFakeHost(home, runnerPid, (cmd, args) => {
      execCalls.push({ cmd, args });
    });
    const parents = new Map<number, number | null>([
      [99001, 99000],
      [99000, 1],
    ]);

    const result = await startRunner({
      home,
      runnerArgv: ['run'],
      cliPath: '/tmp/fake-cli.js',
      restart: true,
      host,
      callerPid: 99001,
      readParentPid: (pid) => parents.get(pid) ?? null,
    });

    expect(result.kind).toBe('service');
    expect(execCalls.some((c) => c.args.includes('restart'))).toBe(true);
    expect(readDeferredSwapRequest(home)).toBeNull();
  });

  it('refuses immediate stopRunner when invoked from inside the managed Runner', async () => {
    const home = makeTempHome();
    const runnerPid = 51510;
    writeDaemonJson(statePaths(home), { pid: runnerPid, startedAt: Date.now(), runner: 'cli' });
    const execCalls: Array<{ cmd: string; args: readonly string[] }> = [];
    const host = makeFakeHost(home, runnerPid, (cmd, args) => {
      execCalls.push({ cmd, args });
    });

    const result = await stopRunner(home, host, {
      callerPid: 51519,
      env: { [CAIRN_RUNNER_PID_ENV]: String(runnerPid) },
      readParentPid: () => null,
    });

    expect(result.stopped).toBe(false);
    expect(result.deferred).toBe(true);
    expect(result.matchedRunnerPid).toBe(runnerPid);
    expect(execCalls.some((c) => c.args.includes('disable'))).toBe(false);
    expect(readDeferredSwapRequest(home)?.matchedRunnerPid).toBe(runnerPid);
  });

  it('waits until idle before executing deferred swap via SELF_UPDATE_EXIT_CODE', async () => {
    const home = makeTempHome();
    let idle = false;
    const exitForSwap = vi.fn();
    const pauseClaims = vi.fn();
    const resumeClaims = vi.fn();

    writeDeferredSwapRequest(home, {
      requestedAt: 1_000,
      reason: 'in-runner restart deferred',
      targetVersion: null,
      callerPid: 70001,
      matchedRunnerPid: 70000,
      via: 'ancestor',
    });

    const updater = createRunnerSelfUpdater({
      cairnHome: home,
      currentVersion: '0.2.0',
      install: { supported: true, reason: null },
      isIdle: () => idle,
      pauseClaims,
      resumeClaims,
      exitForSwap,
    });

    await updater.tickDrain();
    expect(exitForSwap).not.toHaveBeenCalled();
    expect(pauseClaims).toHaveBeenCalledTimes(1);
    expect(readDeferredSwapRequest(home)).not.toBeNull();

    idle = true;
    await updater.tickDrain();
    expect(exitForSwap).toHaveBeenCalledWith(SELF_UPDATE_EXIT_CODE);
    expect(readDeferredSwapRequest(home)).toBeNull();
  });

  it('filters invalid targetPids and returns insideRunner=false when no valid target exists', () => {
    expect(
      detectSelfUpgradeEscape({
        targetPids: [null, undefined, 0, 1, -5, 2.5],
        callerPid: 1,
        env: {},
        readParentPid: () => null,
      }),
    ).toEqual({ insideRunner: false, targetPids: [] });

    expect(
      detectSelfUpgradeEscape({
        targetPids: [42000],
        callerPid: 99000,
        env: { [CAIRN_RUNNER_PID_ENV]: '1' },
        readParentPid: () => null,
      }),
    ).toEqual({ insideRunner: false, targetPids: [42000] });

    expect(
      detectSelfUpgradeEscape({
        targetPids: [1e20],
        callerPid: 99000,
        env: { [CAIRN_RUNNER_PID_ENV]: '100000000000000000000' },
        readParentPid: () => null,
      }),
    ).toEqual({ insideRunner: false, targetPids: [1e20] });
  });

  it('detects direct self-match when callerPid itself is a managed Runner PID', () => {
    expect(
      detectSelfUpgradeEscape({
        targetPids: [61000],
        callerPid: 61000,
        env: {},
        readParentPid: () => null,
      }),
    ).toEqual({
      insideRunner: true,
      matchedPid: 61000,
      via: 'ancestor',
      targetPids: [61000],
    });
  });

  it('defaultParentPidLookup rejects non-positive/non-integer PIDs and resolves current process parent on POSIX', () => {
    expect(defaultParentPidLookup(0)).toBeNull();
    expect(defaultParentPidLookup(1)).toBeNull();
    expect(defaultParentPidLookup(-4)).toBeNull();
    expect(defaultParentPidLookup(2.5)).toBeNull();
    if ((process.platform === 'linux' || process.platform === 'darwin') && process.ppid > 1) {
      expect(defaultParentPidLookup(process.pid)).toBe(process.ppid);
    }
  });
});
