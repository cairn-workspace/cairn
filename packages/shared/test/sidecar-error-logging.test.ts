import { afterEach, describe, expect, test, vi } from 'vitest';
import { createNodeSidecarAdapters } from '../src/node/client-host/sidecar.js';

afterEach(() => {
  vi.restoreAllMocks();
});

describe('sidecar error logging (#6365)', () => {
  test('killProcessGroup logs warning on non-ESRCH error and stays quiet on ESRCH', () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const adapters = createNodeSidecarAdapters();

    const killSpy = vi.spyOn(process, 'kill').mockImplementation(() => {
      throw Object.assign(new Error('operation not permitted'), { code: 'EPERM' });
    });
    adapters.process.killProcessGroup(999999, 'SIGTERM');
    expect(killSpy).toHaveBeenCalled();
    expect(warn).toHaveBeenCalledWith(
      '[sidecar] failed to signal process',
      expect.objectContaining({ pid: 999999, signal: 'SIGTERM' }),
    );

    warn.mockClear();
    killSpy.mockImplementation(() => {
      throw Object.assign(new Error('no such process'), { code: 'ESRCH' });
    });
    adapters.process.killProcessGroup(999999, 'SIGTERM');
    expect(warn).not.toHaveBeenCalled();
  });
});
