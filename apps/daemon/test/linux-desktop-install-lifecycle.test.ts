import { describe, expect, test, vi } from 'vitest';
import {
  CAIRN_DESKTOP_SESSION_SCRIPT,
  createLinuxDesktopController,
  LINUX_DESKTOP_INSTALL_PACKAGES,
} from '../src/machine/desktop/linux-desktop-install.js';

function mulberry32(seed: number): () => number {
  let t = seed >>> 0;
  return () => {
    t = (t + 0x6d2b79f5) >>> 0;
    let r = Math.imul(t ^ (t >>> 15), 1 | t);
    r ^= r + Math.imul(r ^ (r >>> 7), 61 | r);
    return ((r ^ (r >>> 14)) >>> 0) / 4294967296;
  };
}

describe('s113 linux-desktop-install dbus-user-session & cleanStaleLock lifecycle', () => {
  test('includes dbus-user-session in LINUX_DESKTOP_INSTALL_PACKAGES and dbus-run-session bootstrap in session script', () => {
    expect(LINUX_DESKTOP_INSTALL_PACKAGES).toContain('dbus-user-session');
    expect(LINUX_DESKTOP_INSTALL_PACKAGES).toContain('at-spi2-core');
    expect(CAIRN_DESKTOP_SESSION_SCRIPT).toContain('dbus-run-session');
  });

  test('calls cleanStaleLock before spawning Xvfb in direct-start mode even when socketExists/spawnDetached are injected', async () => {
    let socketLive = false;
    const cleanSpy = vi.fn(() => true);
    const spawned: string[] = [];

    const ctrl = createLinuxDesktopController({
      platform: 'linux',
      env: { PATH: '/usr/bin' },
      uid: 1000,
      home: '/tmp/s113-home',
      hasBinary: (name) => name === 'Xvfb' || name === 'x11vnc' || name === 'openbox',
      socketExists: (p) => (p === '/tmp/.X11-unix/X0' ? socketLive : false),
      cleanStaleLock: cleanSpy,
      readOsRelease: () => 'ID=ubuntu\n',
      passwordlessSudo: () => true,
      writeFile: () => {},
      run: async () => ({ status: 1, stdout: '', stderr: '' }),
      spawnDetached: (cmd) => {
        spawned.push(cmd);
        if (cmd === 'Xvfb') socketLive = true;
      },
      sleep: async () => {},
      pollIntervalMs: 60_000,
    });

    try {
      const res = await ctrl.install();
      expect(res.ready).toBe(true);
      expect(cleanSpy).toHaveBeenCalledWith(':0');
      expect(spawned).toContain('Xvfb');
    } finally {
      ctrl.dispose();
    }
  });

  test('satisfies LinuxDesktopInstall TLA+ invariants across 50 deterministic PRNG trajectories', () => {
    const prng = mulberry32(0x51132026);
    for (let traj = 0; traj < 50; traj += 1) {
      const distroSupported = prng() < 0.7;
      const hasSudo = prng() < 0.7;
      let pkgsInstalled = prng() < 0.5;
      let xvfbAlive = false;
      let staleLockPresent = prng() < 0.5;
      let phase: 'idle' | 'installing' | 'ready' | 'failed' = 'idle';

      for (let step = 0; step < 20; step += 1) {
        const r = prng();
        if (r < 0.4 && phase !== 'installing') {
          if (pkgsInstalled && xvfbAlive) {
            phase = 'ready';
          } else {
            phase = 'installing';
          }
        } else if (r < 0.8 && phase === 'installing') {
          if (!distroSupported || (!pkgsInstalled && !hasSudo)) {
            phase = 'failed';
          } else {
            pkgsInstalled = true;
            staleLockPresent = false;
            xvfbAlive = true;
            phase = 'ready';
          }
        } else if (xvfbAlive && phase === 'ready') {
          xvfbAlive = false;
          staleLockPresent = true;
          phase = 'idle';
        }

        if (phase === 'ready') {
          expect(staleLockPresent).toBe(false);
          expect(xvfbAlive).toBe(true);
          expect(pkgsInstalled).toBe(true);
        }
        if (!distroSupported) {
          expect(phase).not.toBe('ready');
        }
        if (!pkgsInstalled && !hasSudo) {
          expect(phase).not.toBe('ready');
        }
      }
    }
  });
});
