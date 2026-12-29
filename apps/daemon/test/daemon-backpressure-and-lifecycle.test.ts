import { spawn } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, test, vi } from 'vitest';
import {
  MemoryHold,
  parseMacVmStat,
  readAvailableMemoryBytes,
} from '../src/backend/memory-hold.js';
import * as cliModule from '../src/cli.js';
import * as memoryProbeModule from '../src/memory-probe.js';
import * as processTreeModule from '../src/process-tree.js';
import { ProcessTree, SESSION_TREE_ENV } from '../src/process-tree.js';
import { productionOarLifecycleOptions } from '../src/runtime/oar/lifecycle-store.js';

const tempDirs: string[] = [];
const spawnedPids = new Set<number>();

function makeTempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

function isAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === 'EPERM';
  }
}

afterEach(() => {
  vi.restoreAllMocks();
  for (const pid of spawnedPids) {
    try {
      process.kill(-pid, 'SIGKILL');
    } catch {}
    try {
      process.kill(pid, 'SIGKILL');
    } catch {}
  }
  spawnedPids.clear();
  for (const dir of tempDirs.splice(0)) {
    rmSync(dir, { recursive: true, force: true });
  }
});

// Realistic 16 GB Apple Silicon MacBook under severe swap/compressor thrash (#8110):
// PhysMem ~15G used (3.0G wired, 7.6G compressor), ~150M free, 21.6G swap.
// Pages inactive holds ~3 GB of dirty anonymous pages waiting to compress/swap.
const MACOS_THRASHING_16GB_VM_STAT = [
  'Mach Virtual Memory Statistics: (page size of 16384 bytes)',
  'Pages free:                                9500.',
  'Pages active:                            180000.',
  'Pages inactive:                          190000.',
  'Pages speculative:                          500.',
  'Pages throttled:                              0.',
  'Pages wired down:                        196608.',
  'Pages purgeable:                           2000.',
  'File-backed pages:                        40000.',
  'Anonymous pages:                         330000.',
  'Pages stored in compressor:             1450000.',
  'Pages occupied by compressor:            498073.',
].join('\n');

const MACOS_HEALTHY_16GB_VM_STAT = [
  'Mach Virtual Memory Statistics: (page size of 16384 bytes)',
  'Pages free:                               50000.',
  'Pages active:                            300000.',
  'Pages inactive:                          300000.',
  'Pages speculative:                        20000.',
  'Pages throttled:                              0.',
  'Pages wired down:                        180000.',
  'Pages purgeable:                          30000.',
  'File-backed pages:                       280000.',
  'Anonymous pages:                         320000.',
  'Pages stored in compressor:               90000.',
  'Pages occupied by compressor:             40000.',
].join('\n');

const MACOS_MINIMAL_NO_FILE_BACKED_VM_STAT = [
  'Mach Virtual Memory Statistics: (page size of 16384 bytes)',
  'Pages free:                               10000.',
  'Pages active:                            200000.',
  'Pages inactive:                          150000.',
  'Pages speculative:                         4000.',
  'Pages throttled:                              0.',
  'Pages wired down:                        100000.',
  'Pages purgeable:                          10000.',
].join('\n');

