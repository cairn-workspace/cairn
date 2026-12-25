import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { createAwakeController } from '../src/node/client-host/awake.js';
import { loadOrCreateDesktopClientId } from '../src/node/client-host/presence.js';
import { activeManagedBin } from '../src/node/managed-bin.js';

describe('client-host & managed-bin error visibility (#6365)', () => {
  const dirs: string[] = [];

  afterEach(async () => {
    vi.restoreAllMocks();
    for (const d of dirs.splice(0)) {
      await rm(d, { recursive: true, force: true });
    }
  });

  it('does not warn on first-run ENOENT when creating desktop client id', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'cairn-presence-ok-'));
    dirs.push(dir);
    const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => {});

    const id = loadOrCreateDesktopClientId(join(dir, 'client-id.txt'), 'linux');
    expect(id.startsWith('nsh-desktop-')).toBe(true);
    expect(warnSpy).not.toHaveBeenCalled();
  });

  it('warns when desktop client id path cannot be read or persisted', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'cairn-presence-err-'));
    dirs.push(dir);
    const dirCollision = join(dir, 'client-id-dir');
    await mkdir(dirCollision);
    const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => {});

    const id = loadOrCreateDesktopClientId(dirCollision, 'linux');
    expect(id.startsWith('nsh-desktop-')).toBe(true);
    expect(warnSpy.mock.calls.length).toBeGreaterThanOrEqual(2);
    const logs = warnSpy.mock.calls.map((c) => String(c[0] ?? '')).join('\n');
    expect(logs).toContain('cairn-presence');
  });

  it('warns when non-darwin awake adapter release throws', () => {
    const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const ctrl = createAwakeController({
      platform: 'linux',
      nonDarwinAdapter: {
        acquire: () => {},
        release: () => {
          throw new Error('inhibit fd already closed');
        },
      },
      registerExitHook: () => () => {},
    });

    ctrl.setMode('always');
    ctrl.setMode('off');

    expect(warnSpy).toHaveBeenCalledTimes(1);
    const logged = String(warnSpy.mock.calls[0]?.[0] ?? '');
    expect(logged).toContain('cairn-awake');
    expect(logged).toContain('inhibit fd already closed');
  });

  it('warns when managed-bin current.json is corrupted but stays silent on ENOENT', async () => {
    const emptyDir = await mkdtemp(join(tmpdir(), 'cairn-mbin-empty-'));
    const corruptDir = await mkdtemp(join(tmpdir(), 'cairn-mbin-corrupt-'));
    dirs.push(emptyDir, corruptDir);
    await writeFile(join(corruptDir, 'current.json'), '{bad-json', 'utf8');

    const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => {});
    expect(activeManagedBin(emptyDir)).toBeNull();
    expect(warnSpy).not.toHaveBeenCalled();

    expect(activeManagedBin(corruptDir)).toBeNull();
    expect(warnSpy).toHaveBeenCalledTimes(1);
    expect(String(warnSpy.mock.calls[0]?.[0] ?? '')).toContain('managed-bin');
  });
});
