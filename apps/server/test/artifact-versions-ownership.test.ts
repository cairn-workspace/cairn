import { todoRecordSchema } from '@cairn/shared';
import { afterEach, describe, expect, test } from 'vitest';
import { attachment, designVersion } from '../src/db/schema.js';
import { HttpError } from '../src/lib/errors.js';
import { nowMs } from '../src/lib/ids.js';
import { requireProjectDesignVersion } from '../src/services/tasks/artifact-versions.js';
import { bootServer, postProject, req, type TestServer } from './helpers.js';

const servers: TestServer[] = [];

afterEach(() => {
  while (servers.length > 0) servers.pop()?.dispose();
});

function seedVersion(
  s: TestServer,
  opts: {
    todoId: string | null;
    attachmentId: string;
    versionId: string;
  },
) {
  const at = nowMs();
  s.db
    .insert(attachment)
    .values({
      id: opts.attachmentId,
      teamId: s.team.id,
      createdBy: s.user.id,
      grantId: `grant_${opts.attachmentId}`,
      scope: 'design',
      storageKey: `${opts.attachmentId}.html`,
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
      id: opts.versionId,
      teamId: s.team.id,
      todoId: opts.todoId,
      threadId: null,
      scopeKey: opts.todoId !== null ? `todo:${opts.todoId}` : `thread:${opts.versionId}`,
      fileName: 'index.html',
      seq: 1,
      attachmentId: opts.attachmentId,
      source: 'agent',
      createdBy: s.user.id,
      createdAt: at,
    })
    .run();
}

function expectHttp404(fn: () => unknown, message?: string) {
  let caught: unknown;
  try {
    fn();
  } catch (err) {
    caught = err;
  }
  expect(caught).toBeInstanceOf(HttpError);
  expect((caught as HttpError).status).toBe(404);
  if (message !== undefined) expect((caught as HttpError).message).toBe(message);
}

describe('requireProjectDesignVersion', () => {
  test('returns version when todo belongs to target project and rejects cross-project or thread-scoped versions with 404', async () => {
    const s = bootServer();
    servers.push(s);
    const proj1 = await postProject(s.app, 'Project 1', { localPath: '/tmp/cairn-av-1' });
    const proj2 = await postProject(s.app, 'Project 2', { localPath: '/tmp/cairn-av-2' });
    const todo1 = todoRecordSchema.parse(
      await (
        await req(s.app, 'POST', `/api/projects/${proj1}/todos`, { title: 'Todo 1', spec: 's1' })
      ).json(),
    );
    const todo2 = todoRecordSchema.parse(
      await (
        await req(s.app, 'POST', `/api/projects/${proj2}/todos`, { title: 'Todo 2', spec: 's2' })
      ).json(),
    );

    seedVersion(s, { todoId: todo1.id, attachmentId: 'att_1', versionId: 'ver_1' });
    seedVersion(s, { todoId: todo2.id, attachmentId: 'att_2', versionId: 'ver_2' });
    seedVersion(s, { todoId: null, attachmentId: 'att_thread', versionId: 'ver_thread' });

    const owned = requireProjectDesignVersion(s.db, s.team.id, proj1, 'ver_1');
    expect(owned.id).toBe('ver_1');

    expectHttp404(
      () => requireProjectDesignVersion(s.db, s.team.id, proj1, 'ver_2'),
      'Design version does not belong to project',
    );
    expectHttp404(
      () => requireProjectDesignVersion(s.db, s.team.id, proj1, 'ver_thread'),
      'Design version does not belong to project',
    );
    expectHttp404(() => requireProjectDesignVersion(s.db, s.team.id, proj1, 'ver_missing'));
  });
});
