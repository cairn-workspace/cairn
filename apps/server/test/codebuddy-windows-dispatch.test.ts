import type { MachineCapabilities, OarRuntimeInventoryEntry } from '@cairn/shared';
import { describe, expect, test } from 'vitest';
import { openMemoryDb } from '../src/db/client.js';
import { machine, team } from '../src/db/schema.js';
import { machineRuntimeAvailable } from '../src/services/machines/runtime-availability.js';
import { resolveOarWorkerRunner } from '../src/services/oar/oar-worker-dispatch.js';
import { getModelSources } from '../src/services/providers/providers.js';
import { workerToolsRefusal } from '../src/services/tasks/dispatch-eligibility.js';

describe('CodeBuddy Windows dispatch in @xiechimon/cairn', () => {
  test('treats an online Windows runner with available CodeBuddy as eligible for catalog, availability, and dispatch', () => {
    const db = openMemoryDb();
    const teamId = 'team-win-cb';
    const machineId = 'machine-win-11';
    db.insert(team).values({ id: teamId, name: 'Windows Team', createdAt: 1 }).run();

    const codebuddyEntry: OarRuntimeInventoryEntry = {
      runtime: 'codebuddy',
      installState: 'available',
      version: '2.190.0',
      installable: true,
      authState: 'logged_in',
      accountLabel: 'win-user@example.com',
      models: [
        { id: 'hy4flash-free', name: 'Hy4 Flash' },
        { id: 'hy4std', name: 'Hy4 Std' },
      ],
      probedAt: Date.now(),
    };

    const capabilities: MachineCapabilities = {
      osPlatform: 'windows',
      mcpServers: [],
      skills: [],
      runnerProtocolVersion: 6,
      runtimes: [codebuddyEntry],
      accounts: {
        codebuddy: {
          activeAccountId: 'acct-win-cb',
          accounts: [
            { id: 'acct-win-cb', label: 'win-user@example.com', state: 'signed-in', paused: false },
          ],
          canSignIn: true,
        },
      },
    };

    db.insert(machine)
      .values({
        id: machineId,
        teamId,
        name: 'win11-devbox',
        online: true,
        kind: 'remote',
        capabilities,
      })
      .run();

    const envelope = getModelSources({ db }, teamId);
    const cbSource = envelope.sources.find((s) => s.runtime === 'codebuddy');
    expect(cbSource).toBeDefined();
    expect(cbSource?.installed).toBe(true);
    expect(cbSource?.runnable).toBe(true);
    expect(cbSource?.auth?.state).toBe('logged-in');
    expect(cbSource?.models.map((m) => m.id)).toEqual(['hy4flash-free', 'hy4std']);

    expect(
      machineRuntimeAvailable(
        {
          claudeCodeReport: { installed: false },
          capabilities,
        },
        'codebuddy',
      ),
    ).toBe(true);

    expect(workerToolsRefusal('codebuddy')).toBeNull();

    const selected = resolveOarWorkerRunner(
      {
        db,
        teamId,
        machineHub: {
          isConnected: (id) => id === machineId,
          sendToMachine: () => false,
        },
      },
      undefined,
      { runtime: 'codebuddy' },
    );
    expect(selected?.id).toBe(machineId);
  });
});
