import { describe, expect, test, vi } from 'vitest';
import { MemoryHold, resolveMemoryHoldThresholds } from '../src/backend/memory-hold.js';
import {
  parseDarwinAvailableMemoryBytes,
  probeDarwinMemoryPressureLevel,
} from '../src/inventory/memory-probe.js';

describe('#8335 non-blocking WARN(2) memory probe and silent idle eviction', () => {
  test('macOS WARN(2) keeps partial clean file cache instead of collapsing to 8% floor while CRITICAL(4) stays strict', () => {
    const totalBytes = 16 * 1024 * 1024 * 1024;
    const vmStat = [
      'Mach Virtual Memory Statistics: (page size of 16384 bytes)',
      'Pages free:                               20000.',
      'Pages active:                            300000.',
      'Pages inactive:                          200000.',
      'Pages speculative:                        10000.',
      'Pages throttled:                              0.',
      'Pages wired down:                        150000.',
      'Pages purgeable:                          20000.',
      'File-backed pages:                       250000.',
      'Anonymous pages:                         350000.',
      'Pages occupied by compressor:            250000.',
    ].join('\n');
    const warnBytes = parseDarwinAvailableMemoryBytes(vmStat, {
      pressureLevel: 2,
      totalMemoryBytes: totalBytes,
    });
    const criticalBytes = parseDarwinAvailableMemoryBytes(vmStat, {
      pressureLevel: 4,
      totalMemoryBytes: totalBytes,
    });
    expect(warnBytes).not.toBeNull();
    expect(criticalBytes).not.toBeNull();
    expect((warnBytes ?? 0) / (1024 * 1024)).toBeGreaterThan(1400);
    expect((criticalBytes ?? 0) / (1024 * 1024)).toBeLessThanOrEqual(640);
  });

  test('probeDarwinMemoryPressureLevel maps 1/2/4 to normal/warn/critical', () => {
    expect(
      probeDarwinMemoryPressureLevel({
        platform: 'darwin',
        runMemoryPressureLevel: () => '1\n',
      }),
    ).toBe('normal');
    expect(
      probeDarwinMemoryPressureLevel({
        platform: 'darwin',
        runMemoryPressureLevel: () => '2\n',
      }),
    ).toBe('warn');
    expect(
      probeDarwinMemoryPressureLevel({
        platform: 'darwin',
        runMemoryPressureLevel: () => '4\n',
      }),
    ).toBe('critical');
    expect(
      probeDarwinMemoryPressureLevel({
        platform: 'linux',
        runMemoryPressureLevel: () => '2\n',
      }),
    ).toBeNull();
  });

  test('MemoryHold evicts idle sessions silently on macOS WARN(2) and enforces background idle TTL when ok', async () => {
    const thresholds = resolveMemoryHoldThresholds(
      { CAIRN_WORKER_IDLE_TTL_MS: '60000' },
      16 * 1024 * 1024 * 1024,
    );
    expect(thresholds.idleTtlMs).toBe(60_000);

    const releaseIdleSessions = vi.fn(async () => 2);
    const releaseExpiredIdleSessions = vi.fn(async () => 1);

    const warnHold = new MemoryHold({
      availableMemoryBytes: () => 8 * 1024 * 1024 * 1024,
      totalMemoryBytes: () => 16 * 1024 * 1024 * 1024,
      darwinPressureLevel: () => 'warn',
      releaseIdleSessions,
      releaseExpiredIdleSessions,
    });
    const warnOutcome = await warnHold.checkOnce();
    expect(warnOutcome.level).toBe('low');
    expect(warnOutcome.released).toBe(2);
    expect(releaseIdleSessions).toHaveBeenCalledTimes(1);
    expect(releaseExpiredIdleSessions).not.toHaveBeenCalled();

    const okHold = new MemoryHold({
      availableMemoryBytes: () => 8 * 1024 * 1024 * 1024,
      totalMemoryBytes: () => 16 * 1024 * 1024 * 1024,
      env: { CAIRN_WORKER_IDLE_TTL_MS: '60000' },
      darwinPressureLevel: () => 'normal',
      releaseIdleSessions,
      releaseExpiredIdleSessions,
    });
    const okOutcome = await okHold.checkOnce();
    expect(okOutcome.level).toBe('ok');
    expect(okOutcome.released).toBe(1);
    expect(releaseExpiredIdleSessions).toHaveBeenCalledWith(60_000);
  });
});
