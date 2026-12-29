import { describe, expect, test, vi } from 'vitest';
import {
  MemoryHold,
  parseMacVmStat,
  readAvailableMemoryBytes,
  resolveMemoryHoldThresholds,
} from '../src/backend/memory-hold.js';

describe('MemoryHold host memory monitoring and idle provider release', () => {
  test('parses macOS vm_stat conservative reclaimable pages and falls back to os.freemem when malformed', () => {
    const sample = [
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
    const expectedInactiveFile = Math.floor((6000 * 2000) / (10000 + 2000));
    expect(parseMacVmStat(sample)).toBe((1000 + 500 + 500 + expectedInactiveFile) * 16384);
    expect(parseMacVmStat('garbled output')).toBeNull();
    expect(
      readAvailableMemoryBytes({
        platform: 'darwin',
        runVmStat: () => ({ status: 1, stdout: '', error: undefined }),
        freemem: () => 512 * 1024 * 1024,
      }),
    ).toBe(512 * 1024 * 1024);
    const thresholds = resolveMemoryHoldThresholds(
      { CAIRN_MEMORY_HOLD_MIN_FREE_MB: '2048' },
      16 * 1024 * 1024 * 1024,
    );
    expect(thresholds.lowBytes).toBe(2048 * 1024 * 1024);
    expect(thresholds.criticalBytes).toBeLessThan(thresholds.lowBytes);
  });

  test('triggers releaseIdleSessions when available memory drops below lowBytes', async () => {
    const releaseIdleSessions = vi.fn(async () => 2);
    const healthy = new MemoryHold({
      availableMemoryBytes: () => 8 * 1024 * 1024 * 1024,
      totalMemoryBytes: () => 16 * 1024 * 1024 * 1024,
      env: { CAIRN_MEMORY_HOLD_MIN_FREE_MB: '1024' },
      releaseIdleSessions,
    });
    expect((await healthy.checkOnce()).released).toBe(0);
    expect(releaseIdleSessions).not.toHaveBeenCalled();

    const pressured = new MemoryHold({
      availableMemoryBytes: () => 200 * 1024 * 1024,
      totalMemoryBytes: () => 16 * 1024 * 1024 * 1024,
      env: { CAIRN_MEMORY_HOLD_MIN_FREE_MB: '1024' },
      releaseIdleSessions,
    });
    expect((await pressured.checkOnce()).released).toBe(2);
    expect(releaseIdleSessions).toHaveBeenCalledTimes(1);
  });
});
