import {
  type MachineCapabilities,
  OAR_MANAGED_HARNESSES,
  type OarRuntimeInventoryEntry,
} from '@cairn/shared';
import { describe, expect, it } from 'vitest';
import { openMemoryDb } from '../src/db/client.js';
import { machine, team } from '../src/db/schema.js';
import { openCoordinatorOarSession } from '../src/services/coordinator/oar-coordinator-runtime.js';
import { machineRuntimeAvailable } from '../src/services/machines/runtime-availability.js';
import { resolveOarWorkerRunner } from '../src/services/oar/oar-worker-dispatch.js';
import {
  loadTeamModelCatalog,
  resolveTeamModelEntry,
} from '../src/services/providers/model-catalog.js';
import { getModelSources } from '../src/services/providers/providers.js';
import { listLiveModelCatalog } from '../src/services/providers/top-models.js';
import { workerToolsRefusal } from '../src/services/tasks/dispatch-eligibility.js';

function seedTeamAndMachine(
  runtimes: OarRuntimeInventoryEntry[],
  accounts?: MachineCapabilities['accounts'],
) {
  const db = openMemoryDb();
  const teamId = 'team-s287';
  const machineId = 'machine-tw-dev';
  db.insert(team).values({ id: teamId, name: 'Cairn', createdAt: 1 }).run();
  const capabilities: MachineCapabilities = {
    mcpServers: [],
    skills: [],
    runnerProtocolVersion: 6,
    runtimes,
    ...(accounts !== undefined ? { accounts } : {}),
  };
  db.insert(machine)
    .values({
      id: machineId,
      teamId,
      name: 'tw-dev',
      online: true,
      kind: 'remote',
      capabilities,
    })
    .run();
  return { db, teamId, machineId };
}

