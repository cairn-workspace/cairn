import type {
  ClaudeCodeReport,
  MachineCapabilities,
  OarRuntimeInventoryEntry,
} from '@cairn/shared';
import { describe, expect, it } from 'vitest';
import { openMemoryDb } from '../src/db/client.js';
import { machine, team } from '../src/db/schema.js';
import { getModelSources } from '../src/services/providers/providers.js';

const staleReport: ClaudeCodeReport = {
  installed: true,
  hostname: 'tw-dev',
  models: [
    { id: 'claude-opus-5-5', name: 'Claude Opus 5.5' },
    { id: 'claude-sonnet-5-5', name: 'Claude Sonnet 5.5' },
    { id: 'claude-haiku-5-5', name: 'Claude Haiku 5.5' },
  ],
};

function seed(runtimes: OarRuntimeInventoryEntry[]) {
  const db = openMemoryDb();
  db.insert(team).values({ id: 't', name: 'Cairn', createdAt: 1 }).run();
  const capabilities: MachineCapabilities = {
    mcpServers: [],
    skills: [],
    runnerProtocolVersion: 6,
    runtimes,
  };
  db.insert(machine)
    .values({
      id: 'm',
      teamId: 't',
      name: 'tw-dev',
      online: true,
      kind: 'remote',
      capabilities,
      claudeCodeReport: staleReport,
    })
    .run();
  return db;
}

describe('claude model source follows the live runtime inventory', () => {
  it('lists every model claude reports instead of a stale legacy report', () => {
    const db = seed([
      {
        runtime: 'claude',
        installState: 'available',
        installable: true,
        authState: 'logged_in',
        probedAt: 1,
        models: [
          { id: 'opus', name: 'Opus 5.5' },
          { id: 'claude-fable-5-1', name: 'Fable 5.1' },
          { id: 'claude-opus-4-8', name: 'Opus 4.8' },
        ],
      },
    ]);
    const source = getModelSources({ db }, 't').sources.find((s) => s.runtime === 'claude-code');
    expect(source?.models.map((m) => m.id)).toEqual([
      'claude-opus-5-5',
      'claude-fable-5-1',
      'claude-opus-4-8',
    ]);
  });

  it('does not list claude on a machine whose live inventory says it is not installed', () => {
    const db = seed([
      {
        runtime: 'claude',
        installState: 'not_found',
        installable: true,
        authState: 'unknown',
        probedAt: 1,
      },
    ]);
    const source = getModelSources({ db }, 't').sources.find((s) => s.runtime === 'claude-code');
    expect(source?.installed ?? false).toBe(false);
  });
});
