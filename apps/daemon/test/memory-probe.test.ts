import { describe, expect, test } from 'vitest';
import { probeAvailableMemoryMb } from '../src/inventory/memory-probe.js';

describe('probeAvailableMemoryMb', () => {
  test('parses MemAvailable from /proc/meminfo on Linux', () => {
    const mb = probeAvailableMemoryMb({
      platform: 'linux',
      readMeminfo: () =>
        [
          'MemTotal:       32768000 kB',
          'MemFree:         2048000 kB',
          'MemAvailable:   16384000 kB',
        ].join('\n'),
      freememBytes: () => 512 * 1024 * 1024,
    });
    expect(mb).toBe(16000);
  });

  test('falls back to os.freemem when /proc/meminfo is unreadable or missing MemAvailable', () => {
    const unreadable = probeAvailableMemoryMb({
      platform: 'linux',
      readMeminfo: () => {
        throw new Error('ENOENT');
      },
      freememBytes: () => 2048 * 1024 * 1024,
    });
    expect(unreadable).toBe(2048);

    const missingField = probeAvailableMemoryMb({
      platform: 'linux',
      readMeminfo: () => 'MemTotal: 16384000 kB\nMemFree: 1024000 kB\n',
      freememBytes: () => 1536 * 1024 * 1024,
    });
    expect(missingField).toBe(1536);
  });

  test('counts free, speculative, purgeable, and proportional clean file-backed pages without overcounting anonymous inactive pages on macOS', () => {
    const vmStat = [
      'Mach Virtual Memory Statistics: (page size of 16384 bytes)',
      'Pages free:                               10000.',
      'Pages active:                            200000.',
      'Pages inactive:                           50000.',
      'Pages speculative:                         4000.',
      'Pages throttled:                              0.',
      'Pages wired down:                        100000.',
      'Pages purgeable:                          10000.',
      'File-backed pages:                        50000.',
      'Anonymous pages:                         200000.',
      'Pages occupied by compressor:             10000.',
    ].join('\n');
    const mb = probeAvailableMemoryMb({
      platform: 'darwin',
      runVmStat: () => vmStat,
      freememBytes: () => 100 * 1024 * 1024,
    });
    const inactiveFile = Math.floor((50000 * 50000) / (200000 + 50000));
    expect(mb).toBe(Math.round(((10000 + 4000 + 10000 + inactiveFile) * 16384) / (1024 * 1024)));
  });

  test('falls back to os.freemem on macOS when vm_stat fails or cannot be parsed', () => {
    const mb = probeAvailableMemoryMb({
      platform: 'darwin',
      runVmStat: () => {
        throw new Error('vm_stat missing');
      },
      freememBytes: () => 3072 * 1024 * 1024,
    });
    expect(mb).toBe(3072);
  });

  test('uses os.freemem on other platforms', () => {
    const mb = probeAvailableMemoryMb({
      platform: 'win32',
      freememBytes: () => 4096 * 1024 * 1024,
    });
    expect(mb).toBe(4096);
  });
});
