import type { MachineCapabilities } from '@cairn/shared';
import { describe, expect, it } from 'vitest';
import { openMemoryDb } from '../src/db/client.js';
import { machine, team } from '../src/db/schema.js';
import { getModelSources } from '../src/services/providers.js';
import { bootServer, insertDevinSubscription, insertMachine } from './helpers.js';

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

describe('devin under a server-keyed subscription', () => {
  it('lists what an installed runner reports and the built-in catalog only for an uninstalled one', () => {
    const s = bootServer();
    insertDevinSubscription(s);
    insertMachine(s, {
      name: 'free-account',
      capabilities: {
        mcpServers: [],
        skills: [],
        devin: { installed: true, models: [{ id: 'swe-1-6-slow', name: 'SWE-1.6 Slow' }] },
      },
    });
    insertMachine(s, {
      name: 'no-models',
      capabilities: { mcpServers: [], skills: [], devin: { installed: true } },
    });
    insertMachine(s, {
      name: 'uninstalled',
      capabilities: { mcpServers: [], skills: [], devin: { installed: false } },
    });
    const sources = getModelSources({ db: s.db, box: s.secretBox }, s.team.id).sources.filter(
      (src) => src.runtime === 'devin',
    );
    const idsOf = (host: string) =>
      sources.find((src) => src.hostname === host)?.models.map((m) => m.id);
    expect(idsOf('free-account')).toEqual(['swe-1-6-slow']);
    expect(idsOf('no-models')).toEqual([]);
    expect(idsOf('uninstalled')).toContain('swe-2');
    s.dispose();
  });
});
