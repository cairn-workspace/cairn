import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { afterEach, describe, expect, it } from 'vitest';
import { RunnerAccountsManager } from '../src/runtime/oar/runner-accounts.js';

const temps: string[] = [];
function makeTempHome(): string {
  const dir = mkdtempSync(join(tmpdir(), 's295-oc-runner-'));
  temps.push(dir);
  return dir;
}

afterEach(() => {
  while (temps.length > 0) {
    const dir = temps.pop();
    if (dir) rmSync(dir, { recursive: true, force: true });
  }
});

function writeOpenCodeDb(xdgDataHome: string, email: string, expires: number): void {
  const dir = join(xdgDataHome, 'opencode');
  mkdirSync(dir, { recursive: true });
  const db = new DatabaseSync(join(dir, 'opencode.db'));
  db.exec(`
    CREATE TABLE IF NOT EXISTS credential (
      id TEXT PRIMARY KEY,
      integration_id TEXT,
      label TEXT NOT NULL,
      value TEXT NOT NULL,
      connector_id TEXT,
      method_id TEXT,
      active INTEGER,
      time_created INTEGER NOT NULL,
      time_updated INTEGER NOT NULL
    );
  `);
  db.prepare(
    'INSERT OR REPLACE INTO credential (id, integration_id, label, value, active, time_created, time_updated) VALUES (?, ?, ?, ?, ?, ?, ?)',
  ).run(
    'cred_1',
    'opencode',
    'Default',
    JSON.stringify({
      type: 'oauth',
      methodID: 'device',
      access: 'st_test',
      refresh: 'rt_test',
      expires,
      metadata: {
        server: 'https://opencode.ai/console',
        accountID: 'acc_test',
        email,
        orgID: 'wrk_test',
        orgName: 'Default',
      },
    }),
    1,
    1_796_000_000_000,
    1_796_000_000_000,
  );
  db.close();
}

describe('s295 RunnerAccountsManager OpenCode real identity upgrade', () => {
  it('upgrades legacy Default label and lastIdentity from opencode.db metadata.email and marks expired when past expires', async () => {
    const home = makeTempHome();
    const accountsDir = join(home, 'accounts');
    const acctDataDir = join(accountsDir, 'opencode', 'acct_legacy', 'data');
    mkdirSync(acctDataDir, { recursive: true });
    writeFileSync(
      join(accountsDir, 'state.json'),
      JSON.stringify({
        vendors: {
          opencode: {
            activeAccountId: 'acct_legacy',
            order: ['acct_legacy'],
            accounts: {
              acct_legacy: {
                id: 'acct_legacy',
                label: 'Default',
                paused: false,
                lastIdentity: 'Default',
              },
            },
          },
        },
      }),
    );

    const now = 1_797_000_000_000;
    writeOpenCodeDb(acctDataDir, 'alice@example.com', now + 86_400_000);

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

    const probed = await mgr.probeAccount('opencode', {
      id: 'acct_legacy',
      label: 'Default',
      paused: false,
    });

    expect(probed.state).toBe('signed-in');
    expect(probed.label).toBe('alice@example.com');
    expect(probed.identity).toBe('alice@example.com');
    expect(probed.plan).toBe('OpenCode Console');

    writeOpenCodeDb(acctDataDir, 'alice@example.com', now - 1000);
    const expired = await mgr.probeAccount('opencode', {
      id: 'acct_legacy',
      label: 'alice@example.com',
      paused: false,
    });
    expect(expired.state).toBe('expired');
  });
});
