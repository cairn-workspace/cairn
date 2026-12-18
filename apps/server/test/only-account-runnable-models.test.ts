import type { MachineCapabilities } from '@cairn/shared';
import { describe, expect, it } from 'vitest';
import { openMemoryDb } from '../src/db/client.js';
import { machine, team } from '../src/db/schema.js';
import { getModelRouting } from '../src/services/model-routing.js';
import { getModelSources } from '../src/services/providers.js';

function seed(capabilities: MachineCapabilities) {
  const db = openMemoryDb();
  db.insert(team).values({ id: 't', name: 'Cairn', createdAt: 1 }).run();
  db.insert(machine)
    .values({ id: 'm', teamId: 't', name: 'tw-dev', online: true, kind: 'remote', capabilities })
    .run();
  return db;
}

const base: MachineCapabilities = { mcpServers: [], skills: [], runnerProtocolVersion: 6 };

describe('model lists only carry what the account can run', () => {
  it('devin lists the models the session interface reports, not the built-in swe-2-high', () => {
    const db = seed({
      ...base,
      devin: {
        installed: true,
        models: [
          { id: 'swe-2-flash-medium', name: 'SWE-2 Flash Medium' },
          { id: 'swe-1-6-slow', name: 'SWE-1.6 Slow' },
        ],
      },
    });
    const ids = getModelSources({ db }, 't')
      .sources.find((s) => s.runtime === 'devin')
      ?.models.map((m) => m.id);
    expect(ids).toEqual(['swe-2-flash', 'swe-1-6-slow']);
    const routed = getModelRouting(db, 't').connections.find((c) => c.vendor === 'devin');
    expect(routed?.models).not.toContain('swe-2-high');
  });

  it('antigravity that reports no models lists none instead of the built-in eleven', () => {
    const db = seed({ ...base, antigravity: { installed: true } });
    const source = getModelSources({ db }, 't').sources.find((s) => s.runtime === 'antigravity');
    expect(source?.models).toEqual([]);
  });

  it('a runner with an account but no probe result lists no built-in claude models', () => {
    const db = seed({
      ...base,
      accounts: {
        claude: {
          activeAccountId: 'a',
          accounts: [{ id: 'a', label: 'a', state: 'signed-in', paused: false }],
          scope: 'multi_account',
        },
      },
    });
    const source = getModelSources({ db }, 't').sources.find((s) => s.runtime === 'claude-code');
    expect(source?.models ?? []).toEqual([]);
  });
});
