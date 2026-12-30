import type { MachineCapabilities } from '@cairn/shared';
import { eq } from 'drizzle-orm';
import { afterEach, describe, expect, test } from 'vitest';
import { openDbWithHandle } from '../src/db/client.js';
import {
  machine as machineTable,
  project as projectTable,
  session as sessionTable,
  team as teamTable,
} from '../src/db/schema.js';
import { newRecordId } from '../src/lib/ids.js';
import { deleteMachineRecord } from '../src/services/machines/machine-revoke.js';
import { tryWorkerDispatchRunner } from '../src/services/oar/worker-dispatch-runner-selection.js';
import { TeamStreamHub } from '../src/system/events.js';
import { bootServer, insertMachine } from './helpers.js';

const OWNER_TOKEN = 'owner-token-preferred-machine-8081';
const NOW = Date.now() - 10 * 60_000;
const HOUR = 60 * 60 * 1000;
const disposables: Array<() => void> = [];

afterEach(() => {
  for (const dispose of disposables.splice(0)) dispose();
});

function authHeaders() {
  return { authorization: `Bearer ${OWNER_TOKEN}`, 'content-type': 'application/json' };
}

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

function setupDispatchFixture(opts: {
  defaultMachineId: string;
  preferredMachineId: string | null;
  preferredOnline?: boolean;
  preferredAccepts?: boolean;
  preferredLoad?: number;
  defaultCached?: string[];
}) {
  const db = openDbWithHandle(':memory:').db;
  db.insert(teamTable)
    .values({
      id: 'team-1',
      name: 'Team 1',
      createdAt: NOW,
      defaultMachineId: opts.defaultMachineId,
    })
    .run();
  const projectInsert: Record<string, unknown> = {
    id: 'proj-gh',
    name: 'GitHub Project',
    teamId: 'team-1',
    repoKind: 'github',
    githubRepo: 'acme/app',
    preferredMachineId: opts.preferredMachineId,
  };
  db.insert(projectTable)
    .values(projectInsert as typeof projectTable.$inferInsert)
    .run();
  db.insert(machineTable)
    .values({
      id: 'm-default',
      teamId: 'team-1',
      name: 'Default Box',
      kind: 'local',
      online: true,
      acceptsAutoDispatch: true,
      lastSeenAt: NOW,
      capabilities: makeCaps(20, opts.defaultCached ?? ['proj-gh']),
    })
    .run();
  db.insert(machineTable)
    .values({
      id: 'm-preferred',
      teamId: 'team-1',
      name: 'Preferred Box',
      kind: 'remote',
      online: opts.preferredOnline ?? true,
      acceptsAutoDispatch: opts.preferredAccepts ?? true,
      lastSeenAt: NOW,
      capabilities: makeCaps(20, []),
    })
    .run();
  for (let i = 0; i < (opts.preferredLoad ?? 0); i += 1) {
    db.insert(sessionTable)
      .values({
        id: `sess-${i}`,
        teamId: 'team-1',
        kind: 'worker',
        runtime: 'claude',
        status: 'active',
        machineId: 'm-preferred',
        epochCursors: {},
        createdAt: NOW,
        updatedAt: NOW,
      })
      .run();
  }
  const machineHub = {
    isConnected: (id: string) =>
      id === 'm-default' || (id === 'm-preferred' && (opts.preferredOnline ?? true)),
  } as Parameters<typeof tryWorkerDispatchRunner>[0]['machineHub'];
  return { db, teamId: 'team-1', machineHub, streamHub: new TeamStreamHub() };
}

