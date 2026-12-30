import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, test, vi } from 'vitest';
import { createDesktopController, probeDesktop } from '../src/machine/desktop/desktop-stream.js';
import { parseCuaPermissionsStatus } from '../src/machine/desktop/desktop-stream-probe.js';
import {
  MACOS_ACCESSIBILITY_SETTINGS_URL,
  MACOS_SCREEN_RECORDING_SETTINGS_URL,
  type MacDesktopPermissions,
} from '../src/machine/desktop/desktop-stream-types.js';

describe('s139 macOS permission truth (unknown vs denied, grantTarget, nextStep, pane choice)', () => {
  const dirs: string[] = [];
  afterEach(() => {
    vi.useRealTimers();
    for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
  });

  test('never coerces cua-driver status=unknown / daemon_running=false into denied', () => {
    const parsed = parseCuaPermissionsStatus(
      JSON.stringify({
        daemon_running: false,
        status: 'unknown',
        reason:
          "No CuaDriver daemon is running under the driver's own identity (com.trycua.driver), so its real TCC status can't be read from this process.",
      }),
    );
    expect(parsed).toMatchObject({
      accessibility: 'unknown',
      screenRecording: 'unknown',
      daemonRunning: false,
    });
    expect(parsed?.accessibility).not.toBe('denied');
    expect(parsed?.screenRecording).not.toBe('denied');
  });

  test('reports grantTarget and nextStep=upgrade for outdated 0.38.0 with unknown status, and start-driver for 0.73.7', () => {
    const outdated = probeDesktop({
      platform: 'darwin',
      arch: 'arm64',
      env: {},
      cuaBinary: '/Applications/CuaDriver.app/Contents/MacOS/cua-driver',
      macPermissions: {
        accessibility: 'unknown',
        screenRecording: 'unknown',
        daemonRunning: false,
        detail: 'No CuaDriver daemon is running under com.trycua.driver',
      },
      macGrantTarget: {
        appName: 'CuaDriver',
        bundleId: 'com.trycua.driver',
        path: '/Applications/CuaDriver.app',
        version: '0.38.0',
      },
    });
    expect(outdated).toMatchObject({
      ready: false,
      reason: 'needs-permission',
      permissions: { accessibility: 'unknown', screenRecording: 'unknown' },
      grantTarget: {
        appName: 'CuaDriver',
        bundleId: 'com.trycua.driver',
        path: '/Applications/CuaDriver.app',
        version: '0.38.0',
      },
      nextStep: 'upgrade',
      install: { auto: true },
    });

    const modernUnknown = probeDesktop({
      platform: 'darwin',
      arch: 'arm64',
      env: {},
      cuaBinary: '/Applications/CuaDriver.app/Contents/MacOS/cua-driver',
      macPermissions: {
        accessibility: 'unknown',
        screenRecording: 'unknown',
        daemonRunning: false,
      },
      macGrantTarget: {
        appName: 'CuaDriver',
        bundleId: 'com.trycua.driver',
        path: '/Applications/CuaDriver.app',
        version: '0.73.7',
      },
    });
    expect(modernUnknown).toMatchObject({
      ready: false,
      reason: 'needs-permission',
      permissions: { accessibility: 'unknown', screenRecording: 'unknown' },
      nextStep: 'start-driver',
    });
    expect(modernUnknown.install).toBeUndefined();
  });

  test('reports grant-accessibility then grant-screen-recording then null when granted', () => {
    const target = {
      appName: 'CuaDriver',
      bundleId: 'com.trycua.driver',
      path: '/Applications/CuaDriver.app',
      version: '0.73.7',
    };
    const needAx = probeDesktop({
      platform: 'darwin',
      arch: 'arm64',
      env: {},
      cuaBinary: '/Applications/CuaDriver.app/Contents/MacOS/cua-driver',
      macPermissions: { accessibility: 'denied', screenRecording: 'denied' },
      macGrantTarget: target,
    });
    expect(needAx.nextStep).toBe('grant-accessibility');

    const needScreen = probeDesktop({
      platform: 'darwin',
      arch: 'arm64',
      env: {},
      cuaBinary: '/Applications/CuaDriver.app/Contents/MacOS/cua-driver',
      macPermissions: { accessibility: 'granted', screenRecording: 'denied' },
      macGrantTarget: target,
    });
    expect(needScreen.nextStep).toBe('grant-screen-recording');

    const ready = probeDesktop({
      platform: 'darwin',
      arch: 'arm64',
      env: {},
      cuaBinary: '/Applications/CuaDriver.app/Contents/MacOS/cua-driver',
      macPermissions: { accessibility: 'granted', screenRecording: 'granted' },
      macGrantTarget: target,
    });
    expect(ready).toEqual({
      ready: true,
      permissions: { accessibility: 'granted', screenRecording: 'granted' },
      grantTarget: target,
      nextStep: null,
    });
  });

  test('openPermissionSettings opens the exact requested pane even when permissions are unknown and flips ready within 5s on grant', async () => {
    vi.useFakeTimers();
    const home = mkdtempSync(join(tmpdir(), 'cairn-s139-'));
    dirs.push(home);
    const opened: string[] = [];
    let currentPerms: MacDesktopPermissions = {
      accessibility: 'unknown',
      screenRecording: 'unknown',
    };
    let stateChanges = 0;

    const ctrl = createDesktopController({
      cairnHome: home,
      platform: 'darwin',
      arch: 'arm64',
      env: {},
      cuaBinaryOverride: '/Applications/CuaDriver.app/Contents/MacOS/cua-driver',
      macGrantTarget: {
        appName: 'CuaDriver',
        bundleId: 'com.trycua.driver',
        path: '/Applications/CuaDriver.app',
        version: '0.73.7',
      },
      readMacPermissions: async () => currentPerms,
      onStateChange: () => {
        stateChanges += 1;
      },
      execCommand: async (_cmd, args) => {
        if ((args[0] ?? '').startsWith('x-apple.systempreferences:')) {
          opened.push(args[0] ?? '');
        }
        return { stdout: '', stderr: '' };
      },
    });

    await ctrl.refresh();
    await ctrl.openPermissionSettings('screenRecording');
    await ctrl.openPermissionSettings('accessibility');
    expect(opened).toEqual([MACOS_SCREEN_RECORDING_SETTINGS_URL, MACOS_ACCESSIBILITY_SETTINGS_URL]);

    currentPerms = { accessibility: 'granted', screenRecording: 'granted' };
    await vi.advanceTimersByTimeAsync(2_000);
    expect(ctrl.current()).toMatchObject({
      ready: true,
      permissions: { accessibility: 'granted', screenRecording: 'granted' },
      nextStep: null,
    });
    expect(stateChanges).toBeGreaterThanOrEqual(1);
    await ctrl.close();
  });

  test('startDriver launches CuaDriver.app via open -g -a (never raw cua-driver serve) and flips unknown permissions to true state within 5s', async () => {
    vi.useFakeTimers();
    const home = mkdtempSync(join(tmpdir(), 'cairn-s142-'));
    dirs.push(home);
    const invocations: Array<{ cmd: string; args: string[] }> = [];
    let currentPerms: MacDesktopPermissions = {
      accessibility: 'unknown',
      screenRecording: 'unknown',
    };
    let stateChanges = 0;

    const ctrl = createDesktopController({
      cairnHome: home,
      platform: 'darwin',
      arch: 'arm64',
      env: {},
      cuaBinaryOverride: '/Applications/CuaDriver.app/Contents/MacOS/cua-driver',
      macGrantTarget: {
        appName: 'CuaDriver',
        bundleId: 'com.trycua.driver',
        path: '/Applications/CuaDriver.app',
        version: '0.73.7',
      },
      readMacPermissions: async () => currentPerms,
      onStateChange: () => {
        stateChanges += 1;
      },
      execCommand: async (cmd, args) => {
        invocations.push({ cmd, args: [...args] });
        return { stdout: '', stderr: '' };
      },
    });

    await ctrl.refresh();
    expect(ctrl.current()).toMatchObject({
      ready: false,
      permissions: { accessibility: 'unknown', screenRecording: 'unknown' },
      nextStep: 'start-driver',
    });
    expect(invocations).toEqual([
      { cmd: '/usr/bin/open', args: ['-g', '-a', '/Applications/CuaDriver.app'] },
    ]);

    invocations.length = 0;
    await ctrl.startDriver();
    expect(invocations).toEqual([
      { cmd: '/usr/bin/open', args: ['-g', '-a', '/Applications/CuaDriver.app'] },
    ]);
    for (const inv of invocations) {
      const joined = [inv.cmd, ...inv.args].join(' ');
      expect(joined).not.toContain('serve');
      expect(joined).not.toContain('cua-driver');
    }

    currentPerms = { accessibility: 'granted', screenRecording: 'granted' };
    await vi.advanceTimersByTimeAsync(2_000);
    expect(ctrl.current()).toMatchObject({
      ready: true,
      permissions: { accessibility: 'granted', screenRecording: 'granted' },
      nextStep: null,
    });
    expect(stateChanges).toBeGreaterThanOrEqual(1);
    await ctrl.close();
  });

  test('s268: bounds hung macOS permission probe with hard timeout instead of deadlocking', async () => {
    const home = mkdtempSync(join(tmpdir(), 'cairn-s268-timeout-'));
    dirs.push(home);
    const ctrl = createDesktopController({
      cairnHome: home,
      platform: 'darwin',
      arch: 'arm64',
      env: {},
      cuaBinaryOverride: '/Applications/CuaDriver.app/Contents/MacOS/cua-driver',
      permissionPollMs: 60_000,
      permissionProbeTimeoutMs: 120,
      readMacPermissions: () => new Promise(() => {}),
      execCommand: async () => ({ stdout: '', stderr: '' }),
    });
    try {
      const outcome = await Promise.race([
        ctrl.refresh().then(() => 'resolved'),
        new Promise<string>((resolve) => setTimeout(() => resolve('hung'), 2_000)),
      ]);
      expect(outcome).toBe('resolved');
      expect(ctrl.current()).toMatchObject({
        ready: false,
        reason: 'needs-permission',
      });
    } finally {
      await ctrl.close();
    }
  });

  test('s268: parseCuaPermissionsStatus accepts string enum permission values as well as booleans', () => {
    const parsed = parseCuaPermissionsStatus(
      JSON.stringify({
        status: 'ok',
        daemon_running: true,
        accessibility: 'granted',
        screen_recording: 'granted',
      }),
    );
    expect(parsed).toEqual({
      accessibility: 'granted',
      screenRecording: 'granted',
      daemonRunning: true,
    });
  });
});
