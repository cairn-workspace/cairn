import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { accountIdentityKey } from '@cairn/shared';
import { afterEach, describe, expect, it } from 'vitest';
import { RunnerAccountsManager } from '../src/runtime/oar/runner-accounts.js';

const temps: string[] = [];
afterEach(() => {
  while (temps.length > 0) rmSync(temps.pop() as string, { recursive: true, force: true });
});

function writeApiKeyCredential(dataDir: string, integrationId: string): void {
  const dir = join(dataDir, 'opencode');
  mkdirSync(dir, { recursive: true });
  const db = new DatabaseSync(join(dir, 'opencode.db'));
  db.exec(`CREATE TABLE credential (
    id TEXT PRIMARY KEY, integration_id TEXT, label TEXT NOT NULL, value TEXT NOT NULL,
    connector_id TEXT, method_id TEXT, active INTEGER,
    time_created INTEGER NOT NULL, time_updated INTEGER NOT NULL
  );`);
  db.prepare(
    'INSERT INTO credential (id, integration_id, label, value, active, time_created, time_updated) VALUES (?, ?, ?, ?, 1, 1, 1)',
  ).run(
    'cred_1',
    integrationId,
    'Default',
    JSON.stringify({ type: 'api', key: 'sk-not-a-real-key' }),
  );
  db.close();
}

describe('OpenCode accounts signed in with an API key', () => {
  it('stay distinct, even when an earlier probe stored the plan name as identity', async () => {
    const home = mkdtempSync(join(tmpdir(), 'oc-distinct-'));
    temps.push(home);
    const accountIds = ['acct_one', 'acct_two'];
    for (const id of accountIds) {
      writeApiKeyCredential(join(home, 'accounts', 'opencode', id, 'data'), 'opencode-go');
    }
    writeFileSync(
      join(home, 'accounts', 'state.json'),
      JSON.stringify({
        vendors: {
          opencode: {
            activeAccountId: 'acct_one',
            order: accountIds,
            accounts: Object.fromEntries(
              accountIds.map((id, i) => [
                id,
                { id, label: `Work ${i + 1}`, paused: false, lastIdentity: 'OpenCode Go' },
              ]),
            ),
          },
        },
      }),
    );
    const mgr = new RunnerAccountsManager({
      home,
      now: () => 1_797_000_000_000,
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

    const probed = await Promise.all(
      accountIds.map((id, i) =>
        mgr.probeAccount('opencode', { id, label: `Work ${i + 1}`, paused: false }),
      ),
    );

    expect(probed.map((p) => p.state)).toEqual(['signed-in', 'signed-in']);
    expect(probed.map((p) => p.identity)).not.toContain('OpenCode Go');
    const keys = probed.map((p) =>
      accountIdentityKey({ id: p.id, identity: p.identity, label: p.label }),
    );
    expect(new Set(keys).size).toBe(2);
  });
});