describe('project preferredMachineId API and dispatch routing', () => {
  test('PATCH /api/projects/:id persists and clears preferredMachineId on GitHub and multi-repo projects', async () => {
    const s = bootServer({ authToken: OWNER_TOKEN });
    disposables.push(() => s.dispose());
    const m1 = insertMachine(s, { name: 'runner-a' });
    const m2 = insertMachine(s, { name: 'runner-b' });

    const ghId = newRecordId();
    s.db
      .insert(projectTable)
      .values({
        id: ghId,
        name: 'GitHub Repo Project',
        teamId: s.team.id,
        repoKind: 'github',
        githubRepo: 'acme/web',
        repositories: [{ repoKind: 'github', githubRepo: 'acme/web', baseBranch: 'main' }],
      })
      .run();

    const multiId = newRecordId();
    s.db
      .insert(projectTable)
      .values({
        id: multiId,
        name: 'Multi Repo Project',
        teamId: s.team.id,
        repoKind: 'github',
        githubRepo: 'acme/api',
        repositories: [
          { repoKind: 'github', githubRepo: 'acme/api', baseBranch: 'main' },
          { repoKind: 'github', githubRepo: 'acme/sdk', baseBranch: 'main' },
        ],
      })
      .run();

    const patchGh = await s.app.request(`/api/projects/${ghId}`, {
      method: 'PATCH',
      headers: authHeaders(),
      body: JSON.stringify({ preferredMachineId: m1 }),
    });
    expect(patchGh.status).toBe(200);
    const ghBody = (await patchGh.json()) as {
      preferredMachineId?: string | null;
      localMachineId?: string | null;
    };
    expect(ghBody.preferredMachineId).toBe(m1);
    expect(ghBody.localMachineId).toBeNull();

    const patchMulti = await s.app.request(`/api/projects/${multiId}`, {
      method: 'PATCH',
      headers: authHeaders(),
      body: JSON.stringify({ preferredMachineId: m2 }),
    });
    expect(patchMulti.status).toBe(200);
    expect(
      ((await patchMulti.json()) as { preferredMachineId?: string | null }).preferredMachineId,
    ).toBe(m2);

    const listRes = await s.app.request('/api/projects', { headers: authHeaders() });
    expect(listRes.status).toBe(200);
    const listed = (await listRes.json()) as Array<{
      id: string;
      preferredMachineId?: string | null;
    }>;
    expect(listed.find((p) => p.id === ghId)?.preferredMachineId).toBe(m1);
    expect(listed.find((p) => p.id === multiId)?.preferredMachineId).toBe(m2);

    const unknownRes = await s.app.request(`/api/projects/${ghId}`, {
      method: 'PATCH',
      headers: authHeaders(),
      body: JSON.stringify({ preferredMachineId: 'missing-machine-id' }),
    });
    expect(unknownRes.status).toBe(400);

    const clearRes = await s.app.request(`/api/projects/${ghId}`, {
      method: 'PATCH',
      headers: authHeaders(),
      body: JSON.stringify({ preferredMachineId: null }),
    });
    expect(clearRes.status).toBe(200);
    expect(
      ((await clearRes.json()) as { preferredMachineId?: string | null }).preferredMachineId,
    ).toBeNull();

    deleteMachineRecord(s.db, s.team.id, m2);
    const afterRevoke = s.db
      .select()
      .from(projectTable)
      .where(eq(projectTable.id, multiId))
      .get() as { preferredMachineId?: string | null } | undefined;
    expect(afterRevoke?.preferredMachineId).toBeNull();
  });

  test('tryWorkerDispatchRunner prioritizes project.preferredMachineId over team.defaultMachineId', () => {
    const deps = setupDispatchFixture({
      defaultMachineId: 'm-default',
      preferredMachineId: 'm-preferred',
      preferredLoad: 1,
      defaultCached: ['proj-gh'],
    });
    const res = tryWorkerDispatchRunner(deps, undefined, {
      projectId: 'proj-gh',
      runtime: 'claude',
    });
    expect(res.kind).toBe('selected');
    if (res.kind === 'selected') expect(res.runner.id).toBe('m-preferred');
  });

  test('tryWorkerDispatchRunner falls back to team.defaultMachineId when project.preferredMachineId is offline or paused', () => {
    const r1 = tryWorkerDispatchRunner(
      setupDispatchFixture({
        defaultMachineId: 'm-default',
        preferredMachineId: 'm-preferred',
        preferredOnline: false,
      }),
      undefined,
      { projectId: 'proj-gh', runtime: 'claude' },
    );
    expect(r1.kind).toBe('selected');
    if (r1.kind === 'selected') expect(r1.runner.id).toBe('m-default');

    const r2 = tryWorkerDispatchRunner(
      setupDispatchFixture({
        defaultMachineId: 'm-default',
        preferredMachineId: 'm-preferred',
        preferredAccepts: false,
      }),
      undefined,
      { projectId: 'proj-gh', runtime: 'claude' },
    );
    expect(r2.kind).toBe('selected');
    if (r2.kind === 'selected') expect(r2.runner.id).toBe('m-default');
  });
});
