import type { MachineCapabilities } from '@cairn/shared';
import { describe, expect, it } from 'vitest';
import { openMemoryDb } from '../src/db/client.js';
import { machine, team } from '../src/db/schema.js';
import { getModelSources } from '../src/services/providers/providers.js';
import { bootServer, insertMachine } from './helpers.js';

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
        },
      },
    });
    const source = getModelSources({ db }, 't').sources.find((s) => s.runtime === 'claude-code');
    expect(source?.models ?? []).toEqual([]);
  });
});

describe('devin lists what each runner reports', () => {
  it('an installed runner lists its own models, and a runner without Devin lists nothing', () => {
    const s = bootServer();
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
    expect(idsOf('uninstalled')).toBeUndefined();
    s.dispose();
  });
});

describe('thinking levels follow what the runner and the shipped catalog know', () => {
  it('a level the shipped Antigravity catalog knows replaces an unread menu; an unknown model stays unread', () => {
    const db = seed({
      ...base,
      antigravity: {
        installed: true,
        authenticated: true,
        models: [
          { id: 'gemini-4-carbon', name: 'Gemini 4 Carbon', thinkingUnknown: true },
          { id: 'other-model', name: 'Other Model', thinkingUnknown: true },
        ],
      },
    });
    const models =
      getModelSources({ db }, 't').sources.find((s) => s.runtime === 'antigravity')?.models ?? [];
    const carbon = models.find((m) => m.id === 'gemini-4-carbon');
    expect(carbon?.thinkingLevels).toEqual(['low', 'medium', 'high']);
    expect(carbon?.thinkingUnknown).toBeUndefined();
    expect(models.find((m) => m.id === 'other-model')?.thinkingUnknown).toBe(true);
  });

  it('every Antigravity Orchestrator row the runner reports says Cairn cannot set its thinking level', () => {
    const db = seed({
      ...base,
      antigravity: {
        installed: true,
        authenticated: true,
        models: [
          { id: 'gemini-pro-orchestrator-neon', name: 'Orchestrator (Neon)', thinkingLevels: [] },
          { id: 'gemini-pro-orchestrator', name: 'Orchestrator (Carbon)', thinkingLevels: [] },
          { id: 'gemini-4-neon', name: 'Gemini 4 Neon', thinkingLevels: [] },
        ],
      },
    });
    const models =
      getModelSources({ db }, 't').sources.find((s) => s.runtime === 'antigravity')?.models ?? [];
    expect(models.filter((m) => m.thinkingUnsettable === true).map((m) => m.id)).toEqual([
      'gemini-pro-orchestrator-neon',
      'gemini-pro-orchestrator',
    ]);
  });

  it('an OAR runtime row keeps the mark of a menu its runner could not read, apart from one without levels', () => {
    const db = seed({
      ...base,
      runtimes: [
        {
          runtime: 'codebuddy',
          installState: 'available',
          version: '2.190.0',
          installable: true,
          authState: 'logged_in',
          models: [
            { id: 'step-5', name: 'Step-5' },
            { id: 'glm-5.4', name: 'GLM-5.4', thinkingUnknown: true },
          ],
          probedAt: Date.now(),
        },
      ],
    });
    const cb = getModelSources({ db }, 't').sources.find((s) => s.runtime === 'codebuddy');
    expect(cb?.models.find((m) => m.id === 'step-5')?.thinkingUnknown).toBeUndefined();
    expect(cb?.models.find((m) => m.id === 'glm-5.4')?.thinkingUnknown).toBe(true);
  });
});
