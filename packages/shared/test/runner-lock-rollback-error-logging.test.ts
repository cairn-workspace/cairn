import { chmodSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, test, vi } from 'vitest';
import { acquireRunnerLock, releaseRunnerLock } from '../src/node/runner-lock.js';

const tempDirs: string[] = [];
const lockedDirs: string[] = [];

afterEach(() => {
  vi.restoreAllMocks();
  for (const dir of lockedDirs.splice(0)) {
    try {
      chmodSync(dir, 0o700);
    } catch {}
  }
  for (const dir of tempDirs.splice(0)) {
    rmSync(dir, { recursive: true, force: true });
  }
});

describe('runner-lock error logging (#6365)', () => {
  test('releaseRunnerLock logs warning when lock file removal fails', () => {
    const home = mkdtempSync(join(tmpdir(), 'cairn-rlock-errlog-'));
    tempDirs.push(home);
    expect(acquireRunnerLock(home).acquired).toBe(true);
    const lockFile = join(home, 'runner.lock');
    chmodSync(home, 0o500);
    lockedDirs.push(home);

    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    try {
      releaseRunnerLock(home);
    } catch {}

    expect(warn).toHaveBeenCalledWith(
      '[runner-lock] failed to remove lock file',
      expect.objectContaining({ target: lockFile }),
    );
  });
});