describe('s287 catalog OAR harness discovery, availability, and worker/coordinator dispatch', () => {
  it('exposes codebuddy hy4flash-free with distinct Free label in getModelSources, listLiveModelCatalog, and model-catalog', () => {
    const { db, teamId } = seedTeamAndMachine(
      [
        {
          runtime: 'codebuddy',
          installState: 'available',
          version: '2.190.0',
          installable: true,
          authState: 'logged_in',
          models: [
            { id: 'hy4flash-free', name: 'Hy4 flash' },
            { id: 'hy4flash', name: 'Hy4 flash' },
            { id: 'hy4std', name: 'Hy4' },
          ],
          probedAt: Date.now(),
        },
      ],
      {
        codebuddy: {
          activeAccountId: 'acct-cb-s287',
          accounts: [{ id: 'acct-cb-s287', label: 'CodeBuddy', state: 'signed-in', paused: false }],
          canSignIn: true,
        },
      },
    );

    const envelope = getModelSources({ db }, teamId);
    const cb = envelope.sources.find((s) => s.runtime === 'codebuddy');
    expect(cb).toBeDefined();
    expect(cb?.installed).toBe(true);
    expect(cb?.runnable).toBe(true);
    expect(cb?.auth?.state).toBe('logged-in');
    expect(cb?.models.map((m) => ({ id: m.id, name: m.name }))).toEqual([
      { id: 'hy4flash-free', name: 'Hy4 flash Free' },
      { id: 'hy4flash', name: 'Hy4 flash' },
      { id: 'hy4std', name: 'Hy4' },
    ]);

    const liveCatalog = listLiveModelCatalog(db, teamId, { provider: 'codebuddy' });
    expect(liveCatalog.sources[0]?.models.map((m) => ({ id: m.id, name: m.name }))).toEqual([
      { id: 'hy4flash-free', name: 'Hy4 flash Free' },
      { id: 'hy4flash', name: 'Hy4 flash' },
      { id: 'hy4std', name: 'Hy4' },
    ]);

    const teamCatalog = loadTeamModelCatalog(db, teamId);
    expect(resolveTeamModelEntry(teamCatalog, 'codebuddy/hy4flash-free')).toMatchObject({
      provider: 'codebuddy',
      providerLabel: 'CodeBuddy',
      modelId: 'hy4flash-free',
      modelName: 'Hy4 flash Free',
    });
    expect(resolveTeamModelEntry(teamCatalog, 'codebuddy/hy4flash')).toMatchObject({
      provider: 'codebuddy',
      providerLabel: 'CodeBuddy',
      modelId: 'hy4flash',
      modelName: 'Hy4 flash',
    });
  });

  it('keeps vendor-declared effort levels verbatim and never fabricates them for undecided models', () => {
    // Live probe (codebuddy 2.190.0 listModels): hy4flash declares ["high"];
    // hy4flash-free declares no effortLevels at all.
    const { db, teamId } = seedTeamAndMachine([
      {
        runtime: 'codebuddy',
        installState: 'available',
        version: '2.190.0',
        installable: true,
        authState: 'logged_in',
        models: [
          { id: 'hy4flash-free', name: 'Hy4 flash free' },
          { id: 'hy4flash', name: 'Hy4 flash', thinkingLevels: ['high'] },
        ],
        probedAt: Date.now(),
      },
    ]);

    const envelope = getModelSources({ db }, teamId);
    const cb = envelope.sources.find((s) => s.runtime === 'codebuddy');
    const free = cb?.models.find((m) => m.id === 'hy4flash-free');
    const paid = cb?.models.find((m) => m.id === 'hy4flash');
    expect(free?.thinkingLevels).toBeUndefined();
    expect(paid?.thinkingLevels).toEqual(['high']);
  });

  it('machineRuntimeAvailable checks capabilities.runtimes for catalog OAR harnesses', () => {
    const withCodebuddy = {
      claudeCodeReport: { installed: false },
      capabilities: {
        runtimes: [
          {
            runtime: 'codebuddy' as const,
            installState: 'available' as const,
            installable: true,
            authState: 'logged_in' as const,
            probedAt: 1,
          },
          {
            runtime: 'qoder' as const,
            installState: 'not_found' as const,
            installable: true,
            authState: 'unknown' as const,
            probedAt: 1,
          },
        ],
      },
    };
    expect(machineRuntimeAvailable(withCodebuddy, 'codebuddy' as never)).toBe(true);
    expect(machineRuntimeAvailable(withCodebuddy, 'qoder' as never)).toBe(false);
  });

  it('resolveOarWorkerRunner selects a connected runner reporting any catalog OAR harness in capabilities.runtimes', () => {
    const catalogRuntimes = OAR_MANAGED_HARNESSES.filter(
      (h) => !['pi', 'claude', 'devin', 'antigravity', 'codex', 'opencode'].includes(h.id),
    ).map((h) => h.id);

    const { db, teamId, machineId } = seedTeamAndMachine(
      catalogRuntimes.map((runtime) => ({
        runtime: runtime as OarRuntimeInventoryEntry['runtime'],
        installState: 'available',
        version: '1.0.0',
        installable: true,
        authState: 'logged_in',
        models: [{ id: runtime === 'codebuddy' ? 'hy4flash-free' : `${runtime}-model`, name: 'M' }],
        probedAt: Date.now(),
      })),
    );

    const machineHub = {
      isConnected: (id: string) => id === machineId,
    } as never;

    for (const runtime of catalogRuntimes) {
      const select = () =>
        resolveOarWorkerRunner({ db, machineHub, teamId }, undefined, {
          runtime: runtime as never,
        });
      if (workerToolsRefusal(runtime) !== null) {
        expect(select).toThrow(/cannot run Cairn workers/);
      } else {
        expect(select()?.id).toBe(machineId);
      }
    }
    expect(catalogRuntimes.filter((runtime) => workerToolsRefusal(runtime) !== null)).toContain(
      'bottega',
    );
  });

  it('openCoordinatorOarSession ensures standard CLI paths (Homebrew) before probing installation', async () => {
    const prevPath = process.env.PATH;
    process.env.PATH = '/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin';
    let seenPathDuringProbe = '';
    try {
      await expect(
        openCoordinatorOarSession({
          sessionId: 'sess-s287-path',
          runtime: 'codebuddy',
          cwd: '/tmp',
          registry: {
            get: () =>
              ({
                id: 'codebuddy',
                installation: async () => {
                  seenPathDuringProbe = process.env.PATH ?? '';
                  return { kind: 'not_found', checked: [] };
                },
              }) as never,
            has: () => true,
            list: () => ['codebuddy'],
          } as never,
          store: {} as never,
          lifecycleStore: { load: () => null } as never,
        }),
      ).rejects.toThrow(/unavailable/);
      expect(seenPathDuringProbe).toContain('/home/linuxbrew/.linuxbrew/bin');
      expect(seenPathDuringProbe).toContain('/opt/homebrew/bin');
    } finally {
      process.env.PATH = prevPath;
    }
  });
});
