import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { machineStreamEventSchema } from '@cairn/shared';
import { afterEach, describe, expect, it } from 'vitest';
import { createOarRuntimeClientFor } from '../../../packages/oar-runtime/src/adapter.js';
import { createRuntimeEnvResolver } from '../src/oar-runtime-env.js';
import { RunnerAccountsManager } from '../src/runtime/oar/runner-accounts.js';

const temps: string[] = [];
function makeTempHome(): string {
  const dir = mkdtempSync(join(tmpdir(), 's125-oc-accounts-'));
  temps.push(dir);
  return dir;
}

afterEach(() => {
  while (temps.length > 0) {
    const dir = temps.pop();
    if (dir) rmSync(dir, { recursive: true, force: true });
  }
});

describe('s125 OpenCode runner accounts, cooldown wire, and runtime adapter', () => {
  it('probes isolated opencode accounts from opencode.db and auth.json as signed-in vs signed-out and tracks 5h cooldown', async () => {
    const home = makeTempHome();
    const now = 1_797_066_000_000;
    const mgr = new RunnerAccountsManager({
      home,
      now: () => now,
      runtimes: {
        opencode: {
          installation: async () => ({
            kind: 'available',
            via: 'executable',
            command: '/usr/local/bin/opencode',
            version: '2.4.1',
          }),
        } as never,
      },
    });

    const acctDb = mgr.ensureAccount('opencode', 'oc-db', 'OpenCode SQLite');
    const acctJson = mgr.ensureAccount('opencode', 'oc-json', 'OpenCode AuthJson');
    const acctEmpty = mgr.ensureAccount('opencode', 'oc-empty', 'OpenCode Empty');

    // Seed opencode.db with active OAuth credential row (OpenCode v2.4+ schema)
    const dbDir = join(home, 'accounts', 'opencode', 'oc-db', 'data', 'opencode');
    mkdirSync(dbDir, { recursive: true });
    const sqlite = new DatabaseSync(join(dbDir, 'opencode.db'));
    sqlite.exec(`
      CREATE TABLE credential (
        id text PRIMARY KEY,
        integration_id text NOT NULL,
        label text NOT NULL,
        value text NOT NULL,
        active integer NOT NULL DEFAULT 0
      );
    `);
    sqlite
      .prepare(
        'INSERT INTO credential (id, integration_id, label, value, active) VALUES (?, ?, ?, ?, ?)',
      )
      .run(
        'cred_1',
        'opencode',
        'Primary',
        JSON.stringify({
          type: 'oauth',
          access: 'tok-access',
          refresh: 'tok-refresh',
          expires: now + 3_600_000,
          email: 'dev1@example.test',
        }),
        1,
      );
    sqlite.close();

    // Seed auth.json with OAuth credential
    const jsonDir = join(home, 'accounts', 'opencode', 'oc-json', 'data', 'opencode');
    mkdirSync(jsonDir, { recursive: true });
    writeFileSync(
      join(jsonDir, 'auth.json'),
      JSON.stringify({
        'opencode-go': {
          type: 'oauth',
          access: 'tok-2',
          refresh: 'ref-2',
          expires: now + 3_600_000,
        },
      }),
    );

    const probedDb = await mgr.probeAccount('opencode', acctDb);
    expect(probedDb.state).toBe('signed-in');

    const probedJson = await mgr.probeAccount('opencode', acctJson);
    expect(probedJson.state).toBe('signed-in');

    const probedEmpty = await mgr.probeAccount('opencode', acctEmpty);
    expect(probedEmpty.state).toBe('signed-out');

    // Patch 5h cooldown + limitedUntil and verify machine.account.patch wire schema accepts them
    const cooldownUntil = now + 5 * 60 * 60 * 1000;
    const wireEvent = machineStreamEventSchema.parse({
      type: 'machine.account.patch',
      vendor: 'opencode',
      accountId: 'oc-db',
      limitedUntil: cooldownUntil,
      cooldownUntil,
    });
    expect(wireEvent.type).toBe('machine.account.patch');

    const patched = mgr.patchAccount('opencode', 'oc-db', {
      limitedUntil: cooldownUntil,
      cooldownUntil,
    });
    const probedLimited = await mgr.probeAccount('opencode', patched);
    expect(probedLimited.state).toBe('limited');
    expect(probedLimited.cooldownUntil).toBe(cooldownUntil);
    expect(probedLimited.limitedUntil).toBe(cooldownUntil);
  });

  it('supports opencode in createOarRuntimeClientFor and clears OPENCODE_AUTH_CONTENT for managed opencode accounts', async () => {
    const client = createOarRuntimeClientFor('opencode' as never);
    expect(typeof client.probeInstallation).toBe('function');
    expect(typeof client.openSession).toBe('function');

    const home = makeTempHome();
    const mgr = new RunnerAccountsManager({ home });
    mgr.ensureAccount('opencode', 'oc-1', 'OpenCode 1');
    mgr.setActive('opencode', 'oc-1');

    const resolveEnv = createRuntimeEnvResolver({
      home,
      accounts: mgr,
      fetchCredential: async () => ({ env: {}, allowedProviderIds: [] }),
    });

    const env = await resolveEnv({
      runtime: 'opencode' as never,
      accountId: 'oc-1',
      sessionId: 'sess-oc-1',
      runEpoch: 1,
    });
    expect(env.XDG_DATA_HOME).toBe(join(home, 'accounts', 'opencode', 'oc-1', 'data'));
    expect(env.OPENCODE_AUTH_CONTENT).toBe('');
  });
});
