import { afterEach, describe, expect, test, vi } from 'vitest';

const fsHooks = vi.hoisted(() => ({
  calls: [] as Array<{ fd: number; mode: number }>,
  throwEperm: false,
}));

vi.mock('node:fs', async (importOriginal) => {
  const actual = await importOriginal<typeof import('node:fs')>();
  return {
    ...actual,
    fchmodSync(fd: number, mode: number) {
      fsHooks.calls.push({ fd, mode });
      if (fsHooks.throwEperm) {
        throw Object.assign(new Error('EPERM: operation not permitted, fchmod'), { code: 'EPERM' });
      }
    },
  };
});

import { fchmodPosixSync } from '../src/node/posix-fs.js';

afterEach(() => {
  fsHooks.calls.length = 0;
  fsHooks.throwEperm = false;
  vi.restoreAllMocks();
});

describe('fchmodPosixSync', () => {
  test('skips fchmodSync on win32 instead of throwing EPERM', () => {
    fsHooks.throwEperm = true;
    vi.spyOn(process, 'platform', 'get').mockReturnValue('win32');

    fchmodPosixSync(42, 0o600);

    expect(fsHooks.calls).toEqual([]);
  });

  test('applies mode via fchmodSync on POSIX platforms', () => {
    vi.spyOn(process, 'platform', 'get').mockReturnValue('linux');

    fchmodPosixSync(42, 0o700);

    expect(fsHooks.calls).toEqual([{ fd: 42, mode: 0o700 }]);
  });
});
