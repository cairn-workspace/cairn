import { describe, expect, test, vi } from 'vitest';
import {
  type AwakeChildHandle,
  buildDarwinCaffeinateArgv,
  createAwakeController,
  parseAwakeMode,
} from '../src/node/client-host/awake.js';

function createFakeChild() {
  const exitHandlers: Array<(code: number | null, signal: NodeJS.Signals | null) => void> = [];
  const kill = vi.fn(() => {
    for (const cb of exitHandlers.splice(0)) cb(null, 'SIGTERM');
  });
  const handle: AwakeChildHandle = {
    kill,
    onExit(cb) {
      exitHandlers.push(cb);
    },
  };
  return {
    handle,
    kill,
    crash(code = 1) {
      for (const cb of exitHandlers.splice(0)) cb(code, null);
    },
  };
}

describe('client-host awake controller', () => {
  test('parses modes and builds darwin caffeinate argv', () => {
    expect(parseAwakeMode('off')).toBe('off');
    expect(parseAwakeMode('when_runner_active')).toBe('when_runner_active');
    expect(parseAwakeMode('always')).toBe('always');
    expect(parseAwakeMode('invalid')).toBeNull();

    expect(buildDarwinCaffeinateArgv(4242, 'screen-on')).toEqual(['-d', '-i', '-w', '4242']);
    expect(buildDarwinCaffeinateArgv(4242, 'lid-closed')).toEqual(['-s', '-i', '-w', '4242']);
  });

  test('spawns and kills caffeinate cleanly across mode, runner activity, exit hook, and errors', () => {
    const children: ReturnType<typeof createFakeChild>[] = [];
    const spawn = vi.fn(() => {
      const child = createFakeChild();
      children.push(child);
      return child.handle;
    });
    let exitHook: (() => void) | undefined;
    const unregisterExit = vi.fn();

    const controller = createAwakeController({
      platform: 'darwin',
      pid: 9001,
      profile: 'screen-on',
      spawner: { spawn },
      registerExitHook(cb) {
        exitHook = cb;
        return unregisterExit;
      },
    });

    expect(controller.getState()).toEqual({ mode: 'off', runnerActive: false, active: false });
    expect(controller.setMode('when_runner_active')).toEqual({ ok: true, active: false });
    expect(spawn).not.toHaveBeenCalled();

    expect(controller.setRunnerActive(true)).toEqual({ ok: true, active: true });
    expect(spawn).toHaveBeenCalledTimes(1);
    expect(spawn).toHaveBeenLastCalledWith('/usr/bin/caffeinate', ['-d', '-i', '-w', '9001']);

    expect(controller.setRunnerActive(false)).toEqual({ ok: true, active: false });
    expect(children[0]?.kill).toHaveBeenCalledTimes(1);

    expect(controller.setMode('always')).toEqual({ ok: true, active: true });
    expect(spawn).toHaveBeenCalledTimes(2);

    children[1]?.crash(1);
    expect(controller.getState().active).toBe(false);

    expect(controller.reconcile()).toEqual({ ok: true, active: true });
    expect(spawn).toHaveBeenCalledTimes(3);

    exitHook?.();
    expect(children[2]?.kill).toHaveBeenCalledTimes(1);
    expect(controller.getState().active).toBe(false);

    controller.dispose();
    expect(unregisterExit).toHaveBeenCalledTimes(1);
  });

  test('cleans up state when spawner throws', () => {
    const controller = createAwakeController({
      platform: 'darwin',
      pid: 1234,
      spawner: {
        spawn() {
          throw new Error('ENOENT caffeinate');
        },
      },
    });

    const result = controller.setMode('always');
    expect(result.ok).toBe(false);
    expect(result.active).toBe(false);
    expect(controller.getState().active).toBe(false);
  });

  test('uses non-darwin adapter contract or reports unsupported cleanly', () => {
    const acquire = vi.fn();
    const release = vi.fn();
    const withAdapter = createAwakeController({
      platform: 'linux',
      pid: 1234,
      nonDarwinAdapter: { acquire, release },
    });

    expect(withAdapter.setMode('always')).toEqual({ ok: true, active: true });
    expect(acquire).toHaveBeenCalledWith('screen-on');
    expect(withAdapter.setMode('off')).toEqual({ ok: true, active: false });
    expect(release).toHaveBeenCalledTimes(1);

    const unsupported = createAwakeController({ platform: 'linux', pid: 1234 });
    const res = unsupported.setMode('always');
    expect(res.ok).toBe(false);
    expect(res.active).toBe(false);
    expect(unsupported.setMode('off')).toEqual({ ok: true, active: false });
  });
  test('rejects non-positive and non-integer pids in buildDarwinCaffeinateArgv', () => {
    expect(() => buildDarwinCaffeinateArgv(0)).toThrow(RangeError);
    expect(() => buildDarwinCaffeinateArgv(-5)).toThrow(RangeError);
    expect(() => buildDarwinCaffeinateArgv(1.5)).toThrow(RangeError);
  });

  test('reconcile is idempotent while active and dispose blocks further activation or duplicate cleanup', () => {
    const spawn = vi.fn(() => createFakeChild().handle);
    const unregisterExit = vi.fn();
    const controller = createAwakeController({
      platform: 'darwin',
      pid: 4321,
      spawner: { spawn },
      registerExitHook: () => unregisterExit,
    });

    expect(controller.setMode('always')).toEqual({ ok: true, active: true });
    expect(controller.reconcile()).toEqual({ ok: true, active: true });
    expect(spawn).toHaveBeenCalledTimes(1);

    controller.dispose();
    controller.dispose();
    expect(unregisterExit).toHaveBeenCalledTimes(1);
    expect(controller.setMode('always')).toEqual({ ok: true, active: false });
    expect(spawn).toHaveBeenCalledTimes(1);
  });

  test('non-darwin adapter clears held state on release and handles acquire failures', () => {
    const acquire = vi.fn();
    const release = vi.fn();
    const controller = createAwakeController({
      platform: 'linux',
      pid: 1234,
      nonDarwinAdapter: { acquire, release },
    });

    expect(controller.setMode('always')).toEqual({ ok: true, active: true });
    expect(controller.setMode('off')).toEqual({ ok: true, active: false });
    expect(controller.getState().active).toBe(false);
    expect(controller.setMode('off')).toEqual({ ok: true, active: false });
    expect(release).toHaveBeenCalledTimes(1);

    const failing = createAwakeController({
      platform: 'linux',
      pid: 1234,
      nonDarwinAdapter: {
        acquire() {
          throw new Error('dbus unavailable');
        },
        release: vi.fn(),
      },
    });
    expect(failing.setMode('always')).toEqual({
      ok: false,
      active: false,
      reason: 'dbus unavailable',
    });
    expect(failing.getState().active).toBe(false);
  });
});
