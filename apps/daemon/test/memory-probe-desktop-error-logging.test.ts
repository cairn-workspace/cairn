import { afterEach, describe, expect, test, vi } from 'vitest';
import { probeAvailableMemoryMb } from '../src/inventory/memory-probe.js';

afterEach(() => {
  vi.restoreAllMocks();
});

describe('memory-probe error logging (#6365)', () => {
  test('logs warning when Linux /proc/meminfo probe fails and falls back to freemem', () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const mb = probeAvailableMemoryMb({
      platform: 'linux',
      readMeminfo: () => {
        throw new Error('EACCES');
      },
      freememBytes: () => 512 * 1024 * 1024,
    });
    expect(mb).toBe(512);
    expect(warn).toHaveBeenCalledWith(
      '[memory-probe] /proc/meminfo probe failed',
      expect.objectContaining({ err: 'EACCES' }),
    );
  });

  test('logs warning when macOS vm_stat probe fails and falls back to freemem', () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const mb = probeAvailableMemoryMb({
      platform: 'darwin',
      runVmStat: () => {
        throw new Error('vm_stat unavailable');
      },
      freememBytes: () => 256 * 1024 * 1024,
    });
    expect(mb).toBe(256);
    expect(warn).toHaveBeenCalledWith(
      '[memory-probe] vm_stat probe failed',
      expect.objectContaining({ err: 'vm_stat unavailable' }),
    );
  });
});
