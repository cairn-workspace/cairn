import { spawn } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { MachineOarSessionStatusBody, MachineOarWorkerEvent } from '@cairn/shared';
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
import * as dispatcherModule from '../src/runtime/oar/worker-stream-dispatcher.js';
import { OarWorkerSessionDispatcher } from '../src/runtime/oar/worker-stream-dispatcher.js';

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

function makeWorkerEvent(overrides: Partial<MachineOarWorkerEvent> = {}): MachineOarWorkerEvent {
  return {
    type: 'oar.worker.start',
    sessionId: 'sess-1',
    runEpoch: 1,
    prompt: 'hello',
    runtime: 'claude',
    model: 'claude-sonnet-4-6',
    ...overrides,
  } as MachineOarWorkerEvent;
}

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

describe('2. dynamic memory-pressure worker backpressure & optional explicit cap (#8110)', () => {
  test('imposes no static worker count cap by default and honors explicit CAIRN_MAX_CONCURRENT_WORKERS only', () => {
    const resolveCap = (
      dispatcherModule as unknown as {
        resolveMaxConcurrentWorkers?: (opts?: {
          env?: Record<string, string | undefined>;
        }) => number | null;
      }
    ).resolveMaxConcurrentWorkers;
    expect(typeof resolveCap).toBe('function');
    expect(resolveCap?.({ env: {} })).toBeNull();
    expect(resolveCap?.({ env: { CAIRN_MAX_CONCURRENT_WORKERS: '3' } })).toBe(3);
    expect(resolveCap?.({ env: { CAIRN_MAX_CONCURRENT_WORKERS: '0' } })).toBeNull();
    expect(resolveCap?.({ env: { CAIRN_MAX_CONCURRENT_WORKERS: 'invalid' } })).toBeNull();
  });

  test('allows unbounded concurrent I/O workers when memory is healthy, and queues under real macOS memory pressure until recovery', async () => {
    const GiB = 1024 ** 3;
    let currentVmStat = MACOS_HEALTHY_16GB_VM_STAT;
    const startOrder: string[] = [];
    const resolvers = new Map<string, () => void>();

    const dispatcher = new OarWorkerSessionDispatcher({
      append: async (req) => ({
        sessionId: req.sessionId,
        runEpoch: req.runEpoch,
        accepted: 0,
        duplicates: 0,
        lastGlobalSeq: 0,
      }),
      reportStatus: async () => ({}),
      totalMemoryBytes: () => 16 * GiB,
      availableMemoryBytes: () =>
        memoryProbeModule.probeAvailableMemoryBytes({
          platform: 'darwin',
          runVmStat: () => currentVmStat,
          totalmemBytes: () => 16 * GiB,
          freememBytes: () => 150 * 1024 * 1024,
        }),
      memoryProbeCacheMs: 0,
      pressurePollMs: 25,
      runSession: async (input) => {
        startOrder.push(input.sessionId);
        await new Promise<void>((resolve) => {
          resolvers.set(input.sessionId, resolve);
        });
        return {
          status: 'completed',
          runtimeSessionId: `nat-${input.sessionId}`,
          unackedRecords: [],
        };
      },
    } as ConstructorParameters<typeof OarWorkerSessionDispatcher>[0]);

    // Healthy 16 GB host: 4 concurrent I/O-bound workers all start freely with zero static cap.
    for (const id of ['io-1', 'io-2', 'io-3', 'io-4']) {
      dispatcher.enqueue(makeWorkerEvent({ sessionId: id, runEpoch: 1 }));
    }
    for (let i = 0; i < 30 && startOrder.length < 4; i += 1) {
      await new Promise((r) => setTimeout(r, 5));
    }
    expect(startOrder).toEqual(['io-1', 'io-2', 'io-3', 'io-4']);

    // Real memory pressure (7.6 GB compressor thrash -> ~188 MB available, critical):
    // new sessions queue in FIFO order instead of piling onto swap.
    currentVmStat = MACOS_THRASHING_16GB_VM_STAT;
    dispatcher.enqueue(makeWorkerEvent({ sessionId: 'queued-1', runEpoch: 1 }));
    dispatcher.enqueue(makeWorkerEvent({ sessionId: 'queued-2', runEpoch: 1 }));
    await new Promise((r) => setTimeout(r, 40));
    expect(startOrder).toEqual(['io-1', 'io-2', 'io-3', 'io-4']);
    expect(dispatcher.inFlightCount).toBe(6);
    expect(
      dispatcher
        .heldSessions()
        .filter((h) => h.phase === 'queued')
        .map((h) => h.sessionId),
    ).toEqual(['queued-1', 'queued-2']);

    // Once host memory recovers, the pressure recheck timer drains queued sessions in FIFO order.
    currentVmStat = MACOS_HEALTHY_16GB_VM_STAT;
    for (let i = 0; i < 40 && startOrder.length < 6; i += 1) {
      await new Promise((r) => setTimeout(r, 10));
    }
    expect(startOrder).toEqual(['io-1', 'io-2', 'io-3', 'io-4', 'queued-1', 'queued-2']);

    for (const resolve of resolvers.values()) resolve();
    await dispatcher.dispose();
    expect(dispatcher.inFlightCount).toBe(0);
  });

  test('under low memory pressure reclaims warm_idle first, queues overflow, and drops aborted/409 queued sessions', async () => {
    const GiB = 1024 ** 3;
    // 16 GB host: lowBytes = 1.92 GiB (~1966 MiB), criticalBytes = 983 MiB.
    // Start in `low` (1200 MiB): allows 1 active worker, reclaims warm_idle, queues additional work.
    let availableBytes = 1200 * 1024 * 1024;
    const started: string[] = [];
    const disposedWarm: string[] = [];
    const statusReports: MachineOarSessionStatusBody[] = [];
    const resolvers = new Map<string, () => void>();
    let warmControl: Parameters<
      NonNullable<ConstructorParameters<typeof OarWorkerSessionDispatcher>[0]['runSession']>
    >[1]['control'];

    const dispatcher = new OarWorkerSessionDispatcher({
      append: async (req) => ({
        sessionId: req.sessionId,
        runEpoch: req.runEpoch,
        accepted: 0,
        duplicates: 0,
        lastGlobalSeq: 0,
      }),
      reportStatus: async (body) => {
        statusReports.push(body);
        if (body.sessionId === 's-closed-while-queued') {
          throw Object.assign(new Error('machine api 409'), {
            status: 409,
            body: JSON.stringify({ code: 'session_closed' }),
          });
        }
        return {};
      },
      totalMemoryBytes: () => 16 * GiB,
      availableMemoryBytes: () => availableBytes,
      memoryProbeCacheMs: 0,
      pressurePollMs: 500,
      queueHeartbeatMs: 25,
      runSession: async (input, opts) => {
        started.push(input.sessionId);
        if (input.sessionId === 's-warm') warmControl = opts.control;
        await new Promise<void>((resolve) => {
          resolvers.set(input.sessionId, resolve);
          opts.control?.attach({
            id: `nat-${input.sessionId}`,
            rawEvents: () => () => {},
            prompt: async () => ({ kind: 'accepted' }),
            deliver: async () => ({
              landed: 'prompted',
              inputId: 'in-1',
              result: { kind: 'accepted' },
            }),
            abort: async () => {
              resolve();
              return { kind: 'accepted' };
            },
            dispose: async () => {
              disposedWarm.push(input.sessionId);
              // Reclaiming warm_idle sheds RAM, though host stays in low pressure.
              resolve();
            },
          });
        });
        return {
          status: 'completed',
          runtimeSessionId: `nat-${input.sessionId}`,
          unackedRecords: [],
        };
      },
    } as ConstructorParameters<typeof OarWorkerSessionDispatcher>[0]);

    dispatcher.enqueue(makeWorkerEvent({ sessionId: 's-warm', runEpoch: 1 }));
    for (let i = 0; i < 30 && !resolvers.has('s-warm'); i += 1) {
      await new Promise((r) => setTimeout(r, 5));
    }

    // Under low memory pressure with s-warm active, s-active queues; once s-warm goes warm_idle,
    // s-warm is reclaimed immediately and s-active starts in its place.
    dispatcher.enqueue(makeWorkerEvent({ sessionId: 's-active', runEpoch: 1 }));
    expect(started).toEqual(['s-warm']);
    warmControl?.setWarmIdle(true);
    for (let i = 0; i < 30 && !resolvers.has('s-active'); i += 1) {
      await new Promise((r) => setTimeout(r, 5));
    }
    expect(started).toEqual(['s-warm', 's-active']);
    expect(disposedWarm).toEqual(['s-warm']);

    // Queue three more behind s-active while still under low pressure:
    // one aborted, one 409-evicted by heartbeat, one normal.
    dispatcher.enqueue(makeWorkerEvent({ sessionId: 's-aborted', runEpoch: 1 }));
    dispatcher.enqueue(makeWorkerEvent({ sessionId: 's-closed-while-queued', runEpoch: 1 }));
    dispatcher.enqueue(makeWorkerEvent({ sessionId: 's-next', runEpoch: 1 }));

    dispatcher.abort({ type: 'oar.worker.abort', sessionId: 's-aborted', runEpoch: 1 });

    for (
      let i = 0;
      i < 40 && !statusReports.some((s) => s.sessionId === 's-closed-while-queued');
      i += 1
    ) {
      await new Promise((r) => setTimeout(r, 10));
    }
    await new Promise((r) => setTimeout(r, 35));
    expect(statusReports.some((s) => s.sessionId === 's-next' && s.status === 'opening')).toBe(
      true,
    );

    availableBytes = 4 * GiB;
    resolvers.get('s-active')?.();
    for (let i = 0; i < 30 && !resolvers.has('s-next'); i += 1) {
      await new Promise((r) => setTimeout(r, 5));
    }
    resolvers.get('s-next')?.();
    await dispatcher.dispose();

    expect(started).toEqual(['s-warm', 's-active', 's-next']);
  });

  test('enforces explicit maxConcurrentWorkers override in FIFO order when configured', async () => {
    const GiB = 1024 ** 3;
    let running = 0;
    let maxConcurrent = 0;
    const startOrder: string[] = [];
    const resolvers = new Map<string, () => void>();

    const dispatcher = new OarWorkerSessionDispatcher({
      append: async (req) => ({
        sessionId: req.sessionId,
        runEpoch: req.runEpoch,
        accepted: 0,
        duplicates: 0,
        lastGlobalSeq: 0,
      }),
      reportStatus: async () => ({}),
      totalMemoryBytes: () => 16 * GiB,
      availableMemoryBytes: () => 8 * GiB,
      maxConcurrentWorkers: 2,
      runSession: async (input) => {
        running += 1;
        maxConcurrent = Math.max(maxConcurrent, running);
        startOrder.push(input.sessionId);
        await new Promise<void>((resolve) => {
          resolvers.set(input.sessionId, resolve);
        });
        running -= 1;
        return {
          status: 'completed',
          runtimeSessionId: `nat-${input.sessionId}`,
          unackedRecords: [],
        };
      },
    } as ConstructorParameters<typeof OarWorkerSessionDispatcher>[0]);

    for (const id of ['c1', 'c2', 'c3']) {
      dispatcher.enqueue(makeWorkerEvent({ sessionId: id, runEpoch: 1 }));
    }
    for (let i = 0; i < 30 && startOrder.length < 2; i += 1) {
      await new Promise((r) => setTimeout(r, 5));
    }
    await new Promise((r) => setTimeout(r, 20));
    expect(startOrder).toEqual(['c1', 'c2']);
    expect(maxConcurrent).toBe(2);

    resolvers.get('c1')?.();
    for (let i = 0; i < 30 && !resolvers.has('c3'); i += 1) {
      await new Promise((r) => setTimeout(r, 5));
    }
    expect(startOrder).toEqual(['c1', 'c2', 'c3']);
    expect(maxConcurrent).toBe(2);

    resolvers.get('c2')?.();
    resolvers.get('c3')?.();
    await dispatcher.dispose();
  });
});

describe('3. gated orphan cleanup and ProcessTree efficiency (#8110)', () => {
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

describe('4. desktop-host bounded shutdown and deterministic build fingerprint (#8110)', () => {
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
