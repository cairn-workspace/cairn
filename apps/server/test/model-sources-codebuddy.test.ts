import type { MachineCapabilities, OarRuntimeModel } from '@cairn/shared';
import { describe, expect, test } from 'vitest';
import { openMemoryDb } from '../src/db/client.js';
import { machine, team } from '../src/db/schema.js';
import { getModelSources } from '../src/services/providers/providers.js';

function seedCaps(capabilities: MachineCapabilities) {
  const db = openMemoryDb();
  const teamId = 'team-cb-models';
  db.insert(team).values({ id: teamId, name: 'CB Team', createdAt: 1 }).run();
  db.insert(machine)
    .values({
      id: 'machine-cb-1',
      teamId,
      name: 'dev-mac',
      online: true,
      kind: 'remote',
      capabilities,
    })
    .run();
  return { db, teamId };
}

const accountModels: OarRuntimeModel[] = [
  { id: 'hy4flash-free', name: 'Hy4 Flash' },
  { id: 'hy4std', name: 'Hy4 Std', thinkingLevels: ['low', 'high'], thinkingDefault: 'low' },
];

describe('modelSources for deferred on_demand CodeBuddy catalog', () => {
  test('falls back to active account models when runtimes[].models is missing and never fills sibling runtimes', () => {
    const { db, teamId } = seedCaps({
      mcpServers: [],
      skills: [],
      runtimes: [
        {
          runtime: 'codebuddy',
          installState: 'available',
          version: '2.192.0',
          installable: true,
          authState: 'logged_in',
          probedAt: 100,
        },
        {
          runtime: 'cursor',
          installState: 'available',
          version: '1.0.0',
          installable: true,
          authState: 'logged_in',
          models: [],
          probedAt: 100,
        },
      ],
      accounts: {
        codebuddy: {
          activeAccountId: 'acct-cb-main',
          canSignIn: true,
          accounts: [
            {
              id: 'acct-cb-other',
              label: 'Other account',
              state: 'signed-in',
              paused: false,
              models: [{ id: 'other-only-model', name: 'Other Only' }],
            },
            {
              id: 'acct-cb-main',
              label: 'Main account',
              state: 'signed-in',
              paused: false,
              models: accountModels,
            },
          ],
        },
        cursor: {
          activeAccountId: 'acct-cursor',
          canSignIn: true,
          accounts: [
            { id: 'acct-cursor', label: 'Cursor', state: 'signed-in', paused: false, models: [] },
          ],
        },
      },
    });

    const envelope = getModelSources({ db }, teamId);
    const cb = envelope.sources.find(
      (s) => s.runtime === 'codebuddy' && s.machineId === 'machine-cb-1',
    );
    expect(cb).toBeDefined();
    expect(cb?.models.map((m) => m.id)).toEqual(['hy4flash-free', 'hy4std']);
    expect(cb?.models[1]?.thinkingDefault).toBe('low');
    expect(cb?.runnable).toBe(true);
    expect(cb?.account?.id).toBe('acct-cb-main');

    const cursor = envelope.sources.find(
      (s) => s.runtime === 'cursor' && s.machineId === 'machine-cb-1',
    );
    expect(cursor).toBeDefined();
    expect(cursor?.models).toEqual([]);
  });

  test('keeps runtimes[].models authoritative when present and uses account models for runtime-less account fallback', () => {
    const { db, teamId } = seedCaps({
      mcpServers: [],
      skills: [],
      runtimes: [
        {
          runtime: 'codebuddy',
          installState: 'available',
          installable: true,
          authState: 'logged_in',
          models: [{ id: 'runtime-first', name: 'Runtime First' }],
          probedAt: 100,
        },
      ],
      accounts: {
        codebuddy: {
          activeAccountId: 'acct-cb',
          canSignIn: true,
          accounts: [
            {
              id: 'acct-cb',
              label: 'CodeBuddy',
              state: 'signed-in',
              paused: false,
              models: accountModels,
            },
          ],
        },
        cursor: {
          activeAccountId: 'acct-cursor',
          canSignIn: true,
          accounts: [
            {
              id: 'acct-cursor',
              label: 'Cursor',
              state: 'signed-in',
              paused: false,
              models: [{ id: 'cursor-model-from-account', name: 'Cursor From Account' }],
            },
          ],
        },
      },
    });

    const envelope = getModelSources({ db }, teamId);
    const cb = envelope.sources.find((s) => s.runtime === 'codebuddy');
    expect(cb?.models.map((m) => m.id)).toEqual(['runtime-first']);

    const cursor = envelope.sources.find((s) => s.runtime === 'cursor');
    expect(cursor).toBeDefined();
    expect(cursor?.models.map((m) => m.id)).toEqual(['cursor-model-from-account']);
  });
});
