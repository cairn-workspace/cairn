import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { createAtomicFileTokenStore, loadHostFile } from '../src/node/client-host/host-switch.js';

describe('host-switch storage error visibility (#6365)', () => {
  const dirs: string[] = [];

  afterEach(async () => {
    vi.restoreAllMocks();
    for (const d of dirs.splice(0)) {
      await rm(d, { recursive: true, force: true });
    }
  });

  it('does not warn on ENOENT for missing token or host files', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'cairn-host-missing-'));
    dirs.push(dir);
    const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => {});

    const store = createAtomicFileTokenStore(join(dir, 'tokens.json'));
    expect(await store.getToken({ origin: 'https://example.com' })).toBeNull();
    expect(loadHostFile(join(dir, 'hosts.json')).hosts.remotes).toEqual([]);
    expect(warnSpy).not.toHaveBeenCalled();
  });

  it('warns without leaking secrets when device token file is corrupted JSON', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'cairn-token-corrupt-'));
    dirs.push(dir);
    const tokenPath = join(dir, 'tokens.json');
    const leakedSecret = 'cairn_dev_secret_token_999888777';
    await writeFile(tokenPath, `{not-json "${leakedSecret}"`, 'utf8');

    const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const store = createAtomicFileTokenStore(tokenPath);
    const token = await store.getToken({ origin: 'https://example.com' });

    expect(token).toBeNull();
    expect(warnSpy).toHaveBeenCalledTimes(1);
    const logged = String(warnSpy.mock.calls[0]?.[0] ?? '');
    expect(logged).toContain('device token store');
    expect(logged).not.toContain(leakedSecret);
  });

  it('warns when host registry file is corrupted or unreadable', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'cairn-hosts-corrupt-'));
    dirs.push(dir);
    const corruptPath = join(dir, 'hosts.json');
    const dirPath = join(dir, 'hosts-dir.json');
    await writeFile(corruptPath, '{bad-hosts-json', 'utf8');
    await mkdir(dirPath);

    const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => {});
    expect(loadHostFile(corruptPath).hosts.remotes).toEqual([]);
    expect(loadHostFile(dirPath).hosts.remotes).toEqual([]);

    expect(warnSpy).toHaveBeenCalledTimes(2);
    const allLogs = warnSpy.mock.calls.map((c) => String(c[0] ?? '')).join('\n');
    expect(allLogs).toContain('host registry');
  });
});
