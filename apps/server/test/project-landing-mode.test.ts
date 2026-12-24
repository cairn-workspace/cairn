import { join } from 'node:path';
import { afterAll, describe, expect, test } from 'vitest';
import { project as projectTable } from '../src/db/schema.js';
import { OarStreamStore } from '../src/services/oar/oar-stream-store.js';
import { resolveOarWorkerPlacement } from '../src/services/oar/worker-dispatch-event-plan.js';
import { bootServer, req } from './helpers.js';

describe('per-project landingMode (c03)', () => {
  const srv = bootServer();
  afterAll(() => srv.dispose());

  test('defaults to branch, persists main via PATCH /api/projects/{id}, and forwards to worker workspace', async () => {
    const id = 'proj-c03-landing';
    srv.db
      .insert(projectTable)
      .values({
        id,
        name: 'c03-local',
        teamId: srv.team.id,
        repoKind: 'local',
        repoName: null,
        githubRepo: null,
        localPath: '/tmp/c03-example-repo',
        description: null,
      })
      .run();

    const listRes = await srv.app.request(`/api/projects?teamId=${srv.team.id}`);
    expect(listRes.status).toBe(200);
    const listed = (await listRes.json()) as Array<{ id: string; landingMode?: string }>;
    expect(listed.find((p) => p.id === id)?.landingMode).toBe('branch');

    const store = new OarStreamStore({ db: srv.db, streamsDir: join(srv.dataDir, 'streams') });
    const defaultPlacement = resolveOarWorkerPlacement(
      { db: srv.db, store },
      { sessionId: 'sess-c03-default', projectId: id },
    );
    expect(defaultPlacement).toMatchObject({
      kind: 'repo-worktree',
      workspace: { projectId: id, localPath: '/tmp/c03-example-repo' },
    });
    if (defaultPlacement.kind === 'repo-worktree') {
      expect(defaultPlacement.workspace.landingMode).toBeUndefined();
    }

    const patchRes = await req(srv.app, 'PATCH', `/api/projects/${id}`, { landingMode: 'main' });
    expect(patchRes.status).toBe(200);
    const patched = (await patchRes.json()) as { landingMode?: string };
    expect(patched.landingMode).toBe('main');

    const mainPlacement = resolveOarWorkerPlacement(
      { db: srv.db, store },
      { sessionId: 'sess-c03-main', projectId: id },
    );
    expect(mainPlacement).toMatchObject({
      kind: 'repo-worktree',
      workspace: { projectId: id, localPath: '/tmp/c03-example-repo', landingMode: 'main' },
    });

    const revertRes = await req(srv.app, 'PATCH', `/api/projects/${id}`, { landingMode: 'branch' });
    expect(revertRes.status).toBe(200);
    const reverted = (await revertRes.json()) as { landingMode?: string };
    expect(reverted.landingMode).toBe('branch');
  });
});
