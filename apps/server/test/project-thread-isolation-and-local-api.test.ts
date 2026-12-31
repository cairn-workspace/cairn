import { join } from 'node:path';
import { ENV_VARS } from '@cairn/shared';
import { eq } from 'drizzle-orm';
import { afterEach, describe, expect, test } from 'vitest';
import { makeTestTempDir, releaseTestTempDir } from '../../../scripts/testing/test-tmpdir.mjs';
import { chiefThread, project } from '../src/db/schema.js';
import { buildDesensitizedAgentSnapshot } from '../src/runtime/coordinator/agent-settings-control-plane.js';
import { createLocalApiService } from '../src/system/local-api.js';
import { bootServer, insertMachine, postProject, seedRoute } from './helpers.js';

const tempDirs: string[] = [];
const cleanups: Array<() => Promise<void> | void> = [];

function tempDir(prefix: string): string {
  const dir = makeTestTempDir(prefix);
  tempDirs.push(dir);
  return dir;
}

afterEach(async () => {
  while (cleanups.length > 0) await cleanups.pop()?.();
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir !== undefined) releaseTestTempDir(dir);
  }
});

describe('G05 project-thread isolation in get_runtime_and_quota and local-api', () => {
  test('buildDesensitizedAgentSnapshot scopes projects[] to scopeProjectId when provided', async () => {
    const s = bootServer();
    cleanups.push(() => s.dispose());
    const projA = await postProject(s.app, 'Cairn', { localPath: '/tmp/cairn-iso-a' });
    const projB = await postProject(s.app, 'OtherApp', { localPath: '/tmp/cairn-iso-b' });
    s.db
      .update(project)
      .set({ shipInstruction: 'node scripts/ops/landing/ship-cairn-task.mjs' })
      .where(eq(project.id, projA))
      .run();

    const globalSnap = buildDesensitizedAgentSnapshot(s.db, s.team.id);
    expect(globalSnap.projects.map((p) => p.id).sort()).toEqual([projA, projB].sort());

    const scopedSnap = buildDesensitizedAgentSnapshot(s.db, s.team.id, { scopeProjectId: projB });
    expect(scopedSnap.projects).toHaveLength(1);
    expect(scopedSnap.projects[0]?.id).toBe(projB);
    expect(JSON.stringify(scopedSnap.projects)).not.toContain('ship-cairn-task.mjs');
  });

  test('local-api POST /v1/coordinator/messages matches UI routing: routes to existing project channel once opened', async () => {
    const homeDir = tempDir('g05-local-api-');
    const dataDir = join(homeDir, 'server');
    const stateDir = join(homeDir, 'local-api');
    const s = bootServer({ homeDir, dataDir });
    cleanups.push(() => s.dispose());
    insertMachine(s, { name: 'g05-iso-runner' });
    seedRoute(s, 'coordinator', { provider: 'devin', modelId: 'm' });
    const projA = await postProject(s.app, 'Cairn', { localPath: '/tmp/cairn-ch-a' });
    const projB = await postProject(s.app, 'OtherApp', { localPath: '/tmp/cairn-ch-b' });

    // Open dedicated project channels via the exact same UI route.
    const openA = await s.app.request(`/api/teams/${s.team.id}/chief/channels/${projA}`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({}),
    });
    const openB = await s.app.request(`/api/teams/${s.team.id}/chief/channels/${projB}`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({}),
    });
    expect(openA.status).toBe(201);
    expect(openB.status).toBe(201);

    const localApi = createLocalApiService(
      {
        db: s.db,
        hub: s.hub,
        machineHub: s.machineHub,
        convHub: s.convHub,
        secretBox: s.secretBox,
        vapidKeys: null,
        user: s.user,
        team: s.team,
        reposDir: s.reposDir,
        attachmentsDir: s.attachmentsDir,
        homeDir,
      },
      { env: { [ENV_VARS.localApi]: '1', [ENV_VARS.localApiDir]: stateDir } },
    );
    cleanups.push(() => localApi.stop());
    await localApi.sync();
    const status = localApi.status();
    expect(status.url).not.toBeNull();
    const url = status.url!;
    const token = (await import('node:fs')).readFileSync(join(stateDir, 'token'), 'utf8').trim();

    const send = async (projectId: string, text: string) => {
      const res = await fetch(`${url}/v1/coordinator/messages`, {
        method: 'POST',
        headers: {
          authorization: `Bearer ${token}`,
          'content-type': 'application/json',
        },
        body: JSON.stringify({ projectId, text, origin: 'typed' }),
      });
      const bodyText = await res.text();
      expect(res.status, bodyText).toBe(202);
      return JSON.parse(bodyText) as { threadId: string };
    };

    const a = await send(projA, 'Cairn channel hello');
    const b = await send(projB, 'OtherApp channel hello');
    expect(a.threadId).not.toBe(b.threadId);

    const rowA = s.db.select().from(chiefThread).where(eq(chiefThread.id, a.threadId)).get();
    const rowB = s.db.select().from(chiefThread).where(eq(chiefThread.id, b.threadId)).get();
    expect(rowA?.projectId).toBe(projA);
    expect(rowB?.projectId).toBe(projB);
  });
});
