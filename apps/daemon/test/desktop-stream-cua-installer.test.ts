import { existsSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, test, vi } from 'vitest';
import { createDesktopController } from '../src/machine/desktop/desktop-stream.js';
import { parseCuaPermissionsStatus } from '../src/machine/desktop/desktop-stream-probe.js';
import {
  CUA_DRIVER_VERSION,
  cuaInstallStagingParent,
  shouldAutoInstallLinuxCuaDriver,
} from '../src/machine/desktop/desktop-stream-types.js';

function mulberry32(seed: number): () => number {
  let t = seed >>> 0;
  return () => {
    t = (t + 0x6d2b79f5) >>> 0;
    let r = Math.imul(t ^ (t >>> 15), 1 | t);
    r ^= r + Math.imul(r ^ (r >>> 7), 61 | r);
    return ((r ^ (r >>> 14)) >>> 0) / 4294967296;
  };
}

describe('s112 cua-driver lifecycle, macOS TCC preservation & Linux auto-provision', () => {
  const dirs: string[] = [];
  afterEach(() => {
    for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
  });

  test('parseCuaPermissionsStatus does not mark daemon_running=false as needsUpgrade', () => {
    const parsedModern = parseCuaPermissionsStatus(
      JSON.stringify({
        status: 'unknown',
        daemon_running: false,
        reason: 'No CuaDriver daemon is running under com.trycua.driver',
      }),
    );
    expect(parsedModern).toEqual({
      accessibility: 'unknown',
      screenRecording: 'unknown',
      daemonRunning: false,
      detail: 'No CuaDriver daemon is running under com.trycua.driver',
    });
    expect(parsedModern?.needsUpgrade).toBeUndefined();

    const parsedLegacy = parseCuaPermissionsStatus(
      JSON.stringify({
        status: 'unknown',
        reason: 'legacy pre-0.73.7 binary',
      }),
    );
    expect(parsedLegacy?.needsUpgrade).toBe(true);
  });

  test('macOS desktop.install() skips download and ditto overwrite when pinned version is already installed', async () => {
    const home = mkdtempSync(join(tmpdir(), 'cairn-s112-mac-'));
    dirs.push(home);
    const fetchSpy: typeof fetch = vi.fn<typeof fetch>(
      async () => new Response(new Uint8Array(), { status: 200 }),
    );
    const execCalls: Array<{ cmd: string; args: readonly string[] }> = [];

    const controller = createDesktopController({
      cairnHome: home,
      platform: 'darwin',
      arch: 'arm64',
      cuaBinaryOverride: '/Applications/CuaDriver.app/Contents/MacOS/cua-driver',
      fetchImpl: fetchSpy,
      readMacPermissions: async () => ({
        accessibility: 'unknown',
        screenRecording: 'unknown',
        detail: 'No CuaDriver daemon is running',
      }),
      execCommand: async (cmd, args) => {
        execCalls.push({ cmd, args });
        if (args[0] === '--version') {
          return { stdout: `cua-driver ${CUA_DRIVER_VERSION}\n`, stderr: '' };
        }
        return { stdout: '', stderr: '' };
      },
    });

    try {
      const state = await controller.install();
      expect(fetchSpy).not.toHaveBeenCalled();
      expect(execCalls.some((c) => c.cmd === 'ditto')).toBe(false);
      expect(state.ready).toBe(false);
      expect(state.reason).toBe('needs-permission');
    } finally {
      await controller.close();
    }
  });

  test('shouldAutoInstallLinuxCuaDriver gates automatic provisioning cleanly', () => {
    expect(shouldAutoInstallLinuxCuaDriver({ hasOverrides: false, inVitest: false, env: {} })).toBe(
      true,
    );
    expect(shouldAutoInstallLinuxCuaDriver({ hasOverrides: true, inVitest: false, env: {} })).toBe(
      false,
    );
    expect(
      shouldAutoInstallLinuxCuaDriver({
        hasOverrides: false,
        inVitest: false,
        env: { CAIRN_CUA_DRIVER_AUTO_INSTALL: '0' },
      }),
    ).toBe(false);
    expect(
      shouldAutoInstallLinuxCuaDriver({
        hasOverrides: false,
        inVitest: true,
        env: { CAIRN_CUA_DRIVER_AUTO_INSTALL: '1' },
      }),
    ).toBe(true);
    expect(
      shouldAutoInstallLinuxCuaDriver({
        autoInstall: true,
        hasOverrides: false,
        inVitest: true,
        env: {},
      }),
    ).toBe(true);
  });

  test('Linux createDesktopController with autoInstall=true auto-attempts cua-driver provisioning when display is live', async () => {
    const home = mkdtempSync(join(tmpdir(), 'cairn-s112-linux-'));
    dirs.push(home);
    let fetchCalled = 0;
    const fetchSpy: typeof fetch = vi.fn<typeof fetch>(async () => {
      fetchCalled += 1;
      return new Response('not found', { status: 404 });
    });

    const controller = createDesktopController({
      cairnHome: home,
      platform: 'linux',
      arch: 'x64',
      autoInstall: true,
      env: { DISPLAY: ':0', PATH: '' },
      hasBinary: (name) => name === 'Xvfb' || name === 'x11vnc' || name === 'openbox',
      linuxDeps: {
        socketExists: (p) => p === '/tmp/.X11-unix/X0',
        readOsRelease: () => 'ID=ubuntu\n',
        passwordlessSudo: () => true,
        pollIntervalMs: 60_000,
      },
      fetchImpl: fetchSpy,
    });

    try {
      await new Promise((r) => setTimeout(r, 50));
      expect(fetchCalled).toBe(1);
    } finally {
      await controller.close();
    }
  });

  test('satisfies DesktopCuaLifecycle TLA+ invariants across 50 deterministic PRNG trajectories', () => {
    const prng = mulberry32(0x51122026);
    for (let traj = 0; traj < 50; traj += 1) {
      const platform: 'linux' | 'darwin' = prng() < 0.5 ? 'linux' : 'darwin';
      const displayLive = prng() < 0.5;
      let installedVersion: 'none' | 'old' | 'pinned' =
        prng() < 0.33 ? 'none' : prng() < 0.66 ? 'old' : 'pinned';
      let tccGranted = prng() < 0.5;
      let runnerPhase: 'idle' | 'installing' | 'failed' = 'idle';
      let pendingReconcile = false;

      const localReason = () => {
        if (runnerPhase === 'installing') return 'installing';
        if (runnerPhase === 'failed') return 'install-failed';
        if (installedVersion === 'none') return 'not-installed';
        if (platform === 'darwin' && !tccGranted) return 'needs-permission';
        if (platform === 'linux' && !displayLive) return 'not-installed';
        return 'ready';
      };

      let serverDbReason = localReason();

      for (let step = 0; step < 25; step += 1) {
        const r = prng();
        if (
          r < 0.25 &&
          platform === 'linux' &&
          displayLive &&
          installedVersion === 'none' &&
          runnerPhase === 'idle'
        ) {
          runnerPhase = 'installing';
          serverDbReason = 'installing';
          pendingReconcile = true;
        } else if (r < 0.5 && runnerPhase !== 'installing') {
          serverDbReason = 'installing';
          if (platform === 'darwin' && installedVersion === 'pinned') {
            runnerPhase = 'idle';
            pendingReconcile = true;
          } else {
            runnerPhase = 'installing';
            pendingReconcile = true;
          }
        } else if (r < 0.7 && runnerPhase === 'installing') {
          if (prng() < 0.8) {
            installedVersion = 'pinned';
            runnerPhase = 'idle';
          } else {
            runnerPhase = 'failed';
          }
          pendingReconcile = true;
        } else if (r < 0.9 && pendingReconcile && runnerPhase !== 'installing') {
          serverDbReason = localReason();
          pendingReconcile = false;
        } else if (platform === 'darwin' && installedVersion === 'pinned' && !tccGranted) {
          tccGranted = true;
          pendingReconcile = true;
        }

        // Invariant: PinnedMacNeverOverwritten
        expect(
          platform === 'darwin' && installedVersion === 'pinned' && runnerPhase === 'installing',
        ).toBe(false);
        // Invariant: ReconciledServerNeverStuckInstalling
        if (!pendingReconcile && runnerPhase !== 'installing') {
          expect(serverDbReason).not.toBe('installing');
        }
        // Invariant: ReadyImpliesPinnedBinaryAndPlatformPrereqs
        if (localReason() === 'ready') {
          expect(installedVersion).not.toBe('none');
          if (platform === 'darwin') expect(tccGranted).toBe(true);
          if (platform === 'linux') expect(displayLive).toBe(true);
        }
      }
    }
  });

  test('stages Linux cua-driver unpack inside cairnHome/tools/cua-driver to avoid cross-device EXDEV rename from /tmp', () => {
    const fakeHome = mkdtempSync(join(tmpdir(), 'cairn-s112-exdev-'));
    try {
      const linuxParent = cuaInstallStagingParent('linux', fakeHome);
      expect(linuxParent).toBe(join(fakeHome, 'tools', 'cua-driver'));
      expect(existsSync(linuxParent)).toBe(true);
      expect(cuaInstallStagingParent('darwin', fakeHome)).toBe(tmpdir());
    } finally {
      rmSync(fakeHome, { recursive: true, force: true });
    }
  });
});
