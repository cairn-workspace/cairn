import { readFileSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { afterEach, describe, expect, test, vi } from 'vitest';
import { makeTestTempDir } from '../../../scripts/testing/test-tmpdir.mjs';

const fsHooks = vi.hoisted(() => ({
  fchmodCalls: 0,
  throwEpermOnFchmod: false,
}));

vi.mock('node:fs', async (importOriginal) => {
  const actual = await importOriginal<typeof import('node:fs')>();
  return {
    ...actual,
    fchmodSync(fd: number, mode: number) {
      fsHooks.fchmodCalls += 1;
      if (fsHooks.throwEpermOnFchmod) {
        throw Object.assign(new Error('EPERM: operation not permitted, fchmod'), { code: 'EPERM' });
      }
      actual.fchmodSync(fd, mode);
    },
  };
});

import { loadOrCreateVapidKeys } from '../src/integrations/notifications/push.js';

afterEach(() => {
  fsHooks.fchmodCalls = 0;
  fsHooks.throwEpermOnFchmod = false;
  vi.restoreAllMocks();
});

describe('loadOrCreateVapidKeys win32 guard', () => {
  test('skips POSIX fchmodSync on win32 for both directory and keys file instead of throwing EPERM', () => {
    const dir = makeTestTempDir('cairn-vapid-win32-');
    const keysPath = join(dir, 'server', 'vapid.json');
    try {
      fsHooks.throwEpermOnFchmod = true;
      vi.spyOn(process, 'platform', 'get').mockReturnValue('win32');

      const created = loadOrCreateVapidKeys(keysPath);
      expect(created.publicKey).toEqual(expect.any(String));
      expect(created.privateKey).toEqual(expect.any(String));

      const reloaded = loadOrCreateVapidKeys(keysPath);
      expect(reloaded.publicKey).toBe(created.publicKey);
      expect(reloaded.privateKey).toBe(created.privateKey);
      expect(fsHooks.fchmodCalls).toBe(0);
      expect(JSON.parse(readFileSync(keysPath, 'utf8'))).toEqual({
        publicKey: created.publicKey,
        privateKey: created.privateKey,
      });
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
