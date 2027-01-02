import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  runBestEffort,
  runBestEffortSync,
  warnOarRuntimeError,
} from '../src/engine/adapter-cleanup.js';

describe('engine/adapter-cleanup', () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  it('logs Error messages and non-Error values with action context in warnOarRuntimeError', () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    warnOarRuntimeError('kill child', new Error('ESRCH'));
    warnOarRuntimeError('close pipe', 'EPIPE');

    expect(warn).toHaveBeenNthCalledWith(1, '[oar-runtime] failed to kill child: ESRCH');
    expect(warn).toHaveBeenNthCalledWith(2, '[oar-runtime] failed to close pipe: EPIPE');
  });

  it('swallows sync and async errors in runBestEffort and runBestEffortSync while logging warnings', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    let ranAsync = false;
    await runBestEffort('flush stream', async () => {
      ranAsync = true;
    });
    expect(ranAsync).toBe(true);
    expect(warn).not.toHaveBeenCalled();

    await runBestEffort('dispose session', async () => {
      throw new Error('boom-async');
    });
    runBestEffortSync('unlink socket', () => {
      throw new Error('boom-sync');
    });

    expect(warn).toHaveBeenNthCalledWith(1, '[oar-runtime] failed to dispose session: boom-async');
    expect(warn).toHaveBeenNthCalledWith(2, '[oar-runtime] failed to unlink socket: boom-sync');
  });
});
