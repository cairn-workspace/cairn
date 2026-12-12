import { mkdtempSync, readFileSync, rmSync, statSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { RunnerAccountsManager } from '../src/runtime/oar/runner-accounts.js';

describe('s126: RunnerAccountsManager static Devin token seeding', () => {
  const roots: string[] = [];

  afterEach(() => {
    for (const r of roots.splice(0)) rmSync(r, { recursive: true, force: true });
  });

  it('writes 0600 credentials.toml into static-devin account dir and reports signed-in', async () => {
    const home = mkdtempSync(join(tmpdir(), 'cairn-s126-devin-seed-'));
    roots.push(home);

    const manager = new RunnerAccountsManager({
      home,
      runtimes: {
        devin: {
          runtime: 'devin',
          installation: async () => ({ kind: 'unavailable', reason: 'not_installed' }) as never,
        } as never,
      },
    });

    expect(typeof manager.seedDevinStaticToken).toBe('function');
    const changed = manager.seedDevinStaticToken('cog_migrated_static_secret_99', 'Devin Migrated');
    expect(changed).toBe(true);
    expect(
      manager.seedDevinStaticToken('cog_migrated_static_secret_99', 'Devin Migrated'),
    ).toBe(false);

    const credPath = join(
      home,
      'accounts',
      'devin',
      'static-devin',
      'data',
      'devin',
      'credentials.toml',
    );
    expect(readFileSync(credPath, 'utf8')).toBe('api_token = "cog_migrated_static_secret_99"\n');
    expect(statSync(credPath).mode & 0o777).toBe(0o600);

    const snap = await manager.snapshot();
    expect(snap.devin?.activeAccountId).toBe('static-devin');
    const seeded = snap.devin?.accounts.find((a) => a.id === 'static-devin');
    expect(seeded).toMatchObject({
      id: 'static-devin',
      label: 'Devin Migrated',
      state: 'signed-in',
      paused: false,
    });
  });
});
