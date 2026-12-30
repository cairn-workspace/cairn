import { afterEach, describe, expect, test, vi } from 'vitest';
import {
  MemoryHold,
  parseMacVmStat,
  readAvailableMemoryBytes,
  resolveMemoryHoldThresholds,
} from '../src/backend/memory-hold.js';

const MIB = 1024 * 1024;
const GIB = 1024 * MIB;

const VALID_VM_STAT = [
  'Mach Virtual Memory Statistics: (page size of 16384 bytes)',
  'Pages free:                               1000.',
  'Pages active:                            10000.',
  'Pages inactive:                           2000.',
  'Pages speculative:                         500.',
  'Pages purgeable:                           500.',
  'File-backed pages:                        6000.',
  'Anonymous pages:                          6000.',
  'Pages occupied by compressor:              500.',
].join('\n');

afterEach(() => {
  vi.useRealTimers();
});

describe('MemoryHold host memory monitoring and idle provider release', () => {
  test('parses macOS vm_stat conservative reclaimable pages and falls back to os.freemem when malformed', () => {
    const expectedInactiveFile = Math.floor((6000 * 2000) / (10000 + 2000));
    const expectedBytes = (1000 + 500 + 500 + expectedInactiveFile) * 16384;
    expect(parseMacVmStat(VALID_VM_STAT)).toBe(expectedBytes);
    expect(parseMacVmStat('garbled output')).toBeNull();
    expect(
      readAvailableMemoryBytes({
        platform: 'darwin',
        runVmStat: () => ({ status: 0, stdout: VALID_VM_STAT, error: undefined }),
        freemem: () => 512 * MIB,
      }),
    ).toBe(expectedBytes);
    expect(
      readAvailableMemoryBytes({
        platform: 'darwin',
        runVmStat: () => ({ status: 0, stdout: 'garbled output', error: undefined }),
        freemem: () => 512 * MIB,
      }),
    ).toBe(512 * MIB);
    expect(
      readAvailableMemoryBytes({
        platform: 'darwin',
        runVmStat: () => ({ status: 1, stdout: VALID_VM_STAT, error: undefined }),
        freemem: () => 512 * MIB,
      }),
    ).toBe(512 * MIB);
    expect(
      readAvailableMemoryBytes({
        platform: 'darwin',
        runVmStat: () => ({ status: 0, stdout: VALID_VM_STAT, error: new Error('spawn failed') }),
        freemem: () => 512 * MIB,
      }),
    ).toBe(512 * MIB);
    const thresholds = resolveMemoryHoldThresholds(
      { CAIRN_MEMORY_HOLD_MIN_FREE_MB: '2048' },
      16 * GIB,
    );
    expect(thresholds.lowBytes).toBe(2048 * MIB);
    expect(thresholds.criticalBytes).toBeLessThan(thresholds.lowBytes);
  });

  test('applies darwin memory pressure cap with and without runVmStat and handles Linux /proc/meminfo', () => {
    const cappedWithVmStat = readAvailableMemoryBytes({
      platform: 'darwin',
      runVmStat: () => ({ status: 0, stdout: VALID_VM_STAT, error: undefined }),
      runMemoryPressureLevel: () => '4\n',
      freemem: () => 8 * GIB,
      totalmem: () => 256 * MIB,
    });
    expect(cappedWithVmStat).toBe(Math.floor(256 * 0.04) * MIB);

    const runMemoryPressureLevel = vi.fn(() => '4\n');
    const totalmem = vi.fn(() => 256 * MIB);
    readAvailableMemoryBytes({
      platform: 'darwin',
      runMemoryPressureLevel,
      freemem: () => 512 * MIB,
      totalmem,
    });
    expect(runMemoryPressureLevel).toHaveBeenCalledTimes(1);
    expect(totalmem).toHaveBeenCalledTimes(1);

    expect(
      readAvailableMemoryBytes({
        platform: 'linux',
        readMeminfo: () => 'MemTotal:       16384 kB\nMemAvailable:    2048 kB\n',
        freemem: () => 512 * MIB,
      }),
    ).toBe(2048 * 1024);

    expect(
      readAvailableMemoryBytes({
        platform: 'linux',
        readMeminfo: () => 'MemTotal: 16384 kB\n',
        freemem: () => 512 * MIB,
      }),
    ).toBe(512 * MIB);
  });

  test('validates env threshold bounds and falls back to defaults on negative or out-of-range values', () => {
    expect(
      resolveMemoryHoldThresholds({ CAIRN_MEMORY_HOLD_MIN_FREE_MB: '-100' }, 16 * GIB).lowBytes,
    ).toBe(512 * MIB);
    expect(
      resolveMemoryHoldThresholds({ CAIRN_MEMORY_HOLD_MIN_FREE_MB: '0' }, 16 * GIB).lowBytes,
    ).toBe(512 * MIB);

    expect(resolveMemoryHoldThresholds({ CAIRN_MEMORY_HOLD_POLL_MS: '250' }, 16 * GIB).pollMs).toBe(
      15_000,
    );
    expect(
      resolveMemoryHoldThresholds({ CAIRN_MEMORY_HOLD_POLL_MS: '1000.9' }, 16 * GIB).pollMs,
    ).toBe(1000);

    expect(
      resolveMemoryHoldThresholds({ CAIRN_WORKER_IDLE_TTL_MS: '60000' }, 16 * GIB).idleTtlMs,
    ).toBe(60_000);
    expect(resolveMemoryHoldThresholds({ CAIRN_WORKER_IDLE_TTL_MS: '0' }, 16 * GIB).idleTtlMs).toBe(
      0,
    );
    expect(
      resolveMemoryHoldThresholds({ CAIRN_WORKER_IDLE_TTL_MS: '-500' }, 16 * GIB).idleTtlMs,
    ).toBe(10 * 60_000);
    expect(resolveMemoryHoldThresholds({ CAIRN_WORKER_IDLE_TTL_MS: '' }, 16 * GIB).idleTtlMs).toBe(
      10 * 60_000,
    );
  });

  test('triggers releaseIdleSessions when available memory drops below lowBytes and invokes onPressure only under pressure', async () => {
    const releaseIdleSessions = vi.fn(async () => 2);
    const releaseExpiredIdleSessions = vi.fn(async () => 1);
    const onPressure = vi.fn();
    const healthy = new MemoryHold({
      availableMemoryBytes: () => 8 * GIB,
      totalMemoryBytes: () => 16 * GIB,
      env: { CAIRN_MEMORY_HOLD_MIN_FREE_MB: '1024' },
      releaseIdleSessions,
      releaseExpiredIdleSessions,
      onPressure,
    });
    expect((await healthy.checkOnce()).released).toBe(1);
    expect(releaseIdleSessions).not.toHaveBeenCalled();
    expect(onPressure).not.toHaveBeenCalled();

    const lowNoReleaseOnPressure = vi.fn();
    const lowNoRelease = new MemoryHold({
      availableMemoryBytes: () => 700 * MIB,
      totalMemoryBytes: () => 16 * GIB,
      env: { CAIRN_MEMORY_HOLD_MIN_FREE_MB: '1024' },
      releaseIdleSessions: async () => 0,
      onPressure: lowNoReleaseOnPressure,
    });
    expect((await lowNoRelease.checkOnce()).level).toBe('low');
    expect(lowNoReleaseOnPressure).not.toHaveBeenCalled();

    const criticalNoReleaseOnPressure = vi.fn();
    const criticalNoRelease = new MemoryHold({
      availableMemoryBytes: () => 200 * MIB,
      totalMemoryBytes: () => 16 * GIB,
      env: { CAIRN_MEMORY_HOLD_MIN_FREE_MB: '1024' },
      releaseIdleSessions: async () => 0,
      onPressure: criticalNoReleaseOnPressure,
    });
    expect((await criticalNoRelease.checkOnce()).level).toBe('critical');
    expect(criticalNoReleaseOnPressure).toHaveBeenCalledTimes(1);

    const pressured = new MemoryHold({
      availableMemoryBytes: () => 200 * MIB,
      totalMemoryBytes: () => 16 * GIB,
      env: { CAIRN_MEMORY_HOLD_MIN_FREE_MB: '1024' },
      releaseIdleSessions,
      onPressure,
    });
    expect((await pressured.checkOnce()).released).toBe(2);
    expect(releaseIdleSessions).toHaveBeenCalledTimes(1);
    expect(onPressure).toHaveBeenCalledTimes(1);

    const second = await pressured.checkOnce();
    expect(second.released).toBe(2);
    expect(releaseIdleSessions).toHaveBeenCalledTimes(2);
  });

  test('start and stop manage polling interval idempotently', async () => {
    vi.useFakeTimers();
    const releaseIdleSessions = vi.fn(async () => 0);
    const hold = new MemoryHold({
      availableMemoryBytes: () => 200 * MIB,
      totalMemoryBytes: () => 16 * GIB,
      env: { CAIRN_MEMORY_HOLD_MIN_FREE_MB: '1024', CAIRN_MEMORY_HOLD_POLL_MS: '1000' },
      releaseIdleSessions,
    });

    hold.stop();
    hold.start();
    hold.start();

    await vi.advanceTimersByTimeAsync(1000);
    expect(releaseIdleSessions).toHaveBeenCalledTimes(1);

    hold.stop();
    await vi.advanceTimersByTimeAsync(3000);
    expect(releaseIdleSessions).toHaveBeenCalledTimes(1);
  });
});
