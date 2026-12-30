import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  getMacUnlockStatus,
  loadLocalVncPassword,
  saveLocalVncPassword,
} from '../src/machine/desktop/mac-vnc-credentials.js';

describe('mac-vnc-credentials error handling (#6365)', () => {
  const dirs: string[] = [];

  afterEach(async () => {
    vi.restoreAllMocks();
    for (const d of dirs.splice(0)) {
      await rm(d, { recursive: true, force: true });
    }
  });

  it('propagates non-ENOENT errors when reading the encryption key instead of overwriting it', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'cairn-vnc-key-err-'));
    dirs.push(dir);
    await mkdir(join(dir, '.vnc-key'));

    await expect(
      saveLocalVncPassword({
        password: 'test-vnc-secret-value',
        cairnHome: dir,
        useKeychain: false,
      }),
    ).rejects.toMatchObject({ code: 'EISDIR' });
  });

  it('warns without leaking secrets when stored VNC credential envelope is corrupted', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'cairn-vnc-corrupt-'));
    dirs.push(dir);
    const secret = 'super-secret-vnc-password-999';
    await saveLocalVncPassword({
      password: secret,
      cairnHome: dir,
      useKeychain: false,
    });
    await writeFile(join(dir, 'vnc-credentials.enc.json'), '{not-valid-json', 'utf8');

    const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const loaded = await loadLocalVncPassword({ cairnHome: dir, useKeychain: false });

    expect(loaded).toBeUndefined();
    expect(warnSpy).toHaveBeenCalledTimes(1);
    const logged = String(warnSpy.mock.calls[0]?.[0] ?? '');
    expect(logged).toContain('failed to load VNC credential');
    expect(logged).not.toContain(secret);
  });

  it('does not warn when no credential file exists (ENOENT)', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'cairn-vnc-empty-'));
    dirs.push(dir);
    const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => {});

    const loaded = await loadLocalVncPassword({ cairnHome: dir, useKeychain: false });

    expect(loaded).toBeUndefined();
    expect(warnSpy).not.toHaveBeenCalled();
  });

  it('warns without leaking secrets when Keychain unlock credential JSON is corrupted', async () => {
    const rawCorrupted = '{corrupt-secret-unlock-password-42';
    const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => {});

    const status = await getMacUnlockStatus({
      platform: 'darwin',
      runSecurity: async () => rawCorrupted,
    });

    expect(status).toEqual({ enabled: false });
    expect(warnSpy).toHaveBeenCalledTimes(1);
    const logged = String(warnSpy.mock.calls[0]?.[0] ?? '');
    expect(logged).toContain('corrupted Keychain unlock credential');
    expect(logged).not.toContain(rawCorrupted);
  });
});