describe('1. macOS conservative available memory admission (#8110)', () => {
  test('does not overestimate available memory from anonymous Pages inactive under heavy compressor pressure', async () => {
    const mb = memoryProbeModule.probeAvailableMemoryMb({
      platform: 'darwin',
      runVmStat: () => MACOS_THRASHING_16GB_VM_STAT,
      freememBytes: () => 150 * 1024 * 1024,
    });
    // Must drop well below 1024 MB admission floor instead of reporting ~3156 MB.
    expect(mb).toBeLessThan(512);
    expect(mb).toBe(Math.round(((9500 + 500 + 2000) * 16384) / (1024 * 1024)));

    // Single-path: memory-hold.ts must agree with memory-probe.ts and trigger critical idle release.
    const bytes = parseMacVmStat(MACOS_THRASHING_16GB_VM_STAT);
    expect(bytes).toBe((9500 + 500 + 2000) * 16384);

    const releaseIdleSessions = vi.fn(async () => 2);
    const hold = new MemoryHold({
      totalMemoryBytes: () => 16 * 1024 * 1024 * 1024,
      availableMemoryBytes: () =>
        readAvailableMemoryBytes({
          platform: 'darwin',
          runVmStat: () => ({ status: 0, stdout: MACOS_THRASHING_16GB_VM_STAT }),
          freemem: () => 150 * 1024 * 1024,
        }),
      releaseIdleSessions,
    });
    const outcome = await hold.checkOnce();
    expect(outcome.level).toBe('critical');
    expect(outcome.released).toBe(2);
    expect(releaseIdleSessions).toHaveBeenCalledTimes(1);
  });

  test('does not count Pages inactive when vm_stat omits File-backed pages', () => {
    const mb = memoryProbeModule.probeAvailableMemoryMb({
      platform: 'darwin',
      runVmStat: () => MACOS_MINIMAL_NO_FILE_BACKED_VM_STAT,
      freememBytes: () => 100 * 1024 * 1024,
    });
    expect(mb).toBe(Math.round(((10000 + 4000 + 10000) * 16384) / (1024 * 1024)));
    expect(parseMacVmStat(MACOS_MINIMAL_NO_FILE_BACKED_VM_STAT)).toBe(
      (10000 + 4000 + 10000) * 16384,
    );
  });

  test('credits proportional inactive file-backed cache on a healthy macOS host', () => {
    const mb = memoryProbeModule.probeAvailableMemoryMb({
      platform: 'darwin',
      runVmStat: () => MACOS_HEALTHY_16GB_VM_STAT,
      freememBytes: () => 800 * 1024 * 1024,
    });
    // Healthy 16GB host with low compressor (40k / ~1M pages = ~4%) keeps healthy >3000 MB headroom.
    expect(mb).toBeGreaterThan(3000);
    expect(mb).toBeLessThan(6500);
  });

  test('caps available memory when macOS kernel reports WARN (2) or CRITICAL (4) vm pressure level', () => {
    const total16Gb = 16 * 1024 * 1024 * 1024;
    const warnMb = (
      memoryProbeModule.probeAvailableMemoryMb as (opts: Record<string, unknown>) => number
    )({
      platform: 'darwin',
      runVmStat: () => MACOS_HEALTHY_16GB_VM_STAT,
      runMemoryPressureLevel: () => '2\n',
      totalmemBytes: () => total16Gb,
      freememBytes: () => 800 * 1024 * 1024,
    });
    const critMb = (
      memoryProbeModule.probeAvailableMemoryMb as (opts: Record<string, unknown>) => number
    )({
      platform: 'darwin',
      runVmStat: () => MACOS_HEALTHY_16GB_VM_STAT,
      runMemoryPressureLevel: () => '4\n',
      totalmemBytes: () => total16Gb,
      freememBytes: () => 800 * 1024 * 1024,
    });
    // WARN caps <= 8% of total (~1310 MB, >= 92% memoryPressure), CRITICAL caps <= 4% (~655 MB).
    expect(warnMb).toBeLessThanOrEqual(Math.floor(16 * 1024 * 0.08));
    expect(critMb).toBeLessThanOrEqual(Math.floor(16 * 1024 * 0.04));
    expect(critMb).toBeLessThan(warnMb);
  });
});

describe('2. gated orphan cleanup and ProcessTree efficiency (#8110)', () => {
  test('skips full-machine ProcessTree.kill scan when session has no CAIRN_SESSION_TREE marker', async () => {
    const home = makeTempDir('cairn-lifecycle-nomarker-');
    const killSpy = vi.spyOn(ProcessTree.prototype, 'kill').mockResolvedValue(undefined);
    const prod = productionOarLifecycleOptions(home);
    await prod.cleanupDescendants?.('native-never-marked-1');
    expect(killSpy).not.toHaveBeenCalled();
  });

  test('runs marker-only ProcessTree cleanup without bogus rootPid when session is explicitly marked', async () => {
    const home = makeTempDir('cairn-lifecycle-marked-');
    const markerValue = `marked-session-${process.pid}-${Date.now()}`;
    const child = spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], {
      detached: true,
      env: { ...process.env, [SESSION_TREE_ENV]: markerValue },
      stdio: 'ignore',
    });
    expect(child.pid).toBeDefined();
    const pid = child.pid as number;
    spawnedPids.add(pid);
    expect(isAlive(pid)).toBe(true);

    const killCalls: Array<number | string> = [];
    const origKill = process.kill.bind(process);
    vi.spyOn(process, 'kill').mockImplementation(((targetPid: number, signal?: string | number) => {
      killCalls.push(targetPid);
      return origKill(targetPid, signal as never);
    }) as typeof process.kill);

    const prod = (
      productionOarLifecycleOptions as (
        dir: string,
        opts?: { hasSessionTreeMarker?: (id: string) => boolean },
      ) => ReturnType<typeof productionOarLifecycleOptions>
    )(home, {
      hasSessionTreeMarker: (id) => id === markerValue,
    });
    await prod.cleanupDescendants?.(markerValue);
    expect(isAlive(pid)).toBe(false);
    // Must not signal bogus process group -2147483647.
    expect(killCalls).not.toContain(-2_147_483_647);
  });

  test('filters macOS ps -E marker candidates to current UID only', () => {
    const filterFn = (
      processTreeModule as unknown as {
        filterDarwinMarkerCandidatePids?: (
          rows: ReadonlyArray<{
            pid: number;
            ppid: number;
            pgid: number;
            uid?: number;
            zombie: boolean;
          }>,
          known: ReadonlySet<number>,
          currentUid: number | undefined,
        ) => number[];
      }
    ).filterDarwinMarkerCandidatePids;
    expect(typeof filterFn).toBe('function');
    const pids = filterFn?.(
      [
        { pid: 1, ppid: 0, pgid: 1, uid: 0, zombie: false },
        { pid: 88, ppid: 1, pgid: 88, uid: 88, zombie: false },
        { pid: 500, ppid: 1, pgid: 500, uid: 501, zombie: false },
        { pid: 501, ppid: 500, pgid: 500, uid: 501, zombie: false },
        { pid: 502, ppid: 500, pgid: 500, uid: 0, zombie: false },
      ],
      new Set([500]),
      501,
    );
    expect(pids).toEqual([501]);
  });
});

