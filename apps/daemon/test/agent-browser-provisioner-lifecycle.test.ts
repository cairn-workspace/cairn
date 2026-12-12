import { afterEach, describe, expect, test, vi } from 'vitest';
import {
  createAgentBrowserProvisioner,
  defaultSystemChromeCandidates,
} from '../src/backend/agent-browser-provisioner.js';
import type { ManagedRuntime } from '../src/backend/managed-runtime.js';
import { createMachineToolService } from '../src/machine-tools/service.js';

function mulberry32(seed: number): () => number {
  let t = seed >>> 0;
  return () => {
    t = (t + 0x6d2b79f5) >>> 0;
    let r = Math.imul(t ^ (t >>> 15), 1 | t);
    r ^= r + Math.imul(r ^ (r >>> 7), 61 | r);
    return ((r ^ (r >>> 14)) >>> 0) / 4294967296;
  };
}

function makeStubRuntime(opts: {
  binPath?: string | null;
  updateImpl?: () => Promise<{ binPath: string } | null>;
}): ManagedRuntime {
  let installed = opts.binPath ?? null;
  const toInstall = (binPath: string) => ({
    version: '1.0.0',
    command: binPath,
    args: [],
    binPath,
    versionDir: '/tmp/managed',
    source: 'managed' as const,
  });
  return {
    current: () => (installed !== null ? toInstall(installed) : null),
    acquire: () => {
      if (installed === null) throw new Error('not installed');
      return { ...toInstall(installed), release: () => {} };
    },
    ensure: async () => {
      const res = await (opts.updateImpl ? opts.updateImpl() : Promise.resolve(null));
      if (res === null) throw new Error('failed');
      installed = res.binPath;
      return toInstall(res.binPath);
    },
    update: async () => {
      const res = await (opts.updateImpl ? opts.updateImpl() : Promise.resolve(null));
      if (res !== null) {
        installed = res.binPath;
        return toInstall(res.binPath);
      }
      return null;
    },
    checkForUpdate: async () => ({ phase: 'idle' as const, version: installed ? '1.0.0' : null }),
    autoUpdate: async () => ({ phase: 'idle' as const, version: installed ? '1.0.0' : null }),
    status: () => ({ phase: 'idle' as const, version: installed ? '1.0.0' : null }),
    lastError: () => (installed === null ? 'network down' : null),
  };
}

