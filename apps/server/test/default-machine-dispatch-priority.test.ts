import type { MachineCapabilities } from '@cairn/shared';
import { describe, expect, test } from 'vitest';
import { openDbWithHandle } from '../src/db/client.js';
import { machine, session, team } from '../src/db/schema.js';
import { tryWorkerDispatchRunner } from '../src/services/oar/worker-dispatch-runner-selection.js';
import { TeamStreamHub } from '../src/system/events.js';

const NOW = Date.now() - 10 * 60_000;
const HOUR = 60 * 60 * 1000;

function makeCaps(usedPercent: number, cachedProjectIds: string[] = []): MachineCapabilities {
  return {
    mcpServers: [],
    skills: [],
    runnerProtocolVersion: 5,
    cachedProjectIds,
    runtimes: [
      {
        runtime: 'claude',
        installState: 'available',
        authState: 'logged_in',
        installable: false,
        probedAt: NOW,
      },
    ],
    accounts: {
      claude: {
        activeAccountId: 'acct-1',
        accounts: [
          {
            id: 'acct-1',
            label: 'acct-1',
            state: 'signed-in',
            paused: false,
            weight: 1,
            usage: {
              updatedAt: NOW,
              windows: [
                {
                  name: 'five_hour',
                  id: 'five_hour',
                  usedPercent,
                  durationMs: 5 * HOUR,
                  resetsAt: new Date(Date.now() + 2 * HOUR).toISOString(),
                },
              ],
            },
          },
        ],
      },
    },
  };
}

function setupMachines(opts: {
  defaultMachineId: string;
  m1Used?: number;
  m2Used?: number;
  m1Cached?: string[];
  m2Cached?: string[];
  m1Load?: number;
  m2Online?: boolean;
  m1Online?: boolean;
  m1Accepts?: boolean;
}) {
  const db = openDbWithHandle(':memory:').db;
  db.insert(team)
    .values({
      id: 'team-1',
      name: 'Team 1',
      createdAt: NOW,
      defaultMachineId: opts.defaultMachineId,
    })
    .run();

  const insertMachine = (
    id: string,
    used: number,
    cached: string[],
    online: boolean,
    acceptsAutoDispatch = true,
  ) => {
    db.insert(machine)
      .values({
        id,
        teamId: 'team-1',
        name: id,
        kind: 'local',
        online,
        acceptsAutoDispatch,
        lastSeenAt: NOW,
        capabilities: makeCaps(used, cached),
      })
      .run();
  };

  insertMachine(
    'm-default',
    opts.m1Used ?? 20,
    opts.m1Cached ?? [],
    opts.m1Online ?? true,
    opts.m1Accepts ?? true,
  );
  insertMachine(
    'm-warm',
    opts.m2Used ?? 20,
    opts.m2Cached ?? ['proj-1'],
    opts.m2Online ?? true,
    true,
  );

  for (let i = 0; i < (opts.m1Load ?? 0); i += 1) {
    db.insert(session)
      .values({
        id: `sess-${i}`,
        teamId: 'team-1',
        kind: 'worker',
        runtime: 'claude',
        status: 'active',
        machineId: 'm-default',
        epochCursors: {},
        createdAt: NOW,
        updatedAt: NOW,
      })
      .run();
  }

  const machineHub = {
    isConnected: (id: string) =>
      (id === 'm-default' && (opts.m1Online ?? true)) ||
      (id === 'm-warm' && (opts.m2Online ?? true)),
  } as Parameters<typeof tryWorkerDispatchRunner>[0]['machineHub'];

  const streamHub = new TeamStreamHub();
  return { db, teamId: 'team-1', machineHub, streamHub };
}

describe('pickLeastBusyRunner defaultMachineId priority', () => {
  test('prefers healthy non-overloaded defaultMachineId over non-default warmPool cache', () => {
    const deps = setupMachines({
      defaultMachineId: 'm-default',
      m1Cached: [],
      m2Cached: ['proj-1'],
      m1Load: 1,
    });
    const res = tryWorkerDispatchRunner(deps, undefined, {
      projectId: 'proj-1',
      runtime: 'claude',
    });
    expect(res.kind).toBe('selected');
    if (res.kind === 'selected') expect(res.runner.id).toBe('m-default');
  });

  test('spills from defaultMachineId when load reaches WARM_RUNNER_SPILL_LOAD (4)', () => {
    const deps = setupMachines({
      defaultMachineId: 'm-default',
      m1Cached: [],
      m2Cached: ['proj-1'],
      m1Load: 4,
    });
    const res = tryWorkerDispatchRunner(deps, undefined, {
      projectId: 'proj-1',
      runtime: 'claude',
    });
    expect(res.kind).toBe('selected');
    if (res.kind === 'selected') expect(res.runner.id).toBe('m-warm');
  });

  test('spills from defaultMachineId when default runner is in reserve zone (>=85% used)', () => {
    const deps = setupMachines({
      defaultMachineId: 'm-default',
      m1Used: 90,
      m2Used: 20,
      m1Cached: [],
      m2Cached: ['proj-1'],
    });
    const res = tryWorkerDispatchRunner(deps, undefined, {
      projectId: 'proj-1',
      runtime: 'claude',
    });
    expect(res.kind).toBe('selected');
    if (res.kind === 'selected') expect(res.runner.id).toBe('m-warm');
  });

  test('spills from defaultMachineId when default runner is paused or offline', () => {
    const pausedDeps = setupMachines({
      defaultMachineId: 'm-default',
      m1Accepts: false,
    });
    const r1 = tryWorkerDispatchRunner(pausedDeps, undefined, {
      projectId: 'proj-1',
      runtime: 'claude',
    });
    expect(r1.kind).toBe('selected');
    if (r1.kind === 'selected') expect(r1.runner.id).toBe('m-warm');

    const offlineDeps = setupMachines({
      defaultMachineId: 'm-default',
      m1Online: false,
    });
    const r2 = tryWorkerDispatchRunner(offlineDeps, undefined, {
      projectId: 'proj-1',
      runtime: 'claude',
    });
    expect(r2.kind).toBe('selected');
    if (r2.kind === 'selected') expect(r2.runner.id).toBe('m-warm');
  });
});