describe('3. desktop-host bounded shutdown and deterministic build fingerprint (#8110)', () => {
  test('desktopHostRuntimeVersion hashes runner and server entry files identically to local_host.rs', () => {
    const computeVersion = (
      cliModule as unknown as {
        desktopHostRuntimeVersion?: (
          baseVersion: string,
          entryPath: string,
          serverEntryPath?: string,
        ) => string;
      }
    ).desktopHostRuntimeVersion;
    expect(typeof computeVersion).toBe('function');

    const dir = makeTempDir('cairn-build-fp-');
    mkdirSync(join(dir, 'runner', 'dist'), { recursive: true });
    mkdirSync(join(dir, 'server', 'dist'), { recursive: true });
    const runnerPath = join(dir, 'runner', 'dist', 'cli.mjs');
    const serverPath = join(dir, 'server', 'dist', 'index.mjs');
    writeFileSync(runnerPath, "console.log('v1');\n");
    writeFileSync(serverPath, 'export const s = 1;\n');

    // Cross-language SHA-256 test vector matching apps/nsh/native/src/local_host.rs!
    expect(computeVersion?.('0.2.3', runnerPath, serverPath)).toBe('0.2.3+5465b495c07bf646');
    expect(computeVersion?.('0.2.3', runnerPath)).toBe('0.2.3+205de35874eeb669');

    // In-place update at the exact same path with the same package.json version changes fingerprint.
    writeFileSync(runnerPath, "console.log('v2');\n");
    expect(computeVersion?.('0.2.3', runnerPath, serverPath)).not.toBe('0.2.3+5465b495c07bf646');

    // Missing entry falls back cleanly to baseVersion.
    expect(computeVersion?.('0.2.3', join(dir, 'missing.mjs'))).toBe('0.2.3');
  });

  test('createDesktopHostShutdown force-exits within bounded timeout when close hangs or throws', async () => {
    const factory = (
      cliModule as unknown as {
        createDesktopHostShutdown?: (opts: {
          close: () => Promise<void> | undefined;
          shutdownTimeoutMs?: number;
          exitProcess?: (code: number) => void;
        }) => () => Promise<void>;
      }
    ).createDesktopHostShutdown;
    expect(typeof factory).toBe('function');

    const hungCodes: number[] = [];
    const hungShutdown = factory?.({
      close: () => new Promise<void>(() => {}),
      shutdownTimeoutMs: 40,
      exitProcess: (code) => hungCodes.push(code),
    });
    const start = Date.now();
    await Promise.all([hungShutdown?.(), hungShutdown?.()]);
    expect(Date.now() - start).toBeLessThan(1000);
    expect(hungCodes).toEqual([1]);

    const okCodes: number[] = [];
    const okShutdown = factory?.({
      close: async () => {},
      shutdownTimeoutMs: 1000,
      exitProcess: (code) => okCodes.push(code),
    });
    await okShutdown?.();
    expect(okCodes).toEqual([0]);

    const errCodes: number[] = [];
    const errShutdown = factory?.({
      close: async () => {
        throw new Error('close failed');
      },
      shutdownTimeoutMs: 1000,
      exitProcess: (code) => errCodes.push(code),
    });
    await errShutdown?.();
    expect(errCodes).toEqual([1]);
  });
});