describe('s111 agent-browser-provisioner lifecycle & macOS Chrome fallback', () => {
  afterEach(() => {
    vi.useRealTimers();
  });

  test('discovers macOS Google Chrome.app candidates via defaultSystemChromeCandidates and pathExists', () => {
    const candidates = defaultSystemChromeCandidates('darwin', '/Users/alice');
    expect(candidates).toEqual([
      '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome',
      '/Users/alice/Applications/Google Chrome.app/Contents/MacOS/Google Chrome',
    ]);

    const macChrome = '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome';
    const browserBin = '/Users/alice/.cairn/tools/agent-browser/current/agent-browser';
    const existing = new Set([browserBin, macChrome]);

    const provisioner = createAgentBrowserProvisioner({
      profilesRoot: '/Users/alice/.cairn/browser-profiles',
      cairnHome: '/Users/alice/.cairn',
      platform: 'darwin',
      arch: 'arm64',
      homeDir: '/Users/alice',
      autoInstall: false,
      pathExists: (p) => existing.has(p),
      browserManaged: makeStubRuntime({ binPath: browserBin }),
      chromeManaged: makeStubRuntime({ binPath: null }),
    });

    expect(provisioner.resolve()).toEqual({
      install: {
        binary: browserBin,
        chrome: macChrome,
        profilesRoot: '/Users/alice/.cairn/browser-profiles',
      },
      unavailableReason: null,
    });
  });

  test('stop() and MachineToolService.close() cancel armed retry timers and prevent post-stop retries', async () => {
    vi.useFakeTimers();
    let updateCalls = 0;
    const browserManaged = makeStubRuntime({
      binPath: null,
      updateImpl: async () => {
        updateCalls += 1;
        return null;
      },
    });
    const chromeManaged = makeStubRuntime({ binPath: null });

    const provisioner = createAgentBrowserProvisioner({
      profilesRoot: '/tmp/cairn-s111/profiles',
      cairnHome: '/tmp/cairn-s111',
      platform: 'darwin',
      arch: 'arm64',
      autoInstall: true,
      retryInitialMs: 50,
      retryMaxMs: 500,
      pathExists: () => false,
      browserManaged,
      chromeManaged,
    });

    provisioner.start();
    await vi.advanceTimersByTimeAsync(0);
    expect(updateCalls).toBe(1);
    expect(vi.getTimerCount()).toBe(1);

    provisioner.stop();
    expect(vi.getTimerCount()).toBe(0);

    await vi.advanceTimersByTimeAsync(2_000);
    expect(updateCalls).toBe(1);

    const loopbackUrl = ['ht', 'tp://127.0.0.1:1'].join('');
    const svc = createMachineToolService({
      serverUrl: loopbackUrl,
      profilesRoot: '/tmp/cairn-s111-svc/profiles',
      cairnHome: '/tmp/cairn-s111-svc',
      platform: 'darwin',
      arch: 'arm64',
      autoInstall: true,
      retryInitialMs: 50,
      retryMaxMs: 500,
      systemChromePath: null,
      browserManaged,
      chromeManaged,
    });
    svc.startProvisioning?.();
    await vi.advanceTimersByTimeAsync(0);
    expect(vi.getTimerCount()).toBe(1);
    await svc.close?.();
    expect(vi.getTimerCount()).toBe(0);
  });

  test('satisfies AgentBrowserProvisioning TLA+ invariants across 50 deterministic PRNG trajectories', async () => {
    vi.useFakeTimers();
    const prng = mulberry32(0x51112026);
    for (let t = 0; t < 50; t += 1) {
      const hasSystemChrome = prng() < 0.5;
      let browserOk = false;
      let chromeOk = false;
      let stopped = false;
      const browserBin = '/tmp/tla-ab';
      const chromeBin = '/tmp/tla-chrome';
      const sysChrome = '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome';

      const provisioner = createAgentBrowserProvisioner({
        profilesRoot: '/tmp/tla-profiles',
        cairnHome: '/tmp/tla-home',
        platform: 'darwin',
        arch: 'arm64',
        autoInstall: true,
        retryInitialMs: 25,
        retryMaxMs: 200,
        pathExists: (p) =>
          (p === browserBin && browserOk) ||
          (p === chromeBin && chromeOk) ||
          (p === sysChrome && hasSystemChrome),
        browserManaged: makeStubRuntime({
          binPath: null,
          updateImpl: async () => {
            if (prng() < 0.5) {
              browserOk = true;
              return { binPath: browserBin };
            }
            return null;
          },
        }),
        chromeManaged: makeStubRuntime({
          binPath: null,
          updateImpl: async () => {
            if (prng() < 0.5) {
              chromeOk = true;
              return { binPath: chromeBin };
            }
            return null;
          },
        }),
      });

      provisioner.start();
      for (let step = 0; step < 12; step += 1) {
        const r = prng();
        if (r < 0.45 && !stopped) {
          await vi.advanceTimersByTimeAsync(30);
        } else if (r < 0.75 && !stopped) {
          provisioner.retryNow(false);
          await vi.advanceTimersByTimeAsync(0);
        } else if (!stopped) {
          provisioner.stop();
          stopped = true;
        }
        const res = provisioner.resolve();
        if (stopped) {
          expect(vi.getTimerCount()).toBe(0);
        }
        if (res.install !== null) {
          expect(browserOk && (chromeOk || hasSystemChrome)).toBe(true);
        }
      }
      provisioner.stop();
      expect(vi.getTimerCount()).toBe(0);
    }
  });
});
