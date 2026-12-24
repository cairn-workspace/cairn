import { realpathSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import type { MachineOarWorkerEvent } from '@cairn/shared';
import { eq } from 'drizzle-orm';
import { afterEach, describe, expect, test } from 'vitest';
import { makeTestTempDir } from '../../../scripts/testing/test-tmpdir.mjs';
import {
  machine as machineTable,
  project as projectTable,
  session as sessionTable,
  team as teamTable,
} from '../src/db/schema.js';
import { runGit } from '../src/lib/git.js';
import { newRecordId } from '../src/lib/ids.js';
import { oarStreamStoreOf } from '../src/routes/oar-streams.js';
import { buildCoordinatorMcpTools } from '../src/services/coordinator/oar-coordinator-mcp.js';
import { bootServer, insertMachine } from './helpers.js';

const OWNER_TOKEN = 'owner-token-s121-local-project-machine';
const disposables: Array<() => void> = [];
const tempDirs: string[] = [];

function makeTemp(prefix: string): string {
  const dir = makeTestTempDir(prefix);
  tempDirs.push(dir);
  return dir;
}

const GIT_ENV = {
  GIT_CONFIG_GLOBAL: '/dev/null',
  GIT_CONFIG_NOSYSTEM: '1',
  GIT_AUTHOR_NAME: 's121-test',
  GIT_AUTHOR_EMAIL: 's121@localhost',
  GIT_COMMITTER_NAME: 's121-test',
  GIT_COMMITTER_EMAIL: 's121@localhost',
};

async function makeLocalGitRepo(opts?: { originUrl?: string }): Promise<string> {
  const dir = makeTemp('cairn-s121-repo-');
  expect((await runGit(['init', '-b', 'main', dir], { env: GIT_ENV })).code).toBe(0);
  writeFileSync(join(dir, 'README.md'), '# s121 test repo\n');
  expect((await runGit(['add', '.'], { cwd: dir, env: GIT_ENV })).code).toBe(0);
  expect((await runGit(['commit', '-m', 'init'], { cwd: dir, env: GIT_ENV })).code).toBe(0);
  if (opts?.originUrl !== undefined) {
    expect(
      (await runGit(['remote', 'add', 'origin', opts.originUrl], { cwd: dir, env: GIT_ENV })).code,
    ).toBe(0);
  }
  return realpathSync(dir);
}

afterEach(() => {
  for (const dispose of disposables.splice(0)) dispose();
  for (const dir of tempDirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

function authHeaders() {
  return {
    authorization: `Bearer ${OWNER_TOKEN}`,
    'content-type': 'application/json',
  };
}

describe('s121 local project records its machine', () => {
  test('POST /api/teams/:id/projects accepts localMachineId and GET returns it', async () => {
    const s = bootServer({ authToken: OWNER_TOKEN });
    disposables.push(() => s.dispose());
    const twDevId = insertMachine(s, { name: 'tw-dev' });
    const repo = await makeLocalGitRepo();

    const createRes = await s.app.request(`/api/teams/${s.team.id}/projects`, {
      method: 'POST',
      headers: authHeaders(),
      body: JSON.stringify({
        name: 'local-tw-dev',
        kind: 'local',
        localPath: repo,
        localMachineId: twDevId,
      }),
    });
    expect(createRes.status).toBe(201);
    const created = (await createRes.json()) as {
      id: string;
      localPath?: string;
      localMachineId?: string | null;
    };
    expect(created.localPath).toBe(repo);
    expect(created.localMachineId).toBe(twDevId);

    const listRes = await s.app.request(`/api/teams/${s.team.id}/projects`, {
      headers: { authorization: `Bearer ${OWNER_TOKEN}` },
    });
    expect(listRes.status).toBe(200);
    const projects = (await listRes.json()) as Array<{
      id: string;
      localMachineId?: string | null;
    }>;
    const found = projects.find((p) => p.id === created.id);
    expect(found?.localMachineId).toBe(twDevId);
  });

  test('local project created with localMachineId dispatches to that machine even when another runner is team default', async () => {
    const s = bootServer({ authToken: OWNER_TOKEN });
    disposables.push(() => s.dispose());
    const twDevId = insertMachine(s, { name: 'tw-dev' });
    const macMiniId = insertMachine(s, { name: 'mac-mini' });
    // Set mac-mini as team default so we prove localMachineId overrides defaultMachineId
    s.db
      .update(teamTable)
      .set({ defaultMachineId: macMiniId })
      .where(eq(teamTable.id, s.team.id))
      .run();

    const twEvents: MachineOarWorkerEvent[] = [];
    const miniEvents: MachineOarWorkerEvent[] = [];
    const unsubTw = s.machineHub.subscribeMachine(s.team.id, twDevId, (ev) => {
      if (ev.type === 'oar.worker') twEvents.push(ev);
    });
    const unsubMini = s.machineHub.subscribeMachine(s.team.id, macMiniId, (ev) => {
      if (ev.type === 'oar.worker') miniEvents.push(ev);
    });
    disposables.push(unsubTw, unsubMini);

    const repo = await makeLocalGitRepo();
    const createRes = await s.app.request('/api/projects', {
      method: 'POST',
      headers: authHeaders(),
      body: JSON.stringify({
        name: 'tw-local-only',
        kind: 'local',
        localPath: repo,
        localMachineId: twDevId,
      }),
    });
    expect(createRes.status).toBe(201);
    const created = (await createRes.json()) as { id: string };

    const dispatchRes = await s.app.request('/api/oar/worker-sessions', {
      method: 'POST',
      headers: authHeaders(),
      body: JSON.stringify({
        projectId: created.id,
        prompt: 'Check status',
        clientMessageId: 's121-place-1',
      }),
    });
    expect(dispatchRes.status).toBe(200);
    const dispatched = (await dispatchRes.json()) as { machineId: string };
    expect(dispatched.machineId).toBe(twDevId);
    expect(twEvents).toHaveLength(1);
    expect(miniEvents).toHaveLength(0);
    expect(twEvents[0]?.workspace).toMatchObject({
      repoKind: 'local',
      projectId: created.id,
      localPath: repo,
    });
  });

  test('with owning machine offline and another runner online, local project without origin is refused with project-on-other-machine and Coordinator error names owning machine', async () => {
    const s = bootServer({ authToken: OWNER_TOKEN });
    disposables.push(() => s.dispose());
    const twDevId = insertMachine(s, { name: 'tw-dev' });
    s.db.update(machineTable).set({ online: false }).where(eq(machineTable.id, twDevId)).run();
    const macMiniId = insertMachine(s, { name: 'mac-mini' });

    const miniEvents: MachineOarWorkerEvent[] = [];
    const unsubMini = s.machineHub.subscribeMachine(s.team.id, macMiniId, (ev) => {
      if (ev.type === 'oar.worker') miniEvents.push(ev);
    });
    disposables.push(unsubMini);

    const repo = await makeLocalGitRepo(); // NO origin remote
    const createRes = await s.app.request('/api/projects', {
      method: 'POST',
      headers: authHeaders(),
      body: JSON.stringify({
        name: 'tw-only-no-origin',
        kind: 'local',
        localPath: repo,
        localMachineId: twDevId,
      }),
    });
    expect(createRes.status).toBe(201);
    const created = (await createRes.json()) as { id: string };

    // 1) Direct HTTP worker dispatch refuses with { reason: 'project-on-other-machine', machineId }
    const dispatchRes = await s.app.request('/api/oar/worker-sessions', {
      method: 'POST',
      headers: authHeaders(),
      body: JSON.stringify({
        projectId: created.id,
        prompt: 'Inspect repo',
        clientMessageId: 's121-refuse-1',
      }),
    });
    expect(dispatchRes.status).toBe(409);
    const refusal = (await dispatchRes.json()) as {
      error?: string;
      reason?: string;
      machineId?: string;
    };
    expect(refusal.reason).toBe('project-on-other-machine');
    expect(refusal.machineId).toBe(twDevId);
    expect(String(refusal.error)).toContain('tw-dev');
    expect(miniEvents).toHaveLength(0);

    // 2) Coordinator MCP dispatch_task tool error also names the owning machine
    const tools = buildCoordinatorMcpTools({
      db: s.db,
      teamId: s.team.id,
      projectId: created.id,
      sessionId: 'coord-session-s121',
      reposDir: s.reposDir,
      attachmentsDir: s.ctx.attachmentsDir,
      machineHub: s.machineHub,
      store: oarStreamStoreOf(s.ctx),
      secretBox: s.secretBox,
      skillsDir: s.ctx.skillsDir,
    });
    const dispatchTool = tools.find((t) => t.name === 'dispatch_task');
    expect(dispatchTool).toBeDefined();
    await expect(
      dispatchTool!.invoke({ prompt: 'Inspect repo', projectId: created.id }),
    ).rejects.toThrow(/tw-dev/);
  });

  test('with owning machine offline and another runner online, local project WITH git origin dispatches to the other runner as a clone', async () => {
    const s = bootServer({ authToken: OWNER_TOKEN });
    disposables.push(() => s.dispose());
    const twDevId = insertMachine(s, { name: 'tw-dev' });
    s.db.update(machineTable).set({ online: false }).where(eq(machineTable.id, twDevId)).run();
    const macMiniId = insertMachine(s, { name: 'mac-mini' });

    const miniEvents: MachineOarWorkerEvent[] = [];
    const unsubMini = s.machineHub.subscribeMachine(s.team.id, macMiniId, (ev) => {
      if (ev.type === 'oar.worker') miniEvents.push(ev);
    });
    disposables.push(unsubMini);

    const originUrl = 'https://github.com/octo/local-with-origin.git';
    const repo = await makeLocalGitRepo({ originUrl });
    const createRes = await s.app.request('/api/projects', {
      method: 'POST',
      headers: authHeaders(),
      body: JSON.stringify({
        name: 'tw-with-origin',
        kind: 'local',
        localPath: repo,
        localMachineId: twDevId,
      }),
    });
    expect(createRes.status).toBe(201);
    const created = (await createRes.json()) as { id: string };

    const dispatchRes = await s.app.request('/api/oar/worker-sessions', {
      method: 'POST',
      headers: authHeaders(),
      body: JSON.stringify({
        projectId: created.id,
        prompt: 'Inspect repo from origin',
        clientMessageId: 's121-clone-1',
      }),
    });
    expect(dispatchRes.status).toBe(200);
    const dispatched = (await dispatchRes.json()) as { machineId: string };
    expect(dispatched.machineId).toBe(macMiniId);
    expect(miniEvents).toHaveLength(1);
    expect(miniEvents[0]?.workspace).toEqual({
      repoKind: 'github',
      projectId: created.id,
      cloneUrl: originUrl,
      baseBranch: null,
      branch: `cairn/task-${miniEvents[0]?.sessionId}`,
    });
  });

  test('backfillLocalProjectMachineIds backfills existing local projects from runner workspace history and leaves unknown ones null', async () => {
    const s = bootServer({ authToken: OWNER_TOKEN });
    disposables.push(() => s.dispose());
    const twDevId = insertMachine(s, { name: 'tw-dev' });
    const store = oarStreamStoreOf(s.ctx);

    const repoWithHistory = await makeLocalGitRepo();
    const repoWithoutHistory = await makeLocalGitRepo();

    const pWithHistory = newRecordId();
    const pWithoutHistory = newRecordId();
    s.db
      .insert(projectTable)
      .values([
        {
          id: pWithHistory,
          teamId: s.team.id,
          name: 'existing-with-history',
          repoKind: 'local',
          localPath: repoWithHistory,
        },
        {
          id: pWithoutHistory,
          teamId: s.team.id,
          name: 'existing-without-history',
          repoKind: 'local',
          localPath: repoWithoutHistory,
        },
      ])
      .run();

    // Seed worker session history on twDevId with workspace.localPath === repoWithHistory
    const ws = await store.createSession({
      teamId: s.team.id,
      kind: 'worker',
      runtime: 'pi',
      machineId: twDevId,
    });
    store.writeSessionMetadata(ws.id, {
      prompt: 'prior work',
      projectId: pWithHistory,
      workspace: {
        repoKind: 'local',
        projectId: pWithHistory,
        localPath: repoWithHistory,
        baseBranch: null,
      },
    });

    const { backfillLocalProjectMachineIds } = await import('../src/services/projects/projects.js');
    const updatedCount = backfillLocalProjectMachineIds(s.db, store);
    expect(updatedCount).toBe(1);

    const listRes = await s.app.request('/api/projects', {
      headers: { authorization: `Bearer ${OWNER_TOKEN}` },
    });
    expect(listRes.status).toBe(200);
    const list = (await listRes.json()) as Array<{ id: string; localMachineId?: string | null }>;
    expect(list.find((p) => p.id === pWithHistory)?.localMachineId).toBe(twDevId);
    expect(list.find((p) => p.id === pWithoutHistory)?.localMachineId).toBeNull();
  });

  test('backfillWorkerSessionProjectIds restores project ownership from dispatch metadata', async () => {
    const s = bootServer({ authToken: OWNER_TOKEN });
    disposables.push(() => s.dispose());
    const twDevId = insertMachine(s, { name: 'tw-dev' });
    const store = oarStreamStoreOf(s.ctx);
    const projectId = newRecordId();
    s.db
      .insert(projectTable)
      .values({
        id: projectId,
        teamId: s.team.id,
        name: 'existing-project',
        repoKind: 'github',
        githubRepo: 'octo/existing',
      })
      .run();
    const ws = await store.createSession({
      teamId: s.team.id,
      kind: 'worker',
      runtime: 'pi',
      machineId: twDevId,
    });
    store.writeSessionMetadata(ws.id, {
      prompt: 'prior direct project work',
      projectId,
    });
    expect(
      s.db.select().from(sessionTable).where(eq(sessionTable.id, ws.id)).get()?.projectId,
    ).toBeNull();

    const { backfillWorkerSessionProjectIds } = await import(
      '../src/services/projects/projects.js'
    );
    expect(backfillWorkerSessionProjectIds(s.db, store)).toBe(1);
    expect(
      s.db.select().from(sessionTable).where(eq(sessionTable.id, ws.id)).get()?.projectId,
    ).toBe(projectId);
    expect(backfillWorkerSessionProjectIds(s.db, store)).toBe(0);
  });

  test('github project converts to a remote runner local project with ship settings in one PATCH', async () => {
    const s = bootServer({ authToken: OWNER_TOKEN });
    disposables.push(() => s.dispose());
    const twDevId = insertMachine(s, { name: 'tw-dev' });
    const projectId = newRecordId();
    s.db
      .insert(projectTable)
      .values({
        id: projectId,
        teamId: s.team.id,
        name: 'cairn',
        repoKind: 'github',
        githubRepo: 'xiechimon/cairn',
      })
      .run();

    const patchRes = await s.app.request(`/api/projects/${projectId}`, {
      method: 'PATCH',
      headers: authHeaders(),
      body: JSON.stringify({
        repoKind: 'local',
        localPath: '/home/alice/Code/AgentProjects/cairn',
        localMachineId: twDevId,
        baseBranch: 'main',
        landingMode: 'branch',
        shipInstruction: 'run the lane gate',
      }),
    });
    expect(patchRes.status).toBe(200);
    const patched = (await patchRes.json()) as {
      repoKind?: string;
      githubRepo?: string;
      localPath?: string;
      localMachineId?: string | null;
      baseBranch?: string | null;
      shipInstruction?: string | null;
    };
    expect(patched.repoKind).toBe('local');
    expect(patched.githubRepo).toBeUndefined();
    expect(patched.localPath).toBe('/home/alice/Code/AgentProjects/cairn');
    expect(patched.localMachineId).toBe(twDevId);
    expect(patched.baseBranch).toBe('main');
    expect(patched.shipInstruction).toBe('run the lane gate');

    const row = s.db.select().from(projectTable).where(eq(projectTable.id, projectId)).get();
    expect(row?.repoKind).toBe('local');
    expect(row?.githubRepo).toBeNull();
    expect(row?.localMachineId).toBe(twDevId);
  });

  test('github to local conversion requires localPath and an existing machine', async () => {
    const s = bootServer({ authToken: OWNER_TOKEN });
    disposables.push(() => s.dispose());
    const projectId = newRecordId();
    s.db
      .insert(projectTable)
      .values({
        id: projectId,
        teamId: s.team.id,
        name: 'cairn',
        repoKind: 'github',
        githubRepo: 'xiechimon/cairn',
      })
      .run();

    for (const [body, needle] of [
      [
        {
          repoKind: 'local',
          localMachineId: 'machine-does-not-exist',
          localPath: '/home/alice/Code/repo',
        },
        'localMachineId',
      ],
      [
        {
          repoKind: 'local',
          localMachineId: null,
        },
        'localPath',
      ],
    ] as const) {
      const res = await s.app.request(`/api/projects/${projectId}`, {
        method: 'PATCH',
        headers: authHeaders(),
        body: JSON.stringify(body),
      });
      expect(res.status).toBe(400);
      expect(await res.text()).toContain(needle);
    }
  });

  test('remote runner local path creation succeeds with localMachineId and rejects unknown machineId', async () => {
    const s = bootServer({ authToken: OWNER_TOKEN });
    disposables.push(() => s.dispose());
    const macMiniId = insertMachine(s, { name: 'mac-mini' });

    const remoteRes = await s.app.request(`/api/teams/${s.team.id}/projects`, {
      method: 'POST',
      headers: authHeaders(),
      body: JSON.stringify({
        name: 'mac-only-project',
        kind: 'local',
        localPath: '/Users/alice/Code/mac-only-repo',
        localMachineId: macMiniId,
      }),
    });
    expect(remoteRes.status).toBe(201);
    const remote = (await remoteRes.json()) as {
      localPath?: string;
      localMachineId?: string | null;
    };
    expect(remote.localPath).toBe('/Users/alice/Code/mac-only-repo');
    expect(remote.localMachineId).toBe(macMiniId);

    const badMachineRes = await s.app.request(`/api/teams/${s.team.id}/projects`, {
      method: 'POST',
      headers: authHeaders(),
      body: JSON.stringify({
        name: 'bad-machine',
        kind: 'local',
        localPath: '/Users/alice/Code/mac-only-repo',
        localMachineId: 'machine-does-not-exist',
      }),
    });
    expect(badMachineRes.status).toBe(400);
    expect(String(((await badMachineRes.json()) as { error?: string }).error)).toContain(
      'localMachineId',
    );
  });

  test('POST /api/projects (local) without localMachineId picks online team defaultMachineId over offline local runner (s164g)', async () => {
    const s = bootServer({ authToken: OWNER_TOKEN });
    disposables.push(() => s.dispose());
    const offlineLocalId = insertMachine(s, { name: 'tw-dev', kind: 'local' });
    s.db
      .update(machineTable)
      .set({ online: false })
      .where(eq(machineTable.id, offlineLocalId))
      .run();
    const onlineRemoteId = insertMachine(s, { name: 's164b-linux-runner', kind: 'remote' });
    s.db
      .update(teamTable)
      .set({ defaultMachineId: onlineRemoteId })
      .where(eq(teamTable.id, s.team.id))
      .run();

    const repo = await makeLocalGitRepo();
    const res = await s.app.request('/api/projects', {
      method: 'POST',
      headers: authHeaders(),
      body: JSON.stringify({
        name: 's164g-local-proj',
        kind: 'local',
        localPath: repo,
      }),
    });
    expect(res.status).toBe(201);
    const created = (await res.json()) as { localMachineId?: string | null };
    expect(created.localMachineId).toBe(onlineRemoteId);
  });
});
