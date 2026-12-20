import { todoRecordSchema } from '@cairn/shared';
import { afterEach, describe, expect, test } from 'vitest';
import { attachment, designVersion } from '../src/db/schema.js';
import { nowMs } from '../src/lib/ids.js';
import { bootServer, postProject, req, type TestServer } from './helpers.js';

const servers: TestServer[] = [];

afterEach(() => {
  while (servers.length > 0) servers.pop()?.dispose();
});

function seedVersion(s: TestServer, todoId: string, attachmentId: string, versionId: string) {
  const at = nowMs();
  s.db
    .insert(attachment)
    .values({
      id: attachmentId,
      teamId: s.team.id,
      createdBy: s.user.id,
      grantId: `grant_${attachmentId}`,
      scope: 'design',
      storageKey: `${attachmentId}.html`,
      fileName: 'index.html',
      mimeType: 'text/html',
      sizeBytes: 12,
      status: 'ready',
      createdAt: at,
    })
    .run();
  s.db
    .insert(designVersion)
    .values({
      id: versionId,
      teamId: s.team.id,
      todoId,
      threadId: null,
      scopeKey: `todo:${todoId}`,
      fileName: 'index.html',
      seq: 1,
      attachmentId,
      source: 'agent',
      createdBy: s.user.id,
      createdAt: at,
    })
    .run();
}

describe('routes-projects preview-token versionId ownership', () => {
  test('mints without versionId or with owned versionId and rejects cross-project versionId', async () => {
    const s = bootServer();
    servers.push(s);
    const projA = await postProject(s.app, 'Proj A', { localPath: '/tmp/cairn-rp-a' });
    const projB = await postProject(s.app, 'Proj B', { localPath: '/tmp/cairn-rp-b' });
    const todoA = todoRecordSchema.parse(
      await (
        await req(s.app, 'POST', `/api/projects/${projA}/todos`, { title: 'Todo A', spec: 'a' })
      ).json(),
    );
    const todoB = todoRecordSchema.parse(
      await (
        await req(s.app, 'POST', `/api/projects/${projB}/todos`, { title: 'Todo B', spec: 'b' })
      ).json(),
    );
    seedVersion(s, todoA.id, 'att_rp_a', 'ver_rp_a');
    seedVersion(s, todoB.id, 'att_rp_b', 'ver_rp_b');

    expect((await req(s.app, 'POST', `/api/projects/${projA}/preview-token`, {})).status).toBe(201);
    expect((await req(s.app, 'GET', `/api/projects/${projA}/preview-token`)).status).toBe(200);
    expect(
      (await req(s.app, 'POST', `/api/projects/${projA}/preview-token`, { versionId: 'ver_rp_a' }))
        .status,
    ).toBe(201);
    expect(
      (await req(s.app, 'GET', `/api/projects/${projA}/preview-token?versionId=ver_rp_a`)).status,
    ).toBe(200);
    expect(
      (await req(s.app, 'POST', `/api/projects/${projA}/preview-token`, { versionId: 'ver_rp_b' }))
        .status,
    ).toBe(404);
    expect(
      (await req(s.app, 'GET', `/api/projects/${projA}/preview-token?versionId=ver_rp_b`)).status,
    ).toBe(404);
  });
});
